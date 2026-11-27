import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../index';
import { jsonBody, queryPath, requireUser, supabaseService } from '../supabase';

export const adminRoutes=new Hono<AppEnv>();
const usageSchema=z.object({database_bytes:z.number().nonnegative(),storage_bytes:z.number().nonnegative(),reserved_storage_bytes:z.number().nonnegative(),storage_objects:z.number().nonnegative(),organizations:z.number().nonnegative(),documents:z.number().nonnegative(),api_requests_30d:z.number().nonnegative(),webhook_deliveries_30d:z.number().nonnegative()});
function error(c:Context<AppEnv>,code:string,message:string,status:400|401|403|404|503){return c.json({error:{code,message},requestId:c.get('requestId')},status);}
async function authorizeAdmin(c:Context<AppEnv>){
  const ids=(c.env.PLATFORM_ADMIN_USER_IDS??'').split(',').map(id=>id.trim()).filter(id=>z.uuid().safeParse(id).success);
  if(!ids.length)return error(c,'ADMIN_NOT_CONFIGURED','Platform administrator access is not configured.',503);
  const user=await requireUser(c.env,c.req.header('authorization'));
  if(!user)return error(c,'UNAUTHORIZED','A valid Supabase user session is required.',401);
  if(!ids.includes(user.id))return error(c,'FORBIDDEN','Platform administrator access is required.',403);
  return user;
}
function pageParams(c:Context<AppEnv>){
  const page=z.coerce.number().int().min(1).max(10_000).safeParse(c.req.query('page')??'1');
  const perPage=z.coerce.number().int().min(1).max(100).safeParse(c.req.query('perPage')??'50');
  return page.success&&perPage.success?{page:page.data,perPage:perPage.data,offset:(page.data-1)*perPage.data}:null;
}

adminRoutes.get('/admin/resources',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const response=await supabaseService(c.env,'/rest/v1/rpc/get_platform_resource_usage',{method:'POST',body:'{}'});
  const data=usageSchema.safeParse(await jsonBody(response));
  if(!response.ok||!data.success)return error(c,'RESOURCE_USAGE_UNAVAILABLE','Provider resource usage could not be loaded. Apply migration 0011 and check database permissions.',503);
  const jobResponse=await supabaseService(c.env,queryPath('platform_maintenance_runs',{select:'task,last_ran_at',task:'like.scheduled:*',order:'task.asc',limit:'20'}));
  const jobs=z.array(z.object({task:z.string().max(120),last_ran_at:z.iso.datetime({ offset: true })})).safeParse(await jsonBody(jobResponse));
  if(!jobResponse.ok||!jobs.success)return error(c,'SCHEDULED_JOBS_UNAVAILABLE','Scheduled job history could not be loaded. Apply migration 0006 and check database permissions.',503);
  const resourceLimits=await supabaseService(c.env,queryPath('platform_resource_limits',{select:'max_documents_per_organization,project_storage_cap_bytes',singleton:'eq.true',limit:'1'}));
  const limits=z.array(z.object({max_documents_per_organization:z.number().int().positive(),project_storage_cap_bytes:z.number().int().positive()})).safeParse(await jsonBody(resourceLimits));
  if(!resourceLimits.ok||!limits.success||!limits.data[0])return error(c,'RESOURCE_LIMITS_UNAVAILABLE','Configured application limits could not be loaded. Apply migration 0016 and check database permissions.',503);
  c.header('Cache-Control','no-store, private');
  return c.json({data:data.data,scheduledJobs:jobs.data.map(({task,last_ran_at})=>({task,lastRanAt:last_ran_at})),measuredAt:new Date().toISOString(),limits:{supabaseStorageBytes:1024*1024*1024,appStorageBytes:limits.data[0].project_storage_cap_bytes,supabaseDatabaseBytes:500*1024*1024,maxDocumentsPerOrganization:limits.data[0].max_documents_per_organization},scope:'Current Supabase project; storage byte totals are based on Storage object metadata.'});
});

