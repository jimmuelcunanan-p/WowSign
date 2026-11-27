import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../index';
import { jsonBody, queryPath, requireUser, secureToken, sha256Hex, supabaseService } from '../supabase';
import { decryptWebhookSecret, encryptWebhookSecret, sendWebhook, validateWebhookUrl } from '../webhooks';

export const developerRoutes = new Hono<AppEnv>();
const uuid = z.uuid();
const keyRows = z.array(z.object({ id: z.uuid(), organization_id: z.uuid(), name: z.string(), key_prefix: z.string(), environment: z.enum(['test','live']), scopes: z.array(z.string()), last_used_at: z.iso.datetime({ offset: true }).nullable(), revoked_at: z.iso.datetime({ offset: true }).nullable(), created_at: z.iso.datetime({ offset: true }) }));
const bodySchema = z.object({ organizationId: uuid, name: z.string().trim().min(1).max(80), environment: z.enum(['test','live']), scopes: z.array(z.enum(['documents:read','documents:write','webhooks:read','webhooks:write'])).min(1).max(4).default(['documents:read','documents:write']) });
function err(c: Context<AppEnv>, code: string, message: string, status: 400|401|403|404|409|422|500|503) { return c.json({ error: { code, message }, requestId: c.get('requestId') }, status); }
export async function developer(c: Context<AppEnv>, org: string) {
  const user = await requireUser(c.env,c.req.header('authorization'));
  if (!user) return { user:null, response:err(c,'UNAUTHORIZED','Valid Supabase authentication is required.',401) };
  const r=await supabaseService(c.env,queryPath('organization_members',{select:'role',organization_id:`eq.${org}`,user_id:`eq.${user.id}`}));
  const rows=z.array(z.object({role:z.string()})).safeParse(await jsonBody(r));
  if(!r.ok||!rows.success)return {user:null,response:err(c,'MEMBERSHIP_LOOKUP_FAILED','Organization membership could not be checked. Verify Worker Supabase settings and migrations.',503)};
  if(!['owner','administrator','developer'].includes(rows.data[0]?.role??'')) return {user:null,response:err(c,'FORBIDDEN','Developer role is required for this organization.',403)};
  return {user,response:null};
}

async function organizationAdmin(c:Context<AppEnv>,org:string){
  const user=await requireUser(c.env,c.req.header('authorization'));
  if(!user)return {user:null,response:err(c,'UNAUTHORIZED','Valid Supabase authentication is required.',401)};
  const result=await supabaseService(c.env,queryPath('organization_members',{select:'role',organization_id:`eq.${org}`,user_id:`eq.${user.id}`,limit:'1'}));
  const rows=z.array(z.object({role:z.string()})).safeParse(await jsonBody(result));
  if(!result.ok||!rows.success)return {user:null,response:err(c,'MEMBERSHIP_LOOKUP_FAILED','Organization membership could not be checked. Verify Worker Supabase settings and migrations.',503)};
  if(!['owner','administrator'].includes(rows.data[0]?.role??''))return {user:null,response:err(c,'FORBIDDEN','Organization owner or administrator role is required.',403)};
  const organization=await supabaseService(c.env,queryPath('organizations',{select:'id',id:`eq.${org}`,deleted_at:'is.null',limit:'1'}));
  const organizations=z.array(z.object({id:uuid})).safeParse(await jsonBody(organization));
  if(!organization.ok||!organizations.success||!organizations.data.length)return {user:null,response:err(c,'ORGANIZATION_NOT_FOUND','Active organization was not found.',404)};
  return {user,response:null};
}

