import { useCallback, useEffect, useState } from 'react';
import { Activity, Database, HardDrive, RefreshCw, ShieldAlert, Users, Building2, ChevronLeft, ChevronRight, ShieldOff, ShieldCheck } from 'lucide-react';
import { apiBaseUrl, supabase } from '../lib/supabase';

type ResourceUsage={database_bytes:number;storage_bytes:number;reserved_storage_bytes:number;storage_objects:number;organizations:number;documents:number;api_requests_30d:number;webhook_deliveries_30d:number};
type ResourceResponse={data:ResourceUsage;scheduledJobs:{task:string;lastRanAt:string}[];measuredAt:string;limits:{supabaseStorageBytes:number;appStorageBytes:number;supabaseDatabaseBytes:number;maxDocumentsPerOrganization:number};scope:string};
type AdminUser={id:string;email:string|null;createdAt:string;emailConfirmedAt:string|null;lastSignInAt:string|null;bannedUntil:string|null;canBan:boolean};
type AdminError={id:number;requestId:string;source:'http'|'cron';code:string;task:string|null;createdAt:string};
type AdminOrganization={id:string;name:string;createdBy:string;createdAt:string;status:'active'|'suspended';deletedAt:string|null};
type PageResponse<T>={data:T[];page:number;perPage:number;hasMore:boolean};
type Section='resources'|'users'|'organizations'|'errors';
function jobName(task:string){return task.replace(/^scheduled:/,"").replaceAll("-"," ");}
function bytes(value:number){const units=['B','KB','MB','GB','TB'];let amount=value,index=0;while(amount>=1024&&index<units.length-1){amount/=1024;index++;}return `${amount.toFixed(index?1:0)} ${units[index]}`;}
async function adminRequest<T>(path:string,init:RequestInit={}):Promise<T>{
  if(!supabase)throw new Error('Configure Supabase Auth before using platform administration.');
  const {data:{session},error:sessionError}=await supabase.auth.getSession();
  if(sessionError||!session)throw new Error(sessionError?.message??'Log in with the configured platform administrator account.');
  const response=await fetch(`${apiBaseUrl}/v1${path}`,{...init,headers:{...Object.fromEntries(new Headers(init.headers)),authorization:`Bearer ${session.access_token}`}});
  const payload=await response.json() as {error?:{message?:string}};
  if(!response.ok)throw new Error(payload.error?.message??'Platform data could not be loaded.');
  return payload as T;
}

