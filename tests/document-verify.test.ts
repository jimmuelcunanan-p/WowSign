import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../supabase/functions/document-verify/index';

const documentId='44444444-4444-4444-8444-444444444444';
const env={SUPABASE_URL:'https://supabase.example',SUPABASE_SERVICE_ROLE_KEY:'service-role-test'};
const bytes=new TextEncoder().encode('%PDF-test-body');
async function hash(input:Uint8Array){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',input)),byte=>byte.toString(16).padStart(2,'0')).join('');}
function request(body=bytes,headers:Record<string,string>={}){return new Request('https://function.example/document-verify',{method:'POST',headers:{'content-type':'application/pdf','content-length':String(body.byteLength),'x-document-id':documentId,...headers},body});}
afterEach(()=>vi.unstubAllGlobals());

describe('document verification Edge Function',()=>{
  it('reports a hash match for a completed live record',async()=>{
    const digest=await hash(bytes);
    const fetchMock=vi.fn(async()=>Response.json([{id:documentId,status:'completed',completed_sha256:digest,completed_at:'2026-11-24T12:00:00Z'}]));
    vi.stubGlobal('fetch',fetchMock);
    const response=await handler.fetch(request(),env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({verified:true,documentId,recordedSha256:digest});
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('api_environment=eq.live');
  });

  it('reports a mismatch without claiming identity assurance',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json([{id:documentId,status:'completed',completed_sha256:'0'.repeat(64),completed_at:'2026-11-24T12:00:00Z'}])));
    const response=await handler.fetch(request(),env);
    expect(await response.json()).toMatchObject({verified:false,identityAssurance:expect.stringContaining('does not verify signer identity')});
  });

  it.each([
    ['wrong method',new Request('https://function.example/document-verify',{method:'GET'}),405],
    ['invalid document id',request(bytes,{'x-document-id':'invalid'}),422],
    ['wrong media type',request(bytes,{'content-type':'text/plain'}),415],
    ['declared oversize',request(bytes,{'content-length':String(10*1024*1024+1)}),413],
  ])('rejects %s before querying the database',async(_label,input,status)=>{
    const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock);
    const response=await handler.fetch(input,env);
    expect(response.status).toBe(status);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails safely when the database has no public verification row',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json([])));
    const response=await handler.fetch(request(),env);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({error:{code:'DOCUMENT_NOT_FOUND'}});
  });
});