const invitationRows=z.array(z.object({id:uuid,organization_id:uuid,email:z.string(),role:z.string(),expires_at:z.iso.datetime({ offset: true }),accepted_at:z.iso.datetime({ offset: true }).nullable(),revoked_at:z.iso.datetime({ offset: true }).nullable(),created_at:z.iso.datetime({ offset: true })}));
developerRoutes.post('/organizations/:organizationId/invitations',async c=>{
  const org=uuid.safeParse(c.req.param('organizationId'));
  const body=z.object({email:z.string().trim().email().max(254).transform(value=>value.toLowerCase()),role:z.enum(['administrator','developer','member','viewer'])}).safeParse(await c.req.json().catch(()=>null));
  if(!org.success||!body.success)return err(c,'INVALID_INVITATION','Provide a valid organization, email, and non-owner role.',422);
  const {user,response}=await organizationAdmin(c,org.data);if(!user)return response;
  const token=secureToken(),id=crypto.randomUUID(),expiresAt=new Date(Date.now()+7*24*60*60*1000).toISOString();
  const created=await supabaseService(c.env,'/rest/v1/rpc/create_organization_invitation',{method:'POST',body:JSON.stringify({p_org:org.data,p_actor:user.id,p_invite_id:id,p_email:body.data.email,p_role:body.data.role,p_token_hash:await sha256Hex(token),p_expires_at:expiresAt})});
  const createdText=await created.text();let createdPayload:unknown;try{createdPayload=JSON.parse(createdText);}catch{createdPayload=null;}
  const value=z.object({id:uuid,organization_id:uuid,email:z.string(),role:z.string(),expires_at:z.iso.datetime({ offset: true })}).safeParse(createdPayload);
  if(!created.ok||!value.success){if(createdText.includes('INVITATION_ALREADY_PENDING'))return err(c,'INVITATION_ALREADY_PENDING','A pending invitation already exists for this email. Revoke it before creating a replacement.',409);if(createdText.includes('ALREADY_ORGANIZATION_MEMBER'))return err(c,'ALREADY_ORGANIZATION_MEMBER','This email already belongs to the organization.',409);return err(c,'INVITATION_CREATE_FAILED','Invitation could not be created.',503);}
  const origin=c.env.CORS_ORIGINS.split(',')[0]?.trim().replace(/\/$/,'')??'';
  return c.json({invitation:value.data,url:`${origin}/accept-invitation?token=${encodeURIComponent(token)}`,delivery:'manual',warning:'Copy this secure link and send it yourself. DigSign has not sent an email.'},201);
});
developerRoutes.get('/organizations/:organizationId/members',async c=>{
  const org=uuid.safeParse(c.req.param('organizationId'));if(!org.success)return err(c,'INVALID_ORGANIZATION','A valid organization ID is required.',422);
  const {user,response}=await organizationAdmin(c,org.data);if(!user)return response;
  const result=await supabaseService(c.env,queryPath('organization_members',{select:'user_id,role,joined_at',organization_id:`eq.${org.data}`,order:'joined_at.asc',limit:'500'}));
  const rows=z.array(z.object({user_id:uuid,role:z.string(),joined_at:z.iso.datetime({ offset: true })})).safeParse(await jsonBody(result));if(!result.ok||!rows.success)return err(c,'MEMBER_LIST_FAILED','Organization members could not be loaded.',503);
  const ids=rows.data.map(row=>row.user_id);let names=new Map<string,string>();
  if(ids.length){const profiles=await supabaseService(c.env,queryPath('profiles',{select:'id,display_name',id:`in.(${ids.join(',')})`}));const values=z.array(z.object({id:uuid,display_name:z.string()})).safeParse(await jsonBody(profiles));if(profiles.ok&&values.success)names=new Map(values.data.map(profile=>[profile.id,profile.display_name]));}
  return c.json({data:rows.data.map(row=>({...row,display_name:names.get(row.user_id)??''}))});
});
developerRoutes.patch('/organizations/:organizationId/members/:userId',async c=>{
  const org=uuid.safeParse(c.req.param('organizationId')),member=uuid.safeParse(c.req.param('userId'));const body=z.object({role:z.enum(['administrator','developer','member','viewer'])}).safeParse(await c.req.json().catch(()=>null));
  if(!org.success||!member.success||!body.success)return err(c,'INVALID_MEMBER_ROLE','Provide valid organization/member IDs and a supported role.',422);
  const {user,response}=await organizationAdmin(c,org.data);if(!user)return response;
  const result=await supabaseService(c.env,'/rest/v1/rpc/set_organization_member_role',{method:'POST',body:JSON.stringify({p_org:org.data,p_actor:user.id,p_user:member.data,p_role:body.data.role})});
  const value=z.object({organization_id:uuid,user_id:uuid,role:z.string()}).safeParse(await jsonBody(result));if(!result.ok||!value.success)return err(c,'MEMBER_ROLE_UPDATE_FAILED','Member role could not be changed. Owners cannot be demoted and administrators cannot grant administrator access.',403);
  return c.json({member:value.data});
});
developerRoutes.delete('/organizations/:organizationId/members/:userId',async c=>{
  const org=uuid.safeParse(c.req.param('organizationId')),member=uuid.safeParse(c.req.param('userId'));if(!org.success||!member.success)return err(c,'INVALID_MEMBER','Valid organization and member IDs are required.',422);
  const {user,response}=await organizationAdmin(c,org.data);if(!user)return response;
  const result=await supabaseService(c.env,'/rest/v1/rpc/remove_organization_member',{method:'POST',body:JSON.stringify({p_org:org.data,p_actor:user.id,p_user:member.data})});
  const value=z.object({organization_id:uuid,user_id:uuid,removed:z.literal(true)}).safeParse(await jsonBody(result));if(!result.ok||!value.success)return err(c,'MEMBER_REMOVE_FAILED','Member could not be removed. Owners and your own account are protected.',403);
  return c.json({removed:true});
});
developerRoutes.get('/organizations/:organizationId/invitations',async c=>{
  const org=uuid.safeParse(c.req.param('organizationId'));if(!org.success)return err(c,'INVALID_ORGANIZATION','A valid organization ID is required.',422);
  const {user,response}=await organizationAdmin(c,org.data);if(!user)return response;
  const result=await supabaseService(c.env,queryPath('organization_invitations',{select:'id,organization_id,email,role,expires_at,accepted_at,revoked_at,created_at',organization_id:`eq.${org.data}`,order:'created_at.desc',limit:'100'}));
  const rows=invitationRows.safeParse(await jsonBody(result));if(!result.ok||!rows.success)return err(c,'INVITATION_LIST_FAILED','Organization invitations could not be loaded.',503);
  return c.json({data:rows.data});
});
developerRoutes.delete('/organizations/:organizationId/invitations/:id',async c=>{
  const org=uuid.safeParse(c.req.param('organizationId')),id=uuid.safeParse(c.req.param('id'));if(!org.success||!id.success)return err(c,'INVALID_INVITATION','Valid organization and invitation IDs are required.',422);
  const {user,response}=await organizationAdmin(c,org.data);if(!user)return response;
  const result=await supabaseService(c.env,queryPath('organization_invitations',{select:'id',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,accepted_at:'is.null',revoked_at:'is.null'}),{method:'PATCH',headers:{prefer:'return=representation'},body:JSON.stringify({revoked_at:new Date().toISOString()})});
  const rows=z.array(z.object({id:uuid})).safeParse(await jsonBody(result));if(!result.ok||!rows.success||!rows.data.length)return err(c,'INVITATION_NOT_FOUND','Pending invitation was not found.',404);
  return c.json({revoked:true});
});
developerRoutes.post('/organization-invitations/accept',async c=>{
  const body=z.object({token:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).safeParse(await c.req.json().catch(()=>null));if(!body.success)return err(c,'INVITATION_INVALID','Provide a valid invitation token.',422);
  const user=await requireUser(c.env,c.req.header('authorization'));if(!user)return err(c,'UNAUTHORIZED','Log in using the email address the invitation was sent to.',401);
  if(!user.email)return err(c,'EMAIL_UNAVAILABLE','Your authenticated account does not expose a verified email address.',403);
  if(!user.email_confirmed_at)return err(c,'EMAIL_NOT_VERIFIED','Verify your account email before accepting an organization invitation.',403);
  const result=await supabaseService(c.env,'/rest/v1/rpc/accept_organization_invitation',{method:'POST',body:JSON.stringify({p_token_hash:await sha256Hex(body.data.token),p_user:user.id,p_email:user.email.toLowerCase()})});
  const resultText=await result.text();let resultPayload:unknown;try{resultPayload=JSON.parse(resultText);}catch{resultPayload=null;}
  const accepted=z.object({organization_id:uuid,role:z.enum(['administrator','developer','member','viewer'])}).safeParse(resultPayload);
  if(!result.ok||!accepted.success){if(resultText.includes('EMAIL_MISMATCH'))return err(c,'INVITATION_EMAIL_MISMATCH','Log in with the same email address that received the invitation.',403);if(resultText.includes('ALREADY_ORGANIZATION_MEMBER'))return err(c,'ALREADY_ORGANIZATION_MEMBER','You already belong to this organization.',409);return err(c,'INVITATION_INVALID_OR_EXPIRED','This invitation is invalid, expired, or revoked.',404);}
  return c.json({accepted:true,organizationId:accepted.data.organization_id,role:accepted.data.role});
});

const webhookEvents=['document.created','document.sent','document.viewed','document.signed','document.partially_signed','document.completed','document.declined','document.expired','document.voided'] as const;
const webhookRows=z.array(z.object({id:z.uuid(),organization_id:z.uuid(),url:z.string(),environment:z.enum(['test','live']),events:z.array(z.string()),active:z.boolean(),created_at:z.iso.datetime({ offset: true })}));
developerRoutes.post('/webhooks',async c=>{
  const body=z.object({organizationId:uuid,url:z.string().url().max(2048),environment:z.enum(['test','live']).default('live'),events:z.array(z.enum(webhookEvents)).min(1).max(webhookEvents.length)}).safeParse(await c.req.json().catch(()=>null));
  if(!body.success)return err(c,'INVALID_WEBHOOK','Provide organizationId, a public HTTPS URL, and selected event types.',422);
  if(!validateWebhookUrl(body.data.url))return err(c,'INVALID_WEBHOOK_URL','Webhook URLs must use HTTPS and cannot target local or private network addresses.',422);
  const {user,response}=await developer(c,body.data.organizationId);if(!user)return response;
  const secret=`whsec_${secureToken()}`;let ciphertext:string;try{ciphertext=await encryptWebhookSecret(c.env,secret);}catch{return err(c,'ENCRYPTION_NOT_CONFIGURED','Set the 32-byte WEBHOOK_ENCRYPTION_KEY Worker secret before creating webhook endpoints.',503);}
  const created=await supabaseService(c.env,'/rest/v1/webhook_endpoints',{method:'POST',headers:{prefer:'return=representation'},body:JSON.stringify({organization_id:body.data.organizationId,created_by:user.id,url:body.data.url,environment:body.data.environment,events:body.data.events,secret_hash:await sha256Hex(secret),secret_ciphertext:ciphertext})});
  const rows=webhookRows.safeParse(await jsonBody(created));if(!created.ok||!rows.success||!rows.data[0])return err(c,'WEBHOOK_CREATE_FAILED','Webhook endpoint could not be created.',409);
  return c.json({endpoint:rows.data[0],secret,warning:'Copy this signing secret now. It is encrypted for delivery and cannot be shown again.'},201);
});
developerRoutes.get('/webhooks',async c=>{
  const org=uuid.safeParse(c.req.query('organizationId'));if(!org.success)return err(c,'INVALID_ORGANIZATION','A valid organizationId query parameter is required.',400);
  const {response}=await developer(c,org.data);if(response)return response;
  const r=await supabaseService(c.env,queryPath('webhook_endpoints',{select:'id,organization_id,url,environment,events,active,created_at',organization_id:`eq.${org.data}`,order:'created_at.desc',limit:'100'}));const rows=webhookRows.safeParse(await jsonBody(r));if(!r.ok||!rows.success)return err(c,'WEBHOOK_LIST_FAILED','Webhook endpoints could not be loaded.',503);return c.json({data:rows.data});
});
developerRoutes.delete('/webhooks/:id',async c=>{
  const id=uuid.safeParse(c.req.param('id'));const org=uuid.safeParse(c.req.query('organizationId'));if(!id.success||!org.success)return err(c,'INVALID_REQUEST','A valid webhook ID and organizationId are required.',400);
  const {response}=await developer(c,org.data);if(response)return response;
  const r=await supabaseService(c.env,queryPath('webhook_endpoints',{select:'id',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,active:'eq.true'}),{method:'PATCH',headers:{prefer:'return=representation'},body:JSON.stringify({active:false})});const rows=z.array(z.object({id:uuid})).safeParse(await jsonBody(r));if(!r.ok||!rows.success||!rows.data.length)return err(c,'WEBHOOK_DELETE_FAILED','Active endpoint was not found or could not be disabled.',409);return c.json({disabled:true});
});
developerRoutes.get('/webhooks/:id/deliveries',async c=>{
  const id=uuid.safeParse(c.req.param('id'));const org=uuid.safeParse(c.req.query('organizationId'));if(!id.success||!org.success)return err(c,'INVALID_REQUEST','A valid webhook ID and organizationId are required.',400);
  const {response}=await developer(c,org.data);if(response)return response;
  const exists=await supabaseService(c.env,queryPath('webhook_endpoints',{select:'id',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,limit:'1'}));const endpointRows=z.array(z.object({id:uuid})).safeParse(await jsonBody(exists));if(!exists.ok||!endpointRows.success||!endpointRows.data.length)return err(c,'WEBHOOK_NOT_FOUND','Webhook endpoint was not found.',404);
  const result=await supabaseService(c.env,queryPath('webhook_deliveries',{select:'id,event_id,attempt_count,last_status,last_error,delivered_at,next_attempt_at,created_at',endpoint_id:`eq.${id.data}`,order:'created_at.desc',limit:'100'}));const data=await jsonBody(result);if(!result.ok||!Array.isArray(data))return err(c,'DELIVERY_HISTORY_FAILED','Webhook delivery history could not be loaded.',503);return c.json({data});
});
developerRoutes.post('/webhooks/:id/test',async c=>{
  const id=uuid.safeParse(c.req.param('id'));const org=uuid.safeParse(c.req.query('organizationId'));if(!id.success||!org.success)return err(c,'INVALID_REQUEST','A valid webhook ID and organizationId are required.',400);
  const {user,response}=await developer(c,org.data);if(!user)return response;
  const endpoint=await supabaseService(c.env,queryPath('webhook_endpoints',{select:'id,url,secret_ciphertext',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,active:'eq.true',limit:'1'}));const rows=z.array(z.object({id:uuid,url:z.string(),secret_ciphertext:z.string()})).safeParse(await jsonBody(endpoint));if(!endpoint.ok||!rows.success||!rows.data[0])return err(c,'WEBHOOK_NOT_FOUND','Active webhook endpoint was not found.',404);
  const eventId=crypto.randomUUID(),payload={type:'endpoint.test',organizationId:org.data,createdBy:user.id};let secret:string;try{secret=await decryptWebhookSecret(c.env,rows.data[0].secret_ciphertext);}catch{return err(c,'WEBHOOK_SECRET_UNAVAILABLE','Webhook signing secret could not be decrypted.',503);}
  const delivery=await sendWebhook(rows.data[0].url,secret,eventId,'endpoint.test',payload);
  const event=await supabaseService(c.env,'/rest/v1/webhook_events',{method:'POST',headers:{prefer:'return=representation'},body:JSON.stringify({id:eventId,organization_id:org.data,event_type:'endpoint.test',payload})});
  if(!event.ok)return err(c,'WEBHOOK_TEST_LOG_FAILED','Test request result could not be logged.',503);
  const log=await supabaseService(c.env,'/rest/v1/webhook_deliveries',{method:'POST',headers:{prefer:'return=representation'},body:JSON.stringify({event_id:eventId,endpoint_id:id.data,attempt_count:1,last_status:delivery.status||null,last_error:delivery.error,delivered_at:delivery.ok?new Date().toISOString():null,next_attempt_at:delivery.ok||!delivery.status?new Date(Date.now()+100*365*86400000).toISOString():new Date().toISOString()})});
  if(!log.ok)return err(c,'WEBHOOK_TEST_LOG_FAILED','Delivery result could not be saved.',503);
  return c.json({delivered:delivery.ok,status:delivery.status,error:delivery.error||undefined,eventId},delivery.ok?200:502);
});

developerRoutes.post('/auth/api-keys',async c=>{
  const parsed=bodySchema.safeParse(await c.req.json().catch(()=>null));
  if(!parsed.success) return err(c,'INVALID_KEY_REQUEST','Organization, name, environment, and scopes are required.',422);
  const {user,response}=await developer(c,parsed.data.organizationId); if(!user)return response;
  const token=`ds_${parsed.data.environment}_${secureToken()}`;
  const hash=await sha256Hex(token);
  const created=await supabaseService(c.env,'/rest/v1/api_keys',{method:'POST',headers:{prefer:'return=representation'},body:JSON.stringify({organization_id:parsed.data.organizationId,created_by:user.id,name:parsed.data.name,key_prefix:token.slice(0,15),key_hash:hash,environment:parsed.data.environment,scopes:parsed.data.scopes})});
  const payload=await jsonBody(created);
  const rows=keyRows.safeParse(payload);
  const databaseCode=payload&&typeof payload==='object'&&'code'in payload&&typeof payload.code==='string'?payload.code:undefined;
  if(!created.ok){
    console.error({requestId:c.get('requestId'),task:'api-key-create',status:created.status,databaseCode});
    if(databaseCode==='42501')return err(c,'API_KEY_WRITE_PERMISSION_MISSING','The Worker service role cannot write API keys. Apply migration 0020_api_key_service_role_grants.sql.',503);
    if(databaseCode==='23505')return err(c,'API_KEY_CONFLICT','A duplicate API key was detected. Retry once; if it repeats, check the api_keys key_hash constraint.',409);
    return err(c,'KEY_CREATE_FAILED',`API key insert failed (database HTTP ${created.status}${databaseCode?`, code ${databaseCode}`:''}). Check Worker database privileges and migration 0005.`,503);
  }
  if(!rows.success||!rows.data[0]){console.error({requestId:c.get('requestId'),task:'api-key-create',status:created.status,code:'INVALID_INSERT_RESPONSE'});return err(c,'KEY_CREATE_RESPONSE_INVALID','The database accepted the insert but returned an unexpected API key record. Check the api_keys columns and PostgREST schema cache before retrying.',503);}
  return c.json({key:token,record:rows.data[0],warning:'Copy this key now. DigSign cannot show it again.'},201);
});

developerRoutes.get('/auth/api-keys',async c=>{
  const org=uuid.safeParse(c.req.query('organizationId')); if(!org.success)return err(c,'INVALID_ORGANIZATION','A valid organizationId query parameter is required.',400);
  const {response}=await developer(c,org.data); if(response)return response;
  const r=await supabaseService(c.env,queryPath('api_keys',{select:'id,organization_id,name,key_prefix,environment,scopes,last_used_at,revoked_at,created_at',organization_id:`eq.${org.data}`,order:'created_at.desc',limit:'100'}));
  const rows=keyRows.safeParse(await jsonBody(r)); if(!r.ok||!rows.success)return err(c,'KEY_LIST_FAILED','API keys could not be loaded.',503);
  return c.json({data:rows.data});
});

developerRoutes.get('/auth/api-keys/:id/usage',async c=>{
  const id=uuid.safeParse(c.req.param('id'));
  const org=uuid.safeParse(c.req.query('organizationId'));
  const page=z.coerce.number().int().min(1).max(10_000).safeParse(c.req.query('page')??'1');
  const perPage=z.coerce.number().int().min(1).max(100).safeParse(c.req.query('perPage')??'25');
  if(!id.success||!org.success||!page.success||!perPage.success)return err(c,'INVALID_USAGE_QUERY','Provide a valid key and organization UUID, page 1–10000, and perPage 1–100.',400);
  const {response}=await developer(c,org.data);if(response)return response;
  const key=await supabaseService(c.env,queryPath('api_keys',{select:'id',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,limit:'1'}));
  const keyRows=z.array(z.object({id:uuid})).safeParse(await jsonBody(key));
  if(!key.ok||!keyRows.success)return err(c,'KEY_LOOKUP_FAILED','API key access could not be checked.',503);
  if(!keyRows.data.length)return err(c,'KEY_NOT_FOUND','API key was not found in this organization.',404);
  const offset=(page.data-1)*perPage.data;
  const result=await supabaseService(c.env,queryPath('api_usage_logs',{select:'id,request_id,method,path,status_code,created_at',organization_id:`eq.${org.data}`,api_key_id:`eq.${id.data}`,order:'created_at.desc',limit:String(perPage.data),offset:String(offset)}));
  const logs=z.array(z.object({id:z.number().int().positive(),request_id:z.string(),method:z.string(),path:z.string(),status_code:z.number().int(),created_at:z.iso.datetime({ offset: true })})).safeParse(await jsonBody(result));
  if(!result.ok||!logs.success)return err(c,'USAGE_LOGS_UNAVAILABLE','API request logs could not be loaded. Apply migration 0005 and check database permissions.',503);
  c.header('Cache-Control','no-store, private');
  return c.json({data:logs.data.map(({id:logId,request_id,method,path,status_code,created_at})=>({id:logId,requestId:request_id,method,path,statusCode:status_code,createdAt:created_at})),page:page.data,perPage:perPage.data,hasMore:logs.data.length===perPage.data});
});

developerRoutes.delete('/auth/api-keys/:id',async c=>{
  const id=uuid.safeParse(c.req.param('id')); const org=uuid.safeParse(c.req.query('organizationId')); if(!id.success||!org.success)return err(c,'INVALID_REQUEST','A valid key ID and organizationId are required.',400);
  const {response}=await developer(c,org.data); if(response)return response;
  const r=await supabaseService(c.env,queryPath('api_keys',{select:'id',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,revoked_at:'is.null'}),{method:'PATCH',headers:{prefer:'return=representation'},body:JSON.stringify({revoked_at:new Date().toISOString()})});
  const rows=z.array(z.object({id:uuid})).safeParse(await jsonBody(r));if(!r.ok||!rows.success||!rows.data.length)return err(c,'KEY_REVOKE_FAILED','Active API key was not found or could not be revoked.',409); return c.json({revoked:true});
});

developerRoutes.post('/auth/api-keys/:id/rotate',async c=>{
  const id=uuid.safeParse(c.req.param('id')); const org=uuid.safeParse(c.req.query('organizationId')); if(!id.success||!org.success)return err(c,'INVALID_REQUEST','A valid key ID and organizationId are required.',400);
  const {user,response}=await developer(c,org.data); if(!user)return response;
  const old=await supabaseService(c.env,queryPath('api_keys',{select:'environment',id:`eq.${id.data}`,organization_id:`eq.${org.data}`,revoked_at:'is.null',limit:'1'}));
  const rows=z.array(z.object({environment:z.enum(['test','live'])})).safeParse(await jsonBody(old));
  if(!old.ok||!rows.success||!rows.data[0])return err(c,'KEY_NOT_FOUND','Active API key was not found.',404);
  const token=`ds_${rows.data[0].environment}_${secureToken()}`; const hash=await sha256Hex(token);
  const rotated=await supabaseService(c.env,'/rest/v1/rpc/rotate_api_key',{method:'POST',body:JSON.stringify({p_old_id:id.data,p_org:org.data,p_user:user.id,p_new_hash:hash,p_new_prefix:token.slice(0,15)})});
  const newRows=keyRows.safeParse(await jsonBody(rotated)); if(!rotated.ok||!newRows.success||!newRows.data[0])return err(c,'KEY_ROTATE_FAILED','Rotation failed; the original key remains active.',409);
  return c.json({key:token,record:newRows.data[0],warning:'Copy this key now. DigSign cannot show it again.'},201);
});

export async function authenticateDeveloperKey(c:Context<AppEnv>,scope:string){
  const cached=c.get('apiKeyAuth');if(cached)return !scope||cached.scopes.includes(scope)?cached:null;
  const raw=c.req.header('authorization')?.replace(/^Bearer\s+/i,'')??'';
  if(!/^ds_(test|live)_[A-Za-z0-9_-]{43}$/.test(raw))return null;
  const result=await supabaseService(c.env,'/rest/v1/rpc/authenticate_api_key',{method:'POST',body:JSON.stringify({p_key_hash:await sha256Hex(raw)})});
  if(!result.ok){c.set('apiAuthUnavailable',true);return null;}
  const info=z.object({id:uuid,user_id:uuid,organization_id:uuid,environment:z.enum(['test','live']),scopes:z.array(z.string())}).safeParse(await jsonBody(result));
  if(!info.success)return null;
  c.set('apiKeyUsage',{id:info.data.id,organization_id:info.data.organization_id});
  const quotaResponse=await supabaseService(c.env,'/rest/v1/rpc/consume_api_rate_limit',{method:'POST',body:JSON.stringify({p_api_key_id:info.data.id})});
  const quota=z.object({allowed:z.boolean(),limit:z.number().int(),remaining:z.number().int(),daily_limit:z.number().int(),daily_remaining:z.number().int(),retry_after:z.number().int()}).safeParse(await jsonBody(quotaResponse));
  if(!quotaResponse.ok||!quota.success){c.set('apiAuthUnavailable',true);return null;}
  c.header('X-RateLimit-Limit',String(quota.data.limit));
  c.header('X-RateLimit-Remaining',String(quota.data.remaining));
  c.header('X-RateLimit-Daily-Limit',String(quota.data.daily_limit));
  c.header('X-RateLimit-Daily-Remaining',String(quota.data.daily_remaining));
  if(!quota.data.allowed){c.set('apiRateLimit',{limit:quota.data.limit,remaining:quota.data.remaining,retryAfter:quota.data.retry_after});return null;}
  c.set('apiKeyAuth',info.data);
  return !scope||info.data.scopes.includes(scope)?info.data:null;
}
