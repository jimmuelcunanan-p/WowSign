import { z } from 'zod';

type Env={SUPABASE_URL:string;SUPABASE_SERVICE_ROLE_KEY:string};
const idSchema=z.uuid();
const MAX_BYTES=10*1024*1024;
function error(code:string,message:string,status:number){return Response.json({error:{code,message}},{status,headers:{'cache-control':'no-store'}});}
async function rest(env:Env,path:string){return fetch(`${env.SUPABASE_URL.replace(/\/$/,'')}${path}`,{headers:{apikey:env.SUPABASE_SERVICE_ROLE_KEY,authorization:`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`}});}
export default {async fetch(request:Request,env:Env){
  if(request.method!=='POST')return error('METHOD_NOT_ALLOWED','Use POST.',405);
  const docId=idSchema.safeParse(request.headers.get('x-document-id'));
  if(!docId.success)return error('INVALID_DOCUMENT_ID','A valid X-Document-Id header is required.',422);
  if((request.headers.get('content-type')??'').split(';')[0].trim().toLowerCase()!=='application/pdf')return error('UNSUPPORTED_CONTENT_TYPE','Submit a PDF using application/pdf.',415);
  const size=Number(request.headers.get('content-length')??'0');
  if(!Number.isSafeInteger(size)||size<5)return error('INVALID_FILE_SIZE','A valid Content-Length header is required.',422);
  if(size>MAX_BYTES)return error('FILE_TOO_LARGE','PDF exceeds the 10 MB verification limit.',413);
  if(!request.body)return error('EMPTY_PDF','PDF request body is required.',422);
  const reader=request.body.getReader(),chunks:Uint8Array[]=[];let total=0;
  try{for(;;){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;if(total>MAX_BYTES||total>size){await reader.cancel();return error('FILE_TOO_LARGE','PDF body exceeds its declared size.',413);}chunks.push(part.value);}}catch{return error('INVALID_PDF','PDF upload stream could not be read.',422);}
  if(total!==size)return error('INVALID_PDF','PDF body size did not match Content-Length.',422);
  const bytes=new Uint8Array(total);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.byteLength;}
  if(new TextDecoder().decode(bytes.slice(0,5))!=='%PDF-')return error('INVALID_PDF','File content does not have a PDF header.',422);
  const digest=await crypto.subtle.digest('SHA-256',bytes.buffer as ArrayBuffer);
  const actualHash=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
  const query=new URLSearchParams({select:'id,status,completed_sha256,completed_at',id:`eq.${docId.data}`,api_environment:'eq.live',deleted_at:'is.null',limit:'1'});
  const response=await rest(env,`/rest/v1/documents?${query}`);
  const rows=z.array(z.object({id:z.uuid(),status:z.string(),completed_sha256:z.string().nullable(),completed_at:z.iso.datetime().nullable()})).safeParse(await response.json().catch(()=>null));
  if(!response.ok||!rows.success||!rows.data[0])return error('DOCUMENT_NOT_FOUND','No public live verification record exists for this document ID.',404);
  const record=rows.data[0];
  return Response.json({verified:record.status==='completed'&&record.completed_sha256===actualHash,documentId:record.id,status:record.status,submittedSha256:actualHash,recordedSha256:record.completed_sha256,completedAt:record.completed_at,identityAssurance:'A matching SHA-256 hash establishes byte equality with the recorded file only; it does not verify signer identity or legal validity.'},{headers:{'cache-control':'no-store'}});
}};