adminRoutes.get('/admin/errors',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const page=pageParams(c);if(!page)return error(c,'INVALID_PAGINATION','Use page 1–10000 and perPage 1–100.',400);
  const response=await supabaseService(c.env,queryPath('platform_error_logs',{select:'id,request_id,source,code,task,created_at',order:'created_at.desc',limit:String(page.perPage),offset:String(page.offset)}));
  const rows=z.array(z.object({id:z.number().int().positive(),request_id:z.string(),source:z.enum(['http','cron']),code:z.string(),task:z.string().nullable(),created_at:z.iso.datetime({ offset: true })})).safeParse(await jsonBody(response));
  if(!response.ok||!rows.success)return error(c,'ERROR_LOG_UNAVAILABLE','Platform error logs could not be loaded. Apply migration 0015 and check database permissions.',503);
  c.header('Cache-Control','no-store, private');
  return c.json({data:rows.data.map(({id,request_id,source,code,task,created_at})=>({id,requestId:request_id,source,code,task,createdAt:created_at})),page:page.page,perPage:page.perPage,hasMore:rows.data.length===page.perPage});
});

adminRoutes.get('/admin/users',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const page=pageParams(c);if(!page)return error(c,'INVALID_PAGINATION','Use page 1–10000 and perPage 1–100.',400);
  const params=new URLSearchParams({page:String(page.page),per_page:String(page.perPage)});
  const response=await supabaseService(c.env,`/auth/v1/admin/users?${params}`);
  const payload=await jsonBody(response);
  const users=z.object({users:z.array(z.object({
    id:z.uuid(),email:z.string().email().nullable().optional(),created_at:z.iso.datetime({ offset: true }),
    email_confirmed_at:z.iso.datetime({ offset: true }).nullable().optional(),last_sign_in_at:z.iso.datetime({ offset: true }).nullable().optional(),banned_until:z.iso.datetime({ offset: true }).nullable().optional(),
  }).passthrough())}).safeParse(payload);
  if(!response.ok||!users.success)return error(c,'USER_LIST_UNAVAILABLE','Supabase Auth user records could not be loaded.',503);
  c.header('Cache-Control','no-store, private');
  const protectedIds=new Set((c.env.PLATFORM_ADMIN_USER_IDS??'').split(',').map(value=>value.trim()));
  return c.json({data:users.data.users.map(({id,email,created_at,email_confirmed_at,last_sign_in_at,banned_until})=>({id,email:email??null,createdAt:created_at,emailConfirmedAt:email_confirmed_at??null,lastSignInAt:last_sign_in_at??null,bannedUntil:banned_until??null,canBan:!protectedIds.has(id)})),page:page.page,perPage:page.perPage,hasMore:users.data.users.length===page.perPage});
});

adminRoutes.post('/admin/users/:id/ban',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const id=z.uuid().safeParse(c.req.param('id'));
  if(!id.success)return error(c,'INVALID_USER_ID','User ID must be a UUID.',400);
  const configuredAdmins=(c.env.PLATFORM_ADMIN_USER_IDS??'').split(',').map(value=>value.trim());
  if(id.data===user.id||configuredAdmins.includes(id.data))return error(c,'ADMIN_BAN_PROTECTED','The active or configured platform administrator cannot be banned here.',400);
  const response=await supabaseService(c.env,`/auth/v1/admin/users/${encodeURIComponent(id.data)}`,{method:'PUT',body:JSON.stringify({ban_duration:'24h'})});
  if(!response.ok)return error(c,'USER_BAN_FAILED','The account sign-in ban could not be applied.',503);
  c.header('Cache-Control','no-store, private');
  return c.json({userId:id.data,bannedFor:'24h',existingSessionsUnaffected:true});
});

