import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from './index';
import { authenticateDeveloperKey } from './routes/developers';
import { jsonBody, sha256Hex, supabaseService } from './supabase';

const MAX_IDEMPOTENT_BODY=10*1024*1024;
const idempotencyKeySchema=z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const claimSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('started')}),
  z.object({state:z.literal('conflict')}),
  z.object({state:z.literal('in_progress')}),
  z.object({state:z.literal('replay'),response_status:z.number().int().min(200).max(299),response_body:z.unknown()}),
]);
const encryptedResponseSchema=z.object({__digsignEncrypted:z.literal(1),iv:z.string(),ciphertext:z.string()});

async function idempotencyCryptoKey(authorization:string,usage:KeyUsage[]){
  const token=authorization.trim().replace(/^Bearer\s+/i,'');
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));
  return crypto.subtle.importKey('raw',digest,'AES-GCM',false,usage);
}
async function encryptReplayBody(body:object,authorization:string,aad:string){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const key=await idempotencyCryptoKey(authorization,['encrypt']);
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(aad)},key,new TextEncoder().encode(JSON.stringify(body)));
  return {__digsignEncrypted:1 as const,iv:btoa(String.fromCharCode(...iv)),ciphertext:btoa(String.fromCharCode(...new Uint8Array(ciphertext)))};
}
async function decryptReplayBody(envelope:{iv:string;ciphertext:string},authorization:string,aad:string){
  const iv=Uint8Array.from(atob(envelope.iv),character=>character.charCodeAt(0));
  const ciphertext=Uint8Array.from(atob(envelope.ciphertext),character=>character.charCodeAt(0));
  const key=await idempotencyCryptoKey(authorization,['decrypt']);
  const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(aad)},key,ciphertext);
  const parsed:unknown=JSON.parse(new TextDecoder().decode(clear));
  return z.record(z.string(),z.unknown()).parse(parsed);
}

async function readBounded(stream:ReadableStream<Uint8Array>|null){
  if(!stream)return new Uint8Array();
  const reader=stream.getReader(),chunks:Uint8Array[]=[];let size=0;
  try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_IDEMPOTENT_BODY){await reader.cancel();return null;}chunks.push(part.value);}}
  finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}return bytes;
}

function fail(c:Context<AppEnv>,code:string,message:string,status:400|401|409|413|422|429|503){return c.json({error:{code,message},requestId:c.get('requestId')},status);}

