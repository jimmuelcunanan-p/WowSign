import { afterEach, describe, expect, it, vi } from 'vitest';
import app, { scheduled } from '../apps/api/src/index';

const env = { APP_ENV: 'test', CORS_ORIGINS: 'https://example.test' };
afterEach(()=>vi.unstubAllGlobals());

describe('API foundation', () => {
  it('returns a request id from health check', async () => {
    const response = await app.request('/health', {}, env);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBeTruthy();
    expect(await response.json()).toMatchObject({ status: 'ok', service: 'digsign-api' });
  });

  it('records successful scheduled maintenance tasks for the admin resource view',async()=>{
    const tracked:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.endsWith('/rpc/claim_webhook_deliveries'))return Response.json([]);
      if(url.endsWith('/rpc/claim_storage_cleanup_jobs'))return Response.json([]);
      if(url.endsWith('/rpc/purge_expired_platform_logs')||url.endsWith('/rpc/purge_expired_api_idempotency'))return Response.json({});
      if(url.endsWith('/rpc/purge_expired_platform_error_logs'))return Response.json(0);
      if(url.endsWith('/rpc/purge_expired_storage_reservations'))return Response.json(0);
      if(url.includes('/rest/v1/platform_maintenance_runs?on_conflict=task')){tracked.push(JSON.parse(String(init?.body)).task);return new Response(null,{status:201});}
      throw new Error(`Unexpected fetch ${url}`);
    }));
    await scheduled({} as ScheduledController,{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service',WEBHOOK_ENCRYPTION_KEY:'c'.repeat(44)});
    expect(tracked.sort()).toEqual(['scheduled:api-idempotency-retention','scheduled:document-storage-cleanup','scheduled:error-log-retention','scheduled:platform-log-retention','scheduled:storage-reservation-retention','scheduled:webhook-delivery']);
  });

  it('redacts provider error details when maintenance-run logging fails',async()=>{
    const secretDetail='https://private-project.invalid?service_role=do-not-log';
    const logged:unknown[][]=[];
    const error=vi.spyOn(console,'error').mockImplementation((...args:unknown[])=>{logged.push(args);});
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/claim_webhook_deliveries')||url.endsWith('/rpc/claim_storage_cleanup_jobs'))return Response.json([]);
      if(url.includes('/rest/v1/platform_maintenance_runs?on_conflict=task'))throw new Error(secretDetail);
      if(url.includes('/rest/v1/rpc/'))return Response.json({});
      throw new Error('Unexpected fetch');
    }));
    await scheduled({} as ScheduledController,{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service',WEBHOOK_ENCRYPTION_KEY:'c'.repeat(44)});
    expect(logged).toHaveLength(6);
    expect(JSON.stringify(logged)).not.toContain(secretDetail);
    expect(JSON.stringify(logged)).toContain('MAINTENANCE_RUN_LOG_FAILED');
    error.mockRestore();
  });

  it('returns only bounded, redacted Worker error metadata to configured admins',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      if(url.includes('/rest/v1/platform_error_logs?'))return Response.json([{id:1,request_id:'request-123',source:'cron',code:'SCHEDULED_TASK_FAILED',task:'webhook-delivery',created_at:'2026-11-25T10:00:00Z'}]);
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/admin/errors?page=1&perPage=20',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toMatchObject({page:1,perPage:20,data:[{source:'cron',code:'SCHEDULED_TASK_FAILED',task:'webhook-delivery'}]});
  });

  it('publishes the independent API root and OpenAPI document', async () => {
    const response = await app.request('/v1', {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ name: 'DigSign API', openapi: '/v1/openapi.json' });
    const specification = await app.request('/v1/openapi.json', {}, env);
    expect(specification.status).toBe(200);
    const document=await specification.json() as {openapi:string;info:{title:string};paths:Record<string,unknown>;servers:{url:string;variables?:Record<string,unknown>}[]};
    expect(document).toMatchObject({ openapi: '3.1.0', info: { title: 'DigSign API' } });
    expect(document.servers[0].url).toBe('https://digsign-api.{accountSubdomain}.workers.dev/v1');
    expect(document.servers[0].variables).toHaveProperty('accountSubdomain');
    expect(document.paths).toHaveProperty('/organizations/{organizationId}/members/{userId}');
    expect(document.paths).toHaveProperty('/auth/api-keys/{id}/usage');
    expect(document.paths).toHaveProperty('/admin/resources');
    expect(document.paths).toHaveProperty('/admin/users');
    expect(document.paths).toHaveProperty('/admin/users/{id}/ban');
    expect(document.paths).toHaveProperty('/admin/users/{id}/unban');
    expect(document.paths).toHaveProperty('/admin/organizations');
    expect(document.paths).toHaveProperty('/admin/organizations/{id}');
  });

  it.each([
    ['original', 'original-documents', 'org/document.pdf'],
    ['current', 'signed-documents', 'org/completed.pdf'],
    ['completed', 'signed-documents', 'org/completed.pdf'],
  ] as const)('downloads the requested %s document version from its matching private object', async (version, bucket, path) => {
    let signedPath = '';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/rpc/authenticate_api_key')) return Response.json({ id: '11111111-1111-4111-8111-111111111111', user_id: '22222222-2222-4222-8222-222222222222', organization_id: '33333333-3333-4333-8333-333333333333', environment: 'test', scopes: ['documents:read'] });
      if (url.endsWith('/rpc/consume_api_rate_limit')) return Response.json({ allowed: true, limit: 60, remaining: 59, daily_limit: 5000, daily_remaining: 4999, retry_after: 1 });
      if (url.includes('/rest/v1/documents?')) return Response.json([{ id: '44444444-4444-4444-8444-444444444444', organization_id: '33333333-3333-4333-8333-333333333333', storage_path: 'org/document.pdf', signing_pdf_path: 'org/signing.pdf', completed_pdf_path: 'org/completed.pdf', api_environment: 'test' }]);
      if (url.includes('/storage/v1/object/sign/')) { signedPath = new URL(url).pathname; return Response.json({ signedURL: 'https://supabase.example/signed' }); }
      if (url.endsWith('/rest/v1/api_usage_logs')) return new Response(null, { status: 201 });
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response = await app.request(`/v1/documents/44444444-4444-4444-8444-444444444444/download?version=${version}`, { headers: { authorization: `Bearer ds_test_${'x'.repeat(43)}` } }, { ...env, SUPABASE_URL: 'https://supabase.example', SUPABASE_SERVICE_ROLE_KEY: 'service' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ version, url: 'https://supabase.example/signed', expiresIn: 120 });
    expect(signedPath).toBe(`/storage/v1/object/sign/${bucket}/${path}`);
  });

  it('rejects a completed PDF download when the document has no completed artifact', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/rpc/authenticate_api_key')) return Response.json({ id: '11111111-1111-4111-8111-111111111111', user_id: '22222222-2222-4222-8222-222222222222', organization_id: '33333333-3333-4333-8333-333333333333', environment: 'test', scopes: ['documents:read'] });
      if (url.endsWith('/rpc/consume_api_rate_limit')) return Response.json({ allowed: true, limit: 60, remaining: 59, daily_limit: 5000, daily_remaining: 4999, retry_after: 1 });
      if (url.includes('/rest/v1/documents?')) return Response.json([{ id: '44444444-4444-4444-8444-444444444444', organization_id: '33333333-3333-4333-8333-333333333333', storage_path: 'org/document.pdf', signing_pdf_path: null, completed_pdf_path: null, api_environment: 'test' }]);
      if (url.endsWith('/rest/v1/api_usage_logs')) return new Response(null, { status: 201 });
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response = await app.request('/v1/documents/44444444-4444-4444-8444-444444444444/download?version=completed', { headers: { authorization: `Bearer ds_test_${'x'.repeat(43)}` } }, { ...env, SUPABASE_URL: 'https://supabase.example', SUPABASE_SERVICE_ROLE_KEY: 'service' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_COMPLETED' } });
  });

  it('denies session downloads from a suspended organization before signing a storage URL',async()=>{
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);calls.push(url);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:'22222222-2222-4222-8222-222222222222'});
      if(url.includes('/rest/v1/documents?'))return Response.json([{id:'44444444-4444-4444-8444-444444444444',organization_id:'33333333-3333-4333-8333-333333333333',storage_path:'org/document.pdf',signing_pdf_path:null,completed_pdf_path:null,api_environment:'test'}]);
      if(url.includes('/rest/v1/organization_members?'))return Response.json([{role:'owner'}]);
      if(url.includes('/rest/v1/organizations?'))return Response.json([]);
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents/44444444-4444-4444-8444-444444444444/download?version=original',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({error:{code:'FORBIDDEN'}});
    expect(calls.some(url=>url.includes('/storage/v1/object/sign/'))).toBe(false);
  });

  it('returns a structured not found response', async () => {
    const response = await app.request('/missing', {}, env);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('fails closed for platform resource reporting and restricts it to configured admins',async()=>{
    const closed=await app.request('/v1/admin/resources',{},env);
    expect(closed.status).toBe(503);
    expect(await closed.json()).toMatchObject({error:{code:'ADMIN_NOT_CONFIGURED'}});
    const userId='22222222-2222-4222-8222-222222222222';
    let usageCalls=0;
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:userId,email:'admin@example.test'});
      if(url.endsWith('/rpc/get_platform_resource_usage')){usageCalls++;return Response.json({database_bytes:1000,storage_bytes:2000,reserved_storage_bytes:250,storage_objects:3,organizations:4,documents:5,api_requests_30d:6,webhook_deliveries_30d:7});}
      if(url.includes('/rest/v1/platform_maintenance_runs?'))return Response.json([{task:'scheduled:webhook-delivery',last_ran_at:'2026-11-25T10:00:00Z'}]);
      if(url.includes('/rest/v1/platform_resource_limits?'))return Response.json([{max_documents_per_organization:1000,project_storage_cap_bytes:838860800}]);
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const unauthorized=await app.request('/v1/admin/resources',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:'33333333-3333-4333-8333-333333333333'});
    expect(unauthorized.status).toBe(403);
    expect(usageCalls).toBe(0);
    const allowed=await app.request('/v1/admin/resources',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:userId});
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('cache-control')).toContain('no-store');
    expect(await allowed.json()).toMatchObject({data:{storage_bytes:2000,reserved_storage_bytes:250,organizations:4},scheduledJobs:[{task:'scheduled:webhook-delivery',lastRanAt:'2026-11-25T10:00:00Z'}],limits:{supabaseStorageBytes:1073741824,appStorageBytes:838860800,maxDocumentsPerOrganization:1000}});
    expect(usageCalls).toBe(1);
  });

  it('exposes paginated Auth user records only to configured platform admins',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);calls.push(url);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      if(url.includes('/auth/v1/admin/users?'))return Response.json({users:[{id:'44444444-4444-4444-8444-444444444444',email:'person@example.test',created_at:'2026-11-20T10:00:00Z',email_confirmed_at:null,last_sign_in_at:null,app_metadata:{sensitive:'not returned'}}]});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/admin/users?page=2&perPage=25',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(calls.some(url=>url.includes('page=2&per_page=25'))).toBe(true);
    const payload=await response.json();
    expect(payload).toMatchObject({page:2,perPage:25,hasMore:false,data:[{email:'person@example.test',emailConfirmedAt:null}]});
    expect(JSON.stringify(payload)).not.toContain('sensitive');
  });

  it('allows configured admins to apply and remove a temporary account sign-in ban',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    const targetId='44444444-4444-4444-8444-444444444444';
    const mutations:Array<{method:string;body:unknown}> = [];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      if(url.endsWith(`/auth/v1/admin/users/${targetId}`)){
        mutations.push({method:init?.method??'GET',body:init?.body?JSON.parse(String(init.body)):null});
        return Response.json({user:{id:targetId}});
      }
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const request=(action:'ban'|'unban')=>app.request(`/v1/admin/users/${targetId}/${action}`,{method:'POST',headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    const banned=await request('ban');
    expect(banned.status).toBe(200);
    expect(banned.headers.get('cache-control')).toContain('no-store');
    expect(await banned.json()).toMatchObject({userId:targetId,bannedFor:'24h',existingSessionsUnaffected:true});
    const unbanned=await request('unban');
    expect(unbanned.status).toBe(200);
    expect(await unbanned.json()).toMatchObject({userId:targetId,banned:false});
    expect(mutations).toEqual([{method:'PUT',body:{ban_duration:'24h'}},{method:'PUT',body:{ban_duration:'none'}}]);
  });

  it('prevents admins from banning themselves or another configured platform admin',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    const otherAdmin='33333333-3333-4333-8333-333333333333';
    let privilegedCalls=0;
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      privilegedCalls++;
      return Response.json({});
    }));
    const bindings={...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:`${adminId},${otherAdmin}`};
    const self=await app.request(`/v1/admin/users/${adminId}/ban`,{method:'POST',headers:{authorization:'Bearer user-token'}},bindings);
    const peer=await app.request(`/v1/admin/users/${otherAdmin}/ban`,{method:'POST',headers:{authorization:'Bearer user-token'}},bindings);
    expect(self.status).toBe(400);
    expect(peer.status).toBe(400);
    expect(await self.json()).toMatchObject({error:{code:'ADMIN_BAN_PROTECTED'}});
    expect(privilegedCalls).toBe(0);
  });

  it('blocks non-admins before querying the privileged Auth admin endpoint',async()=>{
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{const url=String(input);calls.push(url);if(url.endsWith('/auth/v1/user'))return Response.json({id:'22222222-2222-4222-8222-222222222222',email:'user@example.test'});throw new Error(`Unexpected fetch ${url}`);}));
    const response=await app.request('/v1/admin/users',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:'33333333-3333-4333-8333-333333333333'});
    expect(response.status).toBe(403);
    expect(calls).toHaveLength(1);
    expect(await response.json()).toMatchObject({error:{code:'FORBIDDEN'}});
  });

  it('fails closed when the Supabase Auth admin directory is unavailable',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>String(input).endsWith('/auth/v1/user')?Response.json({id:adminId,email:'admin@example.test'}):new Response('sensitive provider detail',{status:503})));
    const response=await app.request('/v1/admin/users',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({error:{code:'USER_LIST_UNAVAILABLE'}});
  });

  it('returns paginated organization records and rejects invalid status filters',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);calls.push(url);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      if(url.includes('/rest/v1/organizations?'))return Response.json([{id:'33333333-3333-4333-8333-333333333333',name:'Northstar',created_by:adminId,created_at:'2026-11-20T10:00:00Z',deleted_at:url.includes('deleted_at=not.is.null')?'2026-11-21T10:00:00Z':null}]);
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/admin/organizations?page=1&perPage=10&status=active',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(calls.some(url=>url.includes('deleted_at=is.null'))).toBe(true);
    expect(await response.json()).toMatchObject({page:1,perPage:10,data:[{name:'Northstar',status:'active',createdBy:adminId}]});
    const deleted=await app.request('/v1/admin/organizations?status=deleted',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({data:[{status:'suspended',deletedAt:'2026-11-21T10:00:00Z'}]});
    const invalid=await app.request('/v1/admin/organizations?status=unknown',{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId});
    expect(invalid.status).toBe(400);
  });

  it('allows configured platform admins to rename organizations with validated values',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    const organizationId='33333333-3333-4333-8333-333333333333';
    let updateBody:unknown;
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      if(url.includes(`/rest/v1/organizations?id=eq.${organizationId}`)){
        updateBody=init?.body?JSON.parse(String(init.body)):null;
        return Response.json([{id:organizationId,name:'Updated name',created_by:adminId,created_at:'2026-11-20T10:00:00Z',deleted_at:null}]);
      }
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const bindings={...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId};
    const response=await app.request(`/v1/admin/organizations/${organizationId}`,{method:'PATCH',headers:{authorization:'Bearer user-token','content-type':'application/json'},body:JSON.stringify({name:'  Updated name  '})},bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(updateBody).toEqual({name:'Updated name'});
    expect(await response.json()).toMatchObject({data:{id:organizationId,name:'Updated name',status:'active'}});
    const invalid=await app.request(`/v1/admin/organizations/${organizationId}`,{method:'PATCH',headers:{authorization:'Bearer user-token','content-type':'application/json'},body:JSON.stringify({name:'x'})},bindings);
    expect(invalid.status).toBe(400);
  });

  it('lets configured platform admins suspend and restore organizations reversibly',async()=>{
    const adminId='22222222-2222-4222-8222-222222222222';
    const organizationId='33333333-3333-4333-8333-333333333333';
    const updates:unknown[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:adminId,email:'admin@example.test'});
      if(url.includes(`/rest/v1/organizations?id=eq.${organizationId}`)){
        const update=JSON.parse(String(init?.body)) as {deleted_at:string|null};updates.push(update);
        return Response.json([{id:organizationId,name:'Northstar',created_by:adminId,created_at:'2026-11-20T10:00:00Z',deleted_at:update.deleted_at}]);
      }
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const bindings={...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',PLATFORM_ADMIN_USER_IDS:adminId};
    const suspend=await app.request(`/v1/admin/organizations/${organizationId}`,{method:'PATCH',headers:{authorization:'Bearer user-token','content-type':'application/json'},body:JSON.stringify({status:'suspended'})},bindings);
    expect(suspend.status).toBe(200);
    expect(await suspend.json()).toMatchObject({data:{status:'suspended'}});
    expect(updates[0]).toMatchObject({deleted_at:expect.any(String)});
    const restore=await app.request(`/v1/admin/organizations/${organizationId}`,{method:'PATCH',headers:{authorization:'Bearer user-token','content-type':'application/json'},body:JSON.stringify({status:'active'})},bindings);
    expect(restore.status).toBe(200);
    expect(await restore.json()).toMatchObject({data:{status:'active',deletedAt:null}});
    expect(updates[1]).toEqual({deleted_at:null});
  });

  it('rejects malformed signing invitation tokens before database access', async () => {
    const preview = await app.request('/v1/signing/not-a-token', {}, env);
    expect(preview.status).toBe(404);
    const consent = await app.request('/v1/signing/not-a-token/consent', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ consent: true }) }, env);
    expect(consent.status).toBe(404);
    const signing = await app.request('/v1/signing/not-a-token/sign', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) }, env);
    expect(signing.status).toBe(404);
  });

  it('rejects malformed API credentials before reaching Supabase', async () => {
    const response = await app.request('/v1/documents', { headers: { authorization: 'Bearer ds_live_too-short' } }, env);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it.each(['ORGANIZATION_DOCUMENT_LIMIT','PROJECT_STORAGE_LIMIT'] as const)('returns an explicit %s error when the database trigger blocks creation',async(limitCode)=>{
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/get_org_usage'))return Response.json({document_bytes:0});
      if(url.includes('/rest/v1/organizations?'))return Response.json([{created_by:'22222222-2222-4222-8222-222222222222'}]);
      if(url.endsWith('/rpc/reserve_document_storage'))return new Response(null,{status:204});
      if(url.endsWith('/rest/v1/documents'))return new Response(limitCode,{status:400});
      if(url.endsWith('/rpc/release_document_storage_reservation'))return new Response(null,{status:204});
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents',{method:'POST',headers:{authorization:`Bearer ds_test_${'q'.repeat(43)}`,'content-type':'application/pdf','content-length':'8','x-document-title':'Contract','x-file-name':'contract.pdf'},body:'%PDF-abc'},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({error:{code:limitCode}});
  });

  it('enforces the database API-key rate limit with retry headers', async () => {
    vi.stubGlobal('fetch',vi.fn(async (input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:read']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:false,limit:60,remaining:0,daily_limit:5000,daily_remaining:3000,retry_after:17});
      if(url.endsWith('/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents',{headers:{authorization:`Bearer ds_test_${'a'.repeat(43)}`}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(response.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(await response.json()).toMatchObject({error:{code:'RATE_LIMITED'}});
  });

  it.each([
    ['default pagination','/v1/documents','limit=50&offset=0',50,0],
    ['explicit pagination','/v1/documents?limit=20&offset=40','limit=20&offset=40',20,40],
  ] as const)('uses %s for API document lists',async(_label,path,expectedQuery,limit,offset)=>{
    let documentUrl='';
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:read']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.includes('/rest/v1/documents?')){documentUrl=url;return Response.json([]);}
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request(path,{headers:{authorization:`Bearer ds_test_${'d'.repeat(43)}`}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(200);
    expect(new URL(documentUrl).search).toContain(expectedQuery);
    expect(await response.json()).toMatchObject({data:[],limit,offset});
  });

  it.each([
    ['fractional list limit','/v1/documents?limit=1.5','INVALID_PAGINATION','GET'],
    ['nonnumeric list offset','/v1/documents?offset=lots','INVALID_PAGINATION','GET'],
    ['invalid download version','/v1/documents/44444444-4444-4444-8444-444444444444/download?version=archive','INVALID_DOWNLOAD_VERSION','GET'],
    ['invalid status document ID','/v1/documents/not-a-uuid/status','INVALID_DOCUMENT_ID','GET'],
    ['invalid delete document ID','/v1/documents/not-a-uuid','INVALID_DOCUMENT_ID','DELETE'],
  ] as const)('rejects %s before making document queries',async(_label,path,code,method)=>{
    const documentQueries:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:read','documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.includes('/rest/v1/documents'))documentQueries.push(url);
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request(path,{method,headers:{authorization:`Bearer ds_test_${'c'.repeat(43)}`}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({error:{code}});
    expect(documentQueries).toHaveLength(0);
  });

  it('fails closed when the database rate-limit service is unavailable', async () => {
    vi.stubGlobal('fetch',vi.fn(async (input:RequestInfo|URL)=>String(input).endsWith('/rpc/authenticate_api_key')
      ? Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:read']})
      : String(input).endsWith('/rpc/consume_api_rate_limit')?new Response('database unavailable',{status:503}):new Response(null,{status:201})));
    const response=await app.request('/v1/documents',{headers:{authorization:`Bearer ds_test_${'b'.repeat(43)}`}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({error:{code:'AUTH_SERVICE_UNAVAILABLE'}});
  });

  it('logs API-key requests exactly once even when a route already records usage', async () => {
    const logged:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async (input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:read']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.includes('/rest/v1/documents?'))return Response.json([]);
      if(url.endsWith('/rest/v1/api_usage_logs')){logged.push(url);return new Response(null,{status:201});}
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents',{headers:{authorization:`Bearer ds_test_${'c'.repeat(43)}`}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(200);
    expect(logged).toHaveLength(1);
    expect(response.headers.get('x-ratelimit-daily-remaining')).toBe('4999');
  });

  it('rejects malformed organization invitation routes before database access', async () => {
    const response=await app.request('/v1/organizations/not-a-uuid/invitations',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'person@example.com',role:'member'})},env);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({error:{code:'INVALID_INVITATION'}});
    const accept=await app.request('/v1/organization-invitations/accept',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:'invalid'})},env);
    expect(accept.status).toBe(422);
    const member=await app.request('/v1/organizations/not-a-uuid/members/not-a-uuid',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({role:'owner'})},env);
    expect(member.status).toBe(422);
  });

  it('allows PATCH through configured API CORS preflight', async () => {
    const response=await app.request('/v1/organizations/33333333-3333-4333-8333-333333333333/members/22222222-2222-4222-8222-222222222222',{method:'OPTIONS',headers:{origin:'https://example.test','access-control-request-method':'PATCH','access-control-request-headers':'authorization,idempotency-key'}},env);
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-methods')).toContain('PATCH');
    expect(response.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('idempotency-key');
  });

  it('replays a completed API mutation for the same idempotency key', async () => {
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async (input:RequestInfo|URL)=>{
      const url=String(input);calls.push(url);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/begin_api_idempotency'))return Response.json({state:'replay',response_status:200,response_body:{documentId:'44444444-4444-4444-8444-444444444444',status:'voided'}});
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents/44444444-4444-4444-8444-444444444444/void',{method:'POST',headers:{authorization:`Bearer ds_test_${'d'.repeat(43)}`,'idempotency-key':'void-request-0001'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(200);
    expect(response.headers.get('idempotency-replayed')).toBe('true');
    expect(await response.json()).toMatchObject({status:'voided'});
    expect(calls.some(url=>url.endsWith('/rpc/void_document'))).toBe(false);
  });

  it('replays API document creation without reaching storage again', async()=>{
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);calls.push(url);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/begin_api_idempotency'))return Response.json({state:'replay',response_status:201,response_body:{data:{id:'44444444-4444-4444-8444-444444444444',status:'preparing'}}});
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents',{method:'POST',headers:{authorization:`Bearer ds_test_${'f'.repeat(43)}`,'content-type':'application/pdf','content-length':'8','x-document-title':'Contract','x-file-name':'contract.pdf','idempotency-key':'create-document-001'},body:'%PDF-abc'},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(201);
    expect(response.headers.get('idempotency-replayed')).toBe('true');
    expect(await response.json()).toMatchObject({data:{id:'44444444-4444-4444-8444-444444444444'}});
    expect(calls.some(url=>url.includes('/storage/v1/object/'))).toBe(false);
  });

  it('preserves the original PDF stream after computing an idempotency fingerprint',async()=>{
    let uploaded='';
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/begin_api_idempotency'))return Response.json({state:'started'});
      if(url.endsWith('/rpc/get_org_usage'))return Response.json({document_bytes:0});
      if(url.includes('/rest/v1/organizations?'))return Response.json([{created_by:'22222222-2222-4222-8222-222222222222'}]);
      if(url.endsWith('/rpc/reserve_document_storage'))return new Response(null,{status:204});
      if(url.endsWith('/rest/v1/documents'))return Response.json([{id:'44444444-4444-4444-8444-444444444444',organization_id:'33333333-3333-4333-8333-333333333333',title:'Contract',file_name:'contract.pdf',storage_path:'33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444/original.pdf',status:'preparing',api_environment:'test',file_size:8,created_at:'2026-11-24T00:00:00Z',completed_at:null,completed_sha256:null}]);
      if(url.includes('/storage/v1/object/original-documents/')){uploaded=await new Response(init?.body).text();return new Response(null,{status:200});}
      if(url.includes('/rest/v1/documents?')&&init?.method==='PATCH')return new Response(null,{status:204});
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      if(url.endsWith('/rpc/complete_api_idempotency'))return new Response(null,{status:204});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents',{method:'POST',headers:{authorization:`Bearer ds_test_${'i'.repeat(43)}`,'content-type':'application/pdf','content-length':'8','x-document-title':'Contract','x-file-name':'contract.pdf','idempotency-key':'create-document-002'},body:'%PDF-abc'},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(201);
    expect(uploaded).toBe('%PDF-abc');
  });

  it('decrypts a send replay only with the same API key',async()=>{
    const authorization=`Bearer ds_test_${'g'.repeat(43)}`;
    const signingBody={documentId:'44444444-4444-4444-8444-444444444444',invitations:[{signerId:'55555555-5555-4555-8555-555555555555',url:'https://example.test/sign/one-time-secret'}]};
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const keyBytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(authorization.slice(7)));
    const key=await crypto.subtle.importKey('raw',keyBytes,'AES-GCM',false,['encrypt']);
    const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode('/v1/documents/44444444-4444-4444-8444-444444444444/send\nsend-document-0001')},key,new TextEncoder().encode(JSON.stringify(signingBody)));
    const envelope={__digsignEncrypted:1,iv:btoa(String.fromCharCode(...iv)),ciphertext:btoa(String.fromCharCode(...new Uint8Array(encrypted)))};
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/begin_api_idempotency'))return Response.json({state:'replay',response_status:201,response_body:envelope});
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents/44444444-4444-4444-8444-444444444444/send',{method:'POST',headers:{authorization,'idempotency-key':'send-document-0001'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(201);
    expect(response.headers.get('idempotency-replayed')).toBe('true');
    expect(await response.json()).toEqual(signingBody);
  });

  it('stores sent invitation links encrypted in the idempotency replay record',async()=>{
    const authorization=`Bearer ds_test_${'h'.repeat(43)}`;
    let stored:Record<string,unknown>|undefined;
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/begin_api_idempotency'))return Response.json({state:'started'});
      if(url.includes('/rest/v1/documents?'))return Response.json([{id:'44444444-4444-4444-8444-444444444444',organization_id:'33333333-3333-4333-8333-333333333333',title:'Contract',storage_path:'org/doc/original.pdf',status:'preparing',api_environment:'test',upload_ready:true,signing_mode:'parallel',expires_at:null,signing_pdf_path:null,completed_pdf_path:null}]);
      if(url.includes('/rest/v1/document_signers?'))return Response.json([{id:'55555555-5555-4555-8555-555555555555',email:'signer@example.test',display_name:'Test Signer',signing_order:1,status:'pending'}]);
      if(url.includes('/rest/v1/document_fields?'))return Response.json([{id:'66666666-6666-4666-8666-666666666666',signer_id:'55555555-5555-4555-8555-555555555555',field_type:'signature'}]);
      if(url.endsWith('/rpc/create_signing_invitations'))return Response.json({created:1});
      if(url.endsWith('/rpc/complete_api_idempotency')){stored=JSON.parse(String(init?.body)) as Record<string,unknown>;return new Response(null,{status:204});}
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents/44444444-4444-4444-8444-444444444444/send',{method:'POST',headers:{authorization,'idempotency-key':'send-document-0002'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(201);
    const body=await response.json() as {invitations:{url:string}[]};
    expect(body.invitations[0].url).toMatch(/^https:\/\/example\.test\/sign\/[A-Za-z0-9_-]{43}$/);
    const saved=(stored?.p_body as {__digsignEncrypted?:number;iv?:string;ciphertext?:string}|undefined);
    expect(saved?.__digsignEncrypted).toBe(1);
    expect(JSON.stringify(saved)).not.toContain(body.invitations[0].url);
    const keyBytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(authorization.slice(7)));
    const cryptoKey=await crypto.subtle.importKey('raw',keyBytes,'AES-GCM',false,['decrypt']);
    const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:Uint8Array.from(atob(saved!.iv!),ch=>ch.charCodeAt(0)),additionalData:new TextEncoder().encode('/v1/documents/44444444-4444-4444-8444-444444444444/send\nsend-document-0002')},cryptoKey,Uint8Array.from(atob(saved!.ciphertext!),ch=>ch.charCodeAt(0)));
    expect(JSON.parse(new TextDecoder().decode(clear))).toEqual(body);
  });

  it.each([
    ['conflict','IDEMPOTENCY_KEY_REUSED'],
    ['in_progress','IDEMPOTENCY_IN_PROGRESS'],
  ] as const)('rejects idempotency %s state safely', async (state,code) => {
    vi.stubGlobal('fetch',vi.fn(async (input:RequestInfo|URL)=>{
      const url=String(input);
      if(url.endsWith('/rpc/authenticate_api_key'))return Response.json({id:'11111111-1111-4111-8111-111111111111',user_id:'22222222-2222-4222-8222-222222222222',organization_id:'33333333-3333-4333-8333-333333333333',environment:'test',scopes:['documents:write']});
      if(url.endsWith('/rpc/consume_api_rate_limit'))return Response.json({allowed:true,limit:60,remaining:59,daily_limit:5000,daily_remaining:4999,retry_after:1});
      if(url.endsWith('/rpc/begin_api_idempotency'))return Response.json({state});
      if(url.endsWith('/rest/v1/api_usage_logs'))return new Response(null,{status:201});
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request('/v1/documents/44444444-4444-4444-8444-444444444444/void',{method:'POST',headers:{origin:'https://example.test',authorization:`Bearer ds_test_${'e'.repeat(43)}`,'idempotency-key':'void-request-0002'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'test'});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error:{code}});
    expect(response.headers.get('access-control-allow-origin')).toBe('https://example.test');
    if(state==='in_progress')expect(response.headers.get('retry-after')).toBe('2');
  });

  it('validates verification document IDs before calling the Edge Function', async () => {
    const response = await app.request('/v1/verify', { method: 'POST', headers: { 'content-type': 'application/pdf', 'x-document-id': 'invalid', 'x-pdf-size': '5' }, body: '%PDF-' }, env);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_DOCUMENT_ID' } });
  });

  it('uses a structured body limit for large signature submissions', async () => {
    const oversized = JSON.stringify({ signaturePng: 'x'.repeat(910_000) });
    const response = await app.request('/v1/signing/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/sign', { method: 'POST', headers: { 'content-type': 'application/json' }, body: oversized }, env);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'REQUEST_TOO_LARGE' } });
  });

  it('returns paginated API request logs only after checking organization role and key ownership',async()=>{
    const userId='22222222-2222-4222-8222-222222222222';
    const organizationId='33333333-3333-4333-8333-333333333333';
    const keyId='44444444-4444-4444-8444-444444444444';
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
      const url=String(input);calls.push(url);
      if(url.endsWith('/auth/v1/user'))return Response.json({id:userId,email:'developer@example.test'});
      if(url.includes('/rest/v1/organization_members?'))return Response.json([{role:'developer'}]);
      if(url.includes('/rest/v1/api_keys?'))return Response.json([{id:keyId}]);
      if(url.includes('/rest/v1/api_usage_logs?'))return Response.json([{id:123,request_id:'req_abc123',method:'POST',path:'/v1/documents',status_code:201,created_at:'2026-11-25T10:00:00Z'}]);
      throw new Error(`Unexpected fetch ${url}`);
    }));
    const response=await app.request(`/v1/auth/api-keys/${keyId}/usage?organizationId=${organizationId}&page=2&perPage=10`,{headers:{authorization:'Bearer user-token'}},{...env,SUPABASE_URL:'https://supabase.example',SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service'});
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const keyRequest=calls.find(url=>url.includes('/rest/v1/api_keys?'));
    expect(keyRequest&&new URL(keyRequest).searchParams.get('id')).toBe(`eq.${keyId}`);
    expect(keyRequest&&new URL(keyRequest).searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
    const logRequest=calls.find(url=>url.includes('/rest/v1/api_usage_logs?'));
    expect(logRequest&&new URL(logRequest).searchParams.get('api_key_id')).toBe(`eq.${keyId}`);
    expect(logRequest&&new URL(logRequest).searchParams.get('organization_id')).toBe(`eq.${organizationId}`);
    expect(logRequest&&new URL(logRequest).searchParams.get('limit')).toBe('10');
    expect(logRequest&&new URL(logRequest).searchParams.get('offset')).toBe('10');
    expect(await response.json()).toMatchObject({page:2,perPage:10,hasMore:false,data:[{requestId:'req_abc123',method:'POST',statusCode:201}]});
  });
});
