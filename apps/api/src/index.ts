import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';
import { signingRoutes } from './routes/signing';
import { developerRoutes } from './routes/developers';
import { publicApiRoutes } from './routes/public-api';
import { processWebhookBatch } from './webhooks';
import { supabaseService } from './supabase';
import { apiMutationIdempotency } from './idempotency';
import { adminRoutes } from './routes/admin';
import { processStorageCleanupBatch } from './storage-cleanup';

export type DigSignBindings = Env & {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  DIGSIGN_INTERNAL_SIGNING_SECRET?: string;
  WEBHOOK_ENCRYPTION_KEY?: string;
  PLATFORM_ADMIN_USER_IDS?: string;
};
export type ApiKeyAuth={id:string;user_id:string;organization_id:string;environment:'test'|'live';scopes:string[]};
export type AppEnv = { Bindings: DigSignBindings; Variables: { apiRateLimit?: { limit:number; remaining:number; retryAfter:number }; apiAuthUnavailable?:boolean; apiKeyUsage?:{id:string;organization_id:string}; apiKeyAuth?:ApiKeyAuth; apiUsageLogged?:boolean } };
const app = new Hono<AppEnv>();

app.use('*', requestId());
app.use('*', secureHeaders());
app.use('/v1/*',async(c,next)=>{
  await next();
  const auth=c.get('apiKeyUsage');
  if(!auth||c.get('apiUsageLogged'))return;
  try{const logged=await supabaseService(c.env,'/rest/v1/api_usage_logs',{method:'POST',body:JSON.stringify({organization_id:auth.organization_id,api_key_id:auth.id,request_id:c.get('requestId'),method:c.req.method,path:new URL(c.req.url).pathname,status_code:c.res.status})});if(!logged.ok)console.error({task:'api-usage-log',requestId:c.get('requestId'),status:logged.status});}
  catch{console.error({task:'api-usage-log',requestId:c.get('requestId'),code:'API_USAGE_LOG_FAILED'});}
});
app.use('/v1/*', cors({ origin: (origin, c) => {
  if (c.env.CORS_ORIGINS.split(',').map((value: string) => value.trim()).includes(origin)) return origin;
  if (c.env.APP_ENV === 'development') {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)) return origin;
    } catch { /* Non-URL origins are not allowed. */ }
  }
  return '';
}, allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'], allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id', 'X-Document-Id', 'X-Document-Title', 'X-File-Name', 'X-Pdf-Size'], exposeHeaders:['X-RateLimit-Limit','X-RateLimit-Remaining','X-RateLimit-Daily-Limit','X-RateLimit-Daily-Remaining','Retry-After','X-Request-Id','Idempotency-Replayed'], maxAge: 600 }));
app.use('/v1/*',async(c,next)=>{
  if(new URL(c.req.url).pathname==='/v1/openapi.json')return next();
  const url=c.env.SUPABASE_URL?.trim()??'';
  const urlValid=(()=>{try{const parsed=new URL(url);return parsed.protocol==='https:'&&!/your-project|example|placeholder/i.test(parsed.hostname);}catch{return false;}})();
  const isPlaceholder=(value:string|undefined)=>!value?.trim()||/your-|example|placeholder|random-bytes/i.test(value);
  const missing=[!urlValid?'SUPABASE_URL':null,isPlaceholder(c.env.SUPABASE_ANON_KEY)?'SUPABASE_ANON_KEY':null,isPlaceholder(c.env.SUPABASE_SERVICE_ROLE_KEY)?'SUPABASE_SERVICE_ROLE_KEY':null].filter((value):value is string=>value!==null);
  if(missing.length)return c.json({error:{code:'SUPABASE_NOT_CONFIGURED',message:`Configure ${missing.join(', ')} in apps/api/.dev.vars before using this API.`},requestId:c.get('requestId')},503);
  await next();
});
app.use('/v1/*', apiMutationIdempotency);
app.get('/health', c => c.json({ status: 'ok', service: 'digsign-api', requestId: c.get('requestId') }));
app.route('/v1', signingRoutes);
app.route('/v1', developerRoutes);
app.route('/v1', publicApiRoutes);
app.route('/v1', adminRoutes);
app.get('/v1', c => c.json({ name: 'DigSign API', version: '1.0.0', openapi: '/v1/openapi.json', documentation: '/api-documentation' }));
const op=(summary:string,auth=true,parameters:object[]=[])=>({summary,responses:{'200':{description:'Successful response'},'4XX':{description:'Request failed'}},...(auth?{security:[{bearerAuth:[]}]}:{}),...(parameters.length?{parameters}: {})});
const idParameter={name:'id',in:'path',required:true,schema:{type:'string',format:'uuid'}};
const organizationPathParameter={name:'organizationId',in:'path',required:true,schema:{type:'string',format:'uuid'}};
const tokenParameter={name:'token',in:'path',required:true,schema:{type:'string'}};
const idempotencyParameter={name:'Idempotency-Key',in:'header',required:false,schema:{type:'string',minLength:8,maxLength:128},description:'Optional. Successful document create, signer create, send, void, and delete responses replay for 24 hours. Send replay bodies are encrypted with the same API key.'};
const orgParameter={name:'organizationId',in:'query',required:true,schema:{type:'string',format:'uuid'}};
const limitParameter={name:'limit',in:'query',required:false,schema:{type:'integer',minimum:1,maximum:100,default:50}};
const offsetParameter={name:'offset',in:'query',required:false,schema:{type:'integer',minimum:0,maximum:1000000,default:0}};
const openApi = {
  openapi: '3.1.0',
  info: { title: 'DigSign API', version: '1.0.0', description: 'Independent e-signature API. API keys are shown once; test keys begin ds_test_. Per-key rate limits are 60 requests/minute and 5,000/day. Stream application/pdf up to 10 MB; JSON base64 is limited to 2 MB.' },
  servers: [{ url: 'https://digsign-api.{accountSubdomain}.workers.dev/v1', variables:{accountSubdomain:{default:'your-account-subdomain',description:'Cloudflare workers.dev account subdomain'}} }],
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description:'Supabase user access token for developer management; ds_test_/ds_live_ API key for API calls.' } } },
  paths: {
    '/auth/api-keys': { get: op('List organization keys with organizationId query',true,[orgParameter]), post: op('Create one-time API key') },
    '/auth/api-keys/{id}': { delete: op('Revoke API key',true,[idParameter,orgParameter]) },
    '/auth/api-keys/{id}/rotate': { post: op('Atomically rotate API key; replacement shown once',true,[idParameter,orgParameter]) },
    '/auth/api-keys/{id}/usage': { get: op('List bounded request logs for an organization API key',true,[idParameter,orgParameter,{name:'page',in:'query',required:false,schema:{type:'integer',minimum:1,maximum:10000,default:1}},{name:'perPage',in:'query',required:false,schema:{type:'integer',minimum:1,maximum:100,default:25}}]) },
    '/organizations/{organizationId}/invitations': { get: op('List organization invitations',true,[organizationPathParameter]), post: op('Create a manual, expiring organization invitation',true,[organizationPathParameter]) },
    '/organizations/{organizationId}/invitations/{id}': { delete: op('Revoke pending organization invitation',true,[organizationPathParameter,idParameter]) },
    '/organizations/{organizationId}/members': { get: op('List organization members',true,[organizationPathParameter]) },
    '/organizations/{organizationId}/members/{userId}': { patch: op('Change member role',true,[organizationPathParameter,{name:'userId',in:'path',required:true,schema:{type:'string',format:'uuid'}}]), delete: op('Remove member (owner and self protected)',true,[organizationPathParameter,{name:'userId',in:'path',required:true,schema:{type:'string',format:'uuid'}}]) },
    '/organization-invitations/accept': { post: op('Accept an invitation using the verified account email',true) },
    '/admin/resources': { get: op('Get project-wide Supabase usage; requires a configured platform administrator session') },
    '/admin/errors': { get: op('Read paginated, redacted Worker error records; configured platform administrators only') },
    '/admin/users': { get: op('List a paginated page of Supabase Auth users; configured platform administrators only') },
    '/admin/users/{id}/ban': { post: op('Temporarily block new sign-ins for 24 hours; configured platform administrators only',true,[idParameter]) },
    '/admin/users/{id}/unban': { post: op('Remove an account sign-in ban; configured platform administrators only',true,[idParameter]) },
    '/admin/organizations': { get: op('List organizations by status and page; configured platform administrators only') },
    '/admin/organizations/{id}': { patch: op('Rename, suspend, or restore an organization; suspension blocks member RLS access and API-key authentication while retaining data',true,[idParameter]) },
    '/documents': { get: op('List documents with integer limit and offset',true,[limitParameter,offsetParameter]), post: op('Create document using streamed application/pdf body or small JSON base64 body; supports 24-hour idempotency',true,[idempotencyParameter]) },
    '/documents/{id}': { get: op('Get document',true,[idParameter]), delete: op('Soft-delete document',true,[idParameter,idempotencyParameter]) },
    '/documents/{id}/status': { get: op('Get document status',true,[idParameter]) },
    '/documents/{id}/download': { get: op('Create a 120-second download URL for original, current, or completed PDF',true,[idParameter,{name:'version',in:'query',required:false,schema:{type:'string',enum:['original','current','completed'],default:'current'}}]) },
    '/documents/{id}/signers': { post: op('Create signer and normalized assigned fields; idempotency supported for 24 hours',true,[idParameter,idempotencyParameter]) },
    '/documents/{id}/send': { post: op('Send document and return manual invitation links; encrypted idempotency replay supported for 24 hours',true,[idParameter,idempotencyParameter]) },
    '/documents/{id}/void': { post: op('Void an open signing workflow; idempotency supported for 24 hours',true,[idParameter,idempotencyParameter]) },
    '/documents/{id}/certificate': { get: op('Get certificate data and short-lived PDF link',true,[idParameter]) },
    '/verify': { post: op('Verify supplied PDF bytes against a completed live document record',false) },
    '/signing/{token}': { get: op('Load secure signing invitation',false,[tokenParameter]) },
    '/signing/{token}/consent': { post: op('Record explicit e-sign consent',false,[tokenParameter]) },
    '/signing/{token}/sign': { post: op('Submit signer fields and signature',false,[tokenParameter]) },
    '/signing/{token}/decline': { post: op('Decline invitation',false,[tokenParameter]) },
    '/signing/{token}/status': { get: op('Read invitation status',false,[tokenParameter]) },
    '/webhooks': { get: op('List webhooks',true,[orgParameter]), post: op('Create webhook endpoint') },
    '/webhooks/{id}': { delete: op('Disable webhook',true,[idParameter,orgParameter]) },
    '/webhooks/{id}/test': { post: op('Send test webhook and log response',true,[idParameter,orgParameter]) },
    '/webhooks/{id}/deliveries': { get: op('List webhook delivery attempts',true,[idParameter,orgParameter]) },
  },
};
app.get('/v1/openapi.json', c => c.json(openApi));
app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found.' }, requestId: c.get('requestId') }, 404));
app.onError(async (_error, c) => {
  const requestId=c.get('requestId');
  const code=_error instanceof Error&&_error.message==='SUPABASE_UPSTREAM_UNREACHABLE'?'SUPABASE_UPSTREAM_UNREACHABLE':'UNHANDLED_EXCEPTION';
  console.error({requestId,code,errorName:_error instanceof Error?_error.name:'unknown'});
  await supabaseService(c.env,'/rest/v1/platform_error_logs',{method:'POST',body:JSON.stringify({request_id:requestId,source:'http',code:'UNHANDLED_EXCEPTION'})}).catch(()=>null);
  return c.json({ error: code==='SUPABASE_UPSTREAM_UNREACHABLE'?{code,message:'The Supabase project could not be reached. Check SUPABASE_URL and network access.'}:{ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' }, requestId }, code==='SUPABASE_UPSTREAM_UNREACHABLE'?503:500);
});

export default app;

export const scheduled = async (controller: ScheduledController, env: DigSignBindings) => {
  const taskNames=['webhook-delivery','platform-log-retention','api-idempotency-retention','error-log-retention','storage-reservation-retention','document-storage-cleanup'];
  const jobs=await Promise.allSettled([
    processWebhookBatch(env),
    supabaseService(env,'/rest/v1/rpc/purge_expired_platform_logs',{method:'POST',body:'{}'}).then(response=>{if(!response.ok)throw new Error(`Log retention RPC returned ${response.status}.`);}),
    supabaseService(env,'/rest/v1/rpc/purge_expired_api_idempotency',{method:'POST',body:JSON.stringify({p_batch:1000})}).then(response=>{if(!response.ok)throw new Error(`Idempotency retention RPC returned ${response.status}.`);}),
    supabaseService(env,'/rest/v1/rpc/purge_expired_platform_error_logs',{method:'POST',body:JSON.stringify({p_batch:1000})}).then(response=>{if(!response.ok)throw new Error(`Error log retention RPC returned ${response.status}.`);}),
    supabaseService(env,'/rest/v1/rpc/purge_expired_storage_reservations',{method:'POST',body:JSON.stringify({p_batch:1000})}).then(response=>{if(!response.ok)throw new Error(`Storage reservation retention RPC returned ${response.status}.`);}),
    processStorageCleanupBatch(env),
  ]);
  const failures=await Promise.allSettled(jobs.map(async(job,index)=>{
    if(job.status==='fulfilled')return;
    console.error({task:taskNames[index],code:'SCHEDULED_TASK_FAILED'});
    const response=await supabaseService(env,'/rest/v1/platform_error_logs',{method:'POST',body:JSON.stringify({request_id:`cron-${controller.scheduledTime}`,source:'cron',code:'SCHEDULED_TASK_FAILED',task:taskNames[index]})});
    if(!response.ok)throw new Error(`Could not record ${taskNames[index]} failure (${response.status}).`);
  }));
  failures.forEach((result,index)=>{if(result.status==='rejected')console.error({task:`${taskNames[index]}-error-log`,code:'ERROR_LOG_WRITE_FAILED'});});
  const recorded=await Promise.allSettled(jobs.map(async(job,index)=>{
    if(job.status==='rejected')return;
    const response=await supabaseService(env,'/rest/v1/platform_maintenance_runs?on_conflict=task',{method:'POST',headers:{prefer:'resolution=merge-duplicates,return=minimal'},body:JSON.stringify({task:`scheduled:${taskNames[index]}`,last_ran_at:new Date().toISOString()})});
    if(!response.ok)throw new Error(`Could not record ${taskNames[index]} scheduled run (${response.status}).`);
  }));
  recorded.forEach((result,index)=>{if(result.status==='rejected')console.error({task:`${taskNames[index]}-run-log`,code:'MAINTENANCE_RUN_LOG_FAILED'});});
};