adminRoutes.post('/admin/users/:id/unban',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const id=z.uuid().safeParse(c.req.param('id'));
  if(!id.success)return error(c,'INVALID_USER_ID','User ID must be a UUID.',400);
  const response=await supabaseService(c.env,`/auth/v1/admin/users/${encodeURIComponent(id.data)}`,{method:'PUT',body:JSON.stringify({ban_duration:'none'})});
  if(!response.ok)return error(c,'USER_UNBAN_FAILED','The account sign-in ban could not be removed.',503);
  c.header('Cache-Control','no-store, private');
  return c.json({userId:id.data,banned:false});
});

adminRoutes.get('/admin/organizations',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const page=pageParams(c);if(!page)return error(c,'INVALID_PAGINATION','Use page 1–10000 and perPage 1–100.',400);
  const status=z.enum(['active','suspended','deleted','all']).safeParse(c.req.query('status')??'active');
  if(!status.success)return error(c,'INVALID_STATUS','Status must be active, suspended, deleted, or all.',400);
  const filters:Record<string,string>={select:'id,name,created_by,created_at,deleted_at',order:'created_at.desc',limit:String(page.perPage),offset:String(page.offset)};
  if(status.data==='active')filters.deleted_at='is.null';
  if(status.data==='suspended'||status.data==='deleted')filters.deleted_at='not.is.null';
  const response=await supabaseService(c.env,queryPath('organizations',filters));
  const organizations=z.array(z.object({id:z.uuid(),name:z.string(),created_by:z.uuid(),created_at:z.iso.datetime({ offset: true }),deleted_at:z.iso.datetime({ offset: true }).nullable()})).safeParse(await jsonBody(response));
  if(!response.ok||!organizations.success)return error(c,'ORGANIZATION_LIST_UNAVAILABLE','Organization records could not be loaded.',503);
  c.header('Cache-Control','no-store, private');
  return c.json({data:organizations.data.map(({id,name,created_by,created_at,deleted_at})=>({id,name,createdBy:created_by,createdAt:created_at,status:deleted_at?'suspended':'active',deletedAt:deleted_at})),page:page.page,perPage:page.perPage,hasMore:organizations.data.length===page.perPage});
});

adminRoutes.patch('/admin/organizations/:id',async c=>{
  const user=await authorizeAdmin(c);if(user instanceof Response)return user;
  const id=z.uuid().safeParse(c.req.param('id'));
  const raw=await c.req.json().catch(()=>null);
  const rename=z.object({name:z.string().trim().min(2).max(120)}).safeParse(raw);
  const state=z.object({status:z.enum(['active','suspended'])}).safeParse(raw);
  if(!id.success||(!rename.success&&!state.success))return error(c,'INVALID_ORGANIZATION_UPDATE','Provide a valid organization UUID and either a valid name or active/suspended status.',400);
  const update=rename.success?{name:rename.data.name}:{deleted_at:state.success&&state.data.status==='suspended'?new Date().toISOString():null};
  const response=await supabaseService(c.env,queryPath('organizations',{id:`eq.${id.data}`,select:'id,name,created_by,created_at,deleted_at'}),{method:'PATCH',headers:{prefer:'return=representation'},body:JSON.stringify(update)});
  const rows=z.array(z.object({id:z.uuid(),name:z.string(),created_by:z.uuid(),created_at:z.iso.datetime({ offset: true }),deleted_at:z.iso.datetime({ offset: true }).nullable()})).safeParse(await jsonBody(response));
  if(!response.ok||!rows.success)return error(c,'ORGANIZATION_UPDATE_FAILED','Organization could not be updated.',503);
  if(!rows.data[0])return error(c,'ORGANIZATION_NOT_FOUND','Organization was not found.',404);
  c.header('Cache-Control','no-store, private');
  const item=rows.data[0];
  return c.json({data:{id:item.id,name:item.name,createdBy:item.created_by,createdAt:item.created_at,status:item.deleted_at?'suspended':'active',deletedAt:item.deleted_at}});
});