export default function PlatformAdminDashboard(){
  const [section,setSection]=useState<Section>('resources');
  const [result,setResult]=useState<ResourceResponse|null>(null);
  const [users,setUsers]=useState<PageResponse<AdminUser>|null>(null);
  const [errors,setErrors]=useState<PageResponse<AdminError>|null>(null);
  const [organizations,setOrganizations]=useState<PageResponse<AdminOrganization>|null>(null);
  const [userPage,setUserPage]=useState(1);
  const [organizationPage,setOrganizationPage]=useState(1);
  const [errorPage,setErrorPage]=useState(1);
  const [organizationStatus,setOrganizationStatus]=useState<'active'|'suspended'|'all'>('active');
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const [accountActionId,setAccountActionId]=useState('');
  const [editingOrganizationId,setEditingOrganizationId]=useState('');
  const [organizationName,setOrganizationName]=useState('');
  const loadResources=useCallback(async()=>{
    setBusy(true);setMessage('');setResult(null);
    try{setResult(await adminRequest<ResourceResponse>('/admin/resources'));}
    catch(error){setMessage(error instanceof Error?error.message:'Platform resource usage could not be loaded.');}
    finally{setBusy(false);}
  },[]);
  const loadUsers=useCallback(async(page:number)=>{
    setBusy(true);setMessage('');setUsers(null);
    try{setUsers(await adminRequest<PageResponse<AdminUser>>(`/admin/users?page=${page}&perPage=50`));}
    catch(error){setMessage(error instanceof Error?error.message:'User records could not be loaded.');}
    finally{setBusy(false);}
  },[]);
  const loadErrors=useCallback(async(page:number)=>{
    setBusy(true);setMessage('');setErrors(null);
    try{setErrors(await adminRequest<PageResponse<AdminError>>(`/admin/errors?page=${page}&perPage=50`));}
    catch(error){setMessage(error instanceof Error?error.message:'Worker error records could not be loaded.');}
    finally{setBusy(false);}
  },[]);
  const loadOrganizations=useCallback(async(page:number,status:string)=>{
    setBusy(true);setMessage('');setOrganizations(null);
    try{setOrganizations(await adminRequest<PageResponse<AdminOrganization>>(`/admin/organizations?page=${page}&perPage=50&status=${status}`));}
    catch(error){setMessage(error instanceof Error?error.message:'Organization records could not be loaded.');}
    finally{setBusy(false);}
  },[]);
  async function setAccountBan(user:AdminUser,action:'ban'|'unban'){
    const prompt=action==='ban'?`Block new sign-ins for ${user.email??user.id} for 24 hours? Existing sessions will remain active.`:`Remove the sign-in ban for ${user.email??user.id}?`;
    if(!window.confirm(prompt))return;
    setAccountActionId(user.id);setMessage('');
    try{await adminRequest(`/admin/users/${user.id}/${action}`,{method:'POST'});await loadUsers(userPage);setMessage(action==='ban'?'New sign-ins are blocked for 24 hours. Existing sessions are unaffected.':'The sign-in ban was removed.');}
    catch(error){setMessage(error instanceof Error?error.message:'Account access could not be updated.');}
    finally{setAccountActionId('');}
  }
  async function setOrganizationStatusAction(organization:AdminOrganization,status:'active'|'suspended'){
    const action=status==='suspended'?'Suspend':'Restore';
    if(!window.confirm(`${action} ${organization.name}? ${status==='suspended'?'Organization members and API keys will lose access until restored.':'Member and API-key access will resume.'}`))return;
    setBusy(true);setMessage('');
    try{const result=await adminRequest<{data:AdminOrganization}>(`/admin/organizations/${organization.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({status})});setOrganizations(current=>current?{...current,data:current.data.map(item=>item.id===organization.id?result.data:item)}:current);setMessage(`Organization ${status==='suspended'?'suspended':'restored'}.`);}
    catch(error){setMessage(error instanceof Error?error.message:'Organization status could not be updated.');}
    finally{setBusy(false);}
  }
  async function renameOrganization(event:React.FormEvent<HTMLFormElement>,organization:AdminOrganization){
    event.preventDefault();
    try{
      const result=await adminRequest<{data:AdminOrganization}>(`/admin/organizations/${organization.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({name:organizationName})});
      setOrganizations(current=>current?{...current,data:current.data.map(item=>item.id===organization.id?result.data:item)}:current);
      setEditingOrganizationId('');setMessage('Organization renamed.');
    }catch(error){setMessage(error instanceof Error?error.message:'Organization could not be renamed.');}
  }
  useEffect(()=>{if(section==='resources')void loadResources();else if(section==='users')void loadUsers(userPage);else if(section==='organizations')void loadOrganizations(organizationPage,organizationStatus);else void loadErrors(errorPage);},[section,userPage,organizationPage,organizationStatus,errorPage,loadResources,loadUsers,loadOrganizations,loadErrors]);
  const storagePct=result?(result.data.storage_bytes+result.data.reserved_storage_bytes)/result.limits.appStorageBytes*100:0;
  const databasePct=result?result.data.database_bytes/result.limits.supabaseDatabaseBytes*100:0;
  const refresh=()=>{if(section==='resources')void loadResources();else if(section==='users')void loadUsers(userPage);else if(section==='organizations')void loadOrganizations(organizationPage,organizationStatus);else void loadErrors(errorPage);};
  return <main className="workspace"><div className="workspace-top"><div><div className="eyebrow">PLATFORM OPERATIONS</div><h1>Administration</h1><p>Project-wide records and free-tier usage for configured platform administrators.</p></div><button className="button button-outline" onClick={refresh} disabled={busy}><RefreshCw size={15}/> Refresh</button></div>
    <nav className="workspace-nav" aria-label="Platform administration views"><button className={`button ${section==='resources'?'':'button-outline'}`} onClick={()=>setSection('resources')}><Activity size={15}/> Resources</button><button className={`button ${section==='users'?'':'button-outline'}`} onClick={()=>setSection('users')}><Users size={15}/> Users</button><button className={`button ${section==='organizations'?'':'button-outline'}`} onClick={()=>setSection('organizations')}><Building2 size={15}/> Organizations</button><button className={`button ${section==='errors'?'':'button-outline'}`} onClick={()=>setSection('errors')}><ShieldAlert size={15}/> Errors</button></nav>
    {message&&<div className="form-message" role="alert">{message}</div>}
    {busy&&<section className="workspace-panel"><p className="muted">Loading platform records…</p></section>}
    {section==='resources'&&result&&<><section className="workspace-panel"><div className="panel-title"><div><h2><HardDrive size={19}/> Supabase Storage</h2><p>{bytes(result.data.storage_bytes)} stored + {bytes(result.data.reserved_storage_bytes)} reserved of {bytes(result.limits.appStorageBytes)} DigSign write cap · {bytes(result.limits.supabaseStorageBytes)} Supabase allowance · {result.data.storage_objects.toLocaleString()} objects</p></div><strong>{storagePct.toFixed(1)}%</strong></div><progress max="100" value={Math.min(100,storagePct)} aria-label="Supabase Storage used"/><div className="panel-title resource-secondary"><div><h2><Database size={19}/> Database size</h2><p>{bytes(result.data.database_bytes)} of {bytes(result.limits.supabaseDatabaseBytes)} free-tier allowance</p></div><strong>{databasePct.toFixed(1)}%</strong></div><progress max="100" value={Math.min(100,databasePct)} aria-label="Supabase database storage used"/>{Math.max(storagePct,databasePct)>=80&&<p className="resource-warning"><ShieldAlert size={16}/> Usage has reached 80% of an application or database threshold. New DigSign uploads stop at the configured storage cap; verify provider quota before continuing.</p>}<p className="muted">{result.scope} Database bytes come from PostgreSQL size reporting. Compare these estimates with the Supabase dashboard before making quota decisions.</p><small className="muted">Measured {new Date(result.measuredAt).toLocaleString()}</small></section><section className="workspace-panel"><div className="panel-title"><div><h2><Activity size={19}/> Platform activity</h2><p>Counts across this Supabase project. Per-organization document cap: {result.limits.maxDocumentsPerOrganization.toLocaleString()}.</p></div></div><div className="api-caps"><span>{result.data.organizations.toLocaleString()} active organizations</span><span>{result.data.documents.toLocaleString()} active documents</span><span>{result.data.api_requests_30d.toLocaleString()} API requests in 30 days</span><span>{result.data.webhook_deliveries_30d.toLocaleString()} webhook deliveries in 30 days</span></div></section><section className="workspace-panel"><div className="panel-title"><div><h2><Activity size={19}/> Scheduled jobs</h2><p>Most recent successful free-tier maintenance and delivery runs.</p></div></div>{result.scheduledJobs.length?<div className="api-caps">{result.scheduledJobs.map(job=><span key={job.task}>{jobName(job.task)} · {new Date(job.lastRanAt).toLocaleString()}</span>)}</div>:<p className="muted">No successful scheduled runs have been recorded yet.</p>}</section></>}
    {section==='users'&&users&&<section className="workspace-panel"><div className="panel-title"><div><h2><Users size={19}/> Auth users</h2><p>Account directory · page {users.page} · sign-in bans last 24 hours and do not terminate active sessions.</p></div></div><div className="document-list">{users.data.map(user=><article className="document-row" key={user.id}><span className="pdf-icon"><Users size={16}/></span><div className="document-main"><b>{user.email??'No email address'}</b><small>{user.id} · created {new Date(user.createdAt).toLocaleDateString()}</small></div><span className={`document-status ${user.emailConfirmedAt?'status-completed':'status-preparing'}`}>{user.emailConfirmedAt?'verified':'unverified'}</span><div className="document-main"><small>Last sign in: {user.lastSignInAt?new Date(user.lastSignInAt).toLocaleString():'Never'}</small><small>{user.bannedUntil?`Sign-in ban until ${new Date(user.bannedUntil).toLocaleString()}`:'No active sign-in ban'}</small></div>{user.bannedUntil&&new Date(user.bannedUntil)>new Date()?<button className="button button-outline" disabled={busy||accountActionId===user.id} onClick={()=>void setAccountBan(user,'unban')}><ShieldCheck size={14}/>{accountActionId===user.id?'Updating…':'Unban sign-ins'}</button>:user.canBan&&<button className="button button-outline" disabled={busy||accountActionId===user.id} onClick={()=>void setAccountBan(user,'ban')}><ShieldOff size={14}/>{accountActionId===user.id?'Updating…':'Ban sign-ins 24h'}</button>}</article>)}</div>{!users.data.length&&<p className="muted">No users on this page.</p>}<div className="workspace-nav"><button className="button button-outline" disabled={busy||userPage<=1} onClick={()=>setUserPage(value=>Math.max(1,value-1))}><ChevronLeft size={15}/> Previous</button><button className="button button-outline" disabled={busy||!users.hasMore} onClick={()=>setUserPage(value=>value+1)}>Next <ChevronRight size={15}/></button></div></section>}
    {section==='errors'&&errors&&<section className="workspace-panel"><div className="panel-title"><div><h2><ShieldAlert size={19}/> Worker errors</h2><p>Redacted HTTP exceptions and scheduled task failures · records expire after 30 days.</p></div></div><div className="document-list">{errors.data.map(item=><article className="document-row" key={item.id}><span className="pdf-icon"><ShieldAlert size={16}/></span><div className="document-main"><b>{item.code}{item.task?` · ${item.task}`:''}</b><small>{item.source.toUpperCase()} · request {item.requestId}</small></div><small>{new Date(item.createdAt).toLocaleString()}</small></article>)}</div>{!errors.data.length&&<p className="muted">No retained Worker errors.</p>}<div className="workspace-nav"><button className="button button-outline" disabled={busy||errorPage<=1} onClick={()=>setErrorPage(value=>Math.max(1,value-1))}><ChevronLeft size={15}/> Previous</button><button className="button button-outline" disabled={busy||!errors.hasMore} onClick={()=>setErrorPage(value=>value+1)}>Next <ChevronRight size={15}/></button></div></section>}
    {section==='organizations'&&organizations&&<section className="workspace-panel"><div className="panel-title"><div><h2><Building2 size={19}/> Organizations</h2><p>Organization directory · page {organizations.page}. Suspended organizations retain records and can be restored.</p></div></div><label className="template-select">Organization status<select value={organizationStatus} onChange={event=>{setOrganizationStatus(event.target.value as 'active'|'suspended'|'all');setOrganizationPage(1);}}><option value="active">Active</option><option value="suspended">Suspended</option><option value="all">All</option></select></label><div className="document-list">{organizations.data.map(org=><article className="document-row" key={org.id}><span className="pdf-icon"><Building2 size={16}/></span>{editingOrganizationId===org.id?<form className="rename-box" onSubmit={event=>void renameOrganization(event,org)}><input required minLength={2} maxLength={120} value={organizationName} onChange={event=>setOrganizationName(event.target.value)} aria-label="Organization name"/><button type="submit" className="button button-outline">Save</button><button type="button" className="button button-outline" onClick={()=>setEditingOrganizationId('')}>Cancel</button></form>:<div className="document-main"><b>{org.name}</b><small>{org.id} · owner {org.createdBy}</small></div>}<span className={`document-status ${org.status==='active'?'status-completed':'status-voided'}`}>{org.status}</span><small>Created {new Date(org.createdAt).toLocaleDateString()}</small>{editingOrganizationId!==org.id&&<><button className="button button-outline" onClick={()=>{setEditingOrganizationId(org.id);setOrganizationName(org.name);}}>Rename</button><button className="button button-outline" disabled={busy} onClick={()=>void setOrganizationStatusAction(org,org.status==='active'?'suspended':'active')}>{org.status==='active'?'Suspend':'Restore'}</button></>}</article>)}</div>{!organizations.data.length&&<p className="muted">No organizations on this page.</p>}<div className="workspace-nav"><button className="button button-outline" disabled={busy||organizationPage<=1} onClick={()=>setOrganizationPage(value=>Math.max(1,value-1))}><ChevronLeft size={15}/> Previous</button><button className="button button-outline" disabled={busy||!organizations.hasMore} onClick={()=>setOrganizationPage(value=>value+1)}>Next <ChevronRight size={15}/></button></div></section>}
    <section className="workspace-panel"><p className="muted">Account sign-in bans are temporary and do not terminate active sessions. Organization suspension blocks member RLS access and API-key authentication while retaining records for restoration. Error records omit raw exception text and expire after 30 days. Configure administrator access only for trusted operator accounts; invalid or unset <code>PLATFORM_ADMIN_USER_IDS</code> keeps the endpoints closed.</p></section>
  </main>;
}