export const apiMutationIdempotency:MiddlewareHandler<AppEnv>=async(c,next)=>{
  const rawHeader=c.req.header('Idempotency-Key');
  if(!rawHeader)return next();
  const pathname=new URL(c.req.url).pathname;
  const supported=(c.req.method==='POST'&&(pathname==='/v1/documents'||/^\/v1\/documents\/[0-9a-f-]{36}\/(signers|void|send)$/i.test(pathname)))||(c.req.method==='DELETE'&&/^\/v1\/documents\/[0-9a-f-]{36}$/i.test(pathname));
  if(!supported)return fail(c,'IDEMPOTENCY_ENDPOINT_UNSUPPORTED','Idempotency-Key is supported only for document creation, signer creation, send, void, and delete requests.',422);
  const parsedKey=idempotencyKeySchema.safeParse(rawHeader);
  if(!parsedKey.success)return fail(c,'INVALID_IDEMPOTENCY_KEY','Idempotency-Key must contain 8 to 128 letters, numbers, dots, underscores, colons, or hyphens.',422);
  const authHeader=c.req.header('authorization')??'';
  if(!/^Bearer ds_(test|live)_[A-Za-z0-9_-]{43}$/i.test(authHeader))return next();
  const apiKey=await authenticateDeveloperKey(c,'');
  if(!apiKey){
    const limited=c.get('apiRateLimit');if(limited){c.header('Retry-After',String(limited.retryAfter));return fail(c,'RATE_LIMITED','API key request limit reached. Retry after the indicated interval.',429);}
    if(c.get('apiAuthUnavailable'))return fail(c,'AUTH_SERVICE_UNAVAILABLE','API key validation or rate-limit service is unavailable. Try again shortly.',503);
    return fail(c,'UNAUTHORIZED','A valid API key is required.',401);
  }
  const contentLength=Number(c.req.header('content-length')??'0');
  if(Number.isFinite(contentLength)&&contentLength>MAX_IDEMPOTENT_BODY)return fail(c,'REQUEST_TOO_LARGE','Idempotent request bodies are limited to 10 MB.',413);
  const body=await readBounded(c.req.raw.clone().body);
  if(!body)return fail(c,'REQUEST_TOO_LARGE','Idempotent request bodies are limited to 10 MB.',413);
  const bodyHash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',body)),byte=>byte.toString(16).padStart(2,'0')).join('');
  const fingerprint=await sha256Hex(`${c.req.method}\n${pathname}\n${c.req.header('content-type')??''}\n${c.req.header('x-document-title')??''}\n${c.req.header('x-file-name')??''}\n${c.req.header('x-pdf-size')??''}\n${bodyHash}`);
  const claimResponse=await supabaseService(c.env,'/rest/v1/rpc/begin_api_idempotency',{method:'POST',body:JSON.stringify({p_api_key_id:apiKey.id,p_idempotency_key:parsedKey.data,p_request_hash:fingerprint})});
  const claim=claimSchema.safeParse(await jsonBody(claimResponse));
  if(!claimResponse.ok||!claim.success)return fail(c,'IDEMPOTENCY_UNAVAILABLE','Idempotency could not be checked safely. Retry shortly.',503);
  if(claim.data.state==='conflict')return fail(c,'IDEMPOTENCY_KEY_REUSED','This Idempotency-Key was already used with a different request.',409);
  if(claim.data.state==='in_progress'){c.header('Retry-After','2');return fail(c,'IDEMPOTENCY_IN_PROGRESS','An identical request is still being processed. Retry shortly.',409);}
  if(claim.data.state==='replay'){
    let replayBody=claim.data.response_body;
    if(pathname.endsWith('/send')){
      const envelope=encryptedResponseSchema.safeParse(replayBody);
      if(!envelope.success)return fail(c,'IDEMPOTENCY_REPLAY_UNAVAILABLE','The encrypted send response could not be recovered.',503);
      try{replayBody=await decryptReplayBody(envelope.data,authHeader,`${pathname}\n${parsedKey.data}`);}catch{return fail(c,'IDEMPOTENCY_REPLAY_UNAVAILABLE','The encrypted send response could not be recovered with this API key and request key.',503);}
    }
    if(!replayBody||typeof replayBody!=='object'||Array.isArray(replayBody))return fail(c,'IDEMPOTENCY_REPLAY_UNAVAILABLE','The saved response could not be recovered.',503);
    c.header('Idempotency-Replayed','true');return c.json(replayBody as object,claim.data.response_status as 200|201|202);
  }

  await next();
  const response=c.res;
  if(response.status<200||response.status>=300){
    await supabaseService(c.env,'/rest/v1/rpc/release_api_idempotency',{method:'POST',body:JSON.stringify({p_api_key_id:apiKey.id,p_idempotency_key:parsedKey.data})}).catch(()=>null);
    return response;
  }
  const responseBody=await response.clone().json().catch(()=>null);
  if(!responseBody||typeof responseBody!=='object'){
    await supabaseService(c.env,'/rest/v1/rpc/release_api_idempotency',{method:'POST',body:JSON.stringify({p_api_key_id:apiKey.id,p_idempotency_key:parsedKey.data})}).catch(()=>null);
    return response;
  }
  let replayBody=responseBody as object;
  if(pathname.endsWith('/send')){
    try{replayBody=await encryptReplayBody(replayBody,authHeader,`${pathname}\n${parsedKey.data}`);}catch{
      await supabaseService(c.env,'/rest/v1/rpc/release_api_idempotency',{method:'POST',body:JSON.stringify({p_api_key_id:apiKey.id,p_idempotency_key:parsedKey.data})}).catch(()=>null);
      return fail(c,'IDEMPOTENCY_ENCRYPTION_FAILED','The send result could not be protected for safe replay.',503);
    }
  }
  const saved=await supabaseService(c.env,'/rest/v1/rpc/complete_api_idempotency',{method:'POST',body:JSON.stringify({p_api_key_id:apiKey.id,p_idempotency_key:parsedKey.data,p_status:response.status,p_body:replayBody})}).catch(()=>null);
  if(!saved?.ok)return fail(c,'IDEMPOTENCY_SAVE_FAILED','The operation may have completed, but its replay record could not be saved. Retry with the same key.',503);
  return response;
};
