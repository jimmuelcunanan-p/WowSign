import { z } from 'zod';
import type { DigSignBindings } from './index';
import { jsonBody, supabaseService } from './supabase';

const base64=(bytes:Uint8Array)=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(''));
function fromBase64(value:string){return Uint8Array.from(atob(value),c=>c.charCodeAt(0));}
async function aesKey(env:DigSignBindings){
  if(!env.WEBHOOK_ENCRYPTION_KEY)throw new Error('WEBHOOK_ENCRYPTION_KEY is not configured.');
  const raw=fromBase64(env.WEBHOOK_ENCRYPTION_KEY);
  if(raw.byteLength!==32)throw new Error('WEBHOOK_ENCRYPTION_KEY must be base64 for 32 random bytes.');
  return crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);
}
export async function encryptWebhookSecret(env:DigSignBindings,secret:string){
  const iv=crypto.getRandomValues(new Uint8Array(12));const key=await aesKey(env);
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(secret));
  const payload=new Uint8Array(iv.byteLength+ciphertext.byteLength);payload.set(iv);payload.set(new Uint8Array(ciphertext),iv.byteLength);return base64(payload);
}
export async function decryptWebhookSecret(env:DigSignBindings,value:string){
  const payload=fromBase64(value);if(payload.byteLength<29)throw new Error('Invalid encrypted webhook key.');
  const key=await aesKey(env);const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:payload.slice(0,12)},key,payload.slice(12));return new TextDecoder().decode(plain);
}
export async function hmacHex(secret:string,message:string){
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(message))),b=>b.toString(16).padStart(2,'0')).join('');
}
export function validateWebhookUrl(raw:string){
  let url:URL;try{url=new URL(raw);}catch{return false;}
  if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443')return false;
  const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
  if(host==='localhost'||['localhost','local','internal','test','example','invalid','lan','corp'].some(suffix=>host===suffix||host.endsWith(`.${suffix}`))||host==='metadata.google.internal'||host==='home.arpa'||host.endsWith('.home.arpa'))return false;
  if(host.includes(':'))return false;
  if(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)){
    const octets=host.split('.').map(Number),[a,b]=octets;
    if(octets.some(value=>value<0||value>255)||a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===0||b===2||b===168)||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51)||a===203&&b===0||a===192&&b===88&&octets[2]===99)return false;
  }
  // Reject malformed DNS names (including empty labels and trailing URL encodings).
  if(host.length>253||host.split('.').some(label=>!label||label.length>63||! /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)))return false;
  return true;
}
export async function sendWebhook(url:string,secret:string,eventId:string,eventType:string,payload:unknown){
  if(!validateWebhookUrl(url))return {ok:false,status:0,error:'Webhook URL is not an allowed public HTTPS address.'};
  const timestamp=Math.floor(Date.now()/1000).toString();
  const body=JSON.stringify({id:eventId,type:eventType,createdAt:new Date().toISOString(),data:payload});
  const signature=await hmacHex(secret,`${timestamp}.${body}`);
  try{
    const response=await fetch(url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),headers:{'content-type':'application/json','user-agent':'DigSign-Webhooks/1.0','x-digsign-event':eventType,'x-digsign-delivery':eventId,'x-digsign-signature':`t=${timestamp},v1=${signature}`},body});
    await response.body?.cancel();
    return {ok:response.status>=200&&response.status<300,status:response.status,error:response.status>=300?`Endpoint returned HTTP ${response.status}.`:''};
  }catch(error){return {ok:false,status:0,error:error instanceof Error?error.message:'Webhook delivery failed.'};}
}
const due=z.array(z.object({delivery_id:z.uuid(),event_id:z.uuid(),endpoint_id:z.uuid(),url:z.string(),secret_ciphertext:z.string(),payload:z.unknown(),event_type:z.string(),attempt:z.number().int()}));
export async function processWebhookBatch(env:DigSignBindings){
  if(!env.WEBHOOK_ENCRYPTION_KEY)throw new Error('WEBHOOK_ENCRYPTION_KEY is not configured; delivery queue left untouched.');
  const claimed=await supabaseService(env,'/rest/v1/rpc/claim_webhook_deliveries',{method:'POST',body:JSON.stringify({p_batch:10})});
  const jobs=due.safeParse(await jsonBody(claimed));if(!claimed.ok||!jobs.success)throw new Error('Could not claim webhook delivery batch.');
  await Promise.all(jobs.data.map(async job=>{
    try{
      const secret=await decryptWebhookSecret(env,job.secret_ciphertext);
      const result=await sendWebhook(job.url,secret,job.event_id,job.event_type,job.payload);
      await supabaseService(env,'/rest/v1/rpc/finish_webhook_delivery',{method:'POST',body:JSON.stringify({p_delivery:job.delivery_id,p_status:result.status||null,p_error:result.error,p_delivered:result.ok})});
    }catch(error){
      await supabaseService(env,'/rest/v1/rpc/finish_webhook_delivery',{method:'POST',body:JSON.stringify({p_delivery:job.delivery_id,p_status:null,p_error:error instanceof Error?error.message:'Delivery error',p_delivered:false})});
    }
  }));
  return jobs.data.length;
}
