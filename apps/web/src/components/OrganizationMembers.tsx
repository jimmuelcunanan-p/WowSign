import { useEffect, useRef, useState } from 'react';
import { ShieldOff, Users, UserRoundCog } from 'lucide-react';
import { supabase } from '../lib/supabase';

const apiBase=(import.meta.env.VITE_API_BASE_URL||'http://localhost:8787').replace(/\/$/,'');
type Member={user_id:string;role:'owner'|'administrator'|'developer'|'member'|'viewer';joined_at:string;display_name:string};

async function apiFetch(path:string,init:RequestInit){
  try{return await fetch(`${apiBase}/v1${path}`,init);}
  catch(error){if(error instanceof TypeError)throw new Error(`Cannot reach the DigSign API at ${apiBase}. Run “npm run dev” from the project folder to start the website and API.`);throw error;}
}

export default function OrganizationMembers({organizationId,role}:{organizationId:string;role:string}){
  const [members,setMembers]=useState<Member[]>([]),[drafts,setDrafts]=useState<Record<string,Member['role']>>({}),[userId,setUserId]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);const loadVersion=useRef(0);
  const canManage=role==='owner'||role==='administrator';
  async function request(path:string,init:RequestInit={}){
    if(!supabase)throw new Error('Supabase Auth is not configured.');const {data:{session}}=await supabase.auth.getSession();if(!session)throw new Error('Log in again to manage organization members.');
    const headers=new Headers(init.headers);headers.set('authorization',`Bearer ${session.access_token}`);if(init.body)headers.set('content-type','application/json');
    const response=await apiFetch(path,{...init,headers});const result=await response.json().catch(()=>null) as {error?:{message?:string};data?:Member[]};if(!response.ok)throw new Error(result?.error?.message||'Member request failed.');return result;
  }
  async function load(){const version=++loadVersion.current;if(!organizationId||!canManage||!supabase)return;try{const client=supabase;const [result,{data:{user}}]=await Promise.all([request(`/organizations/${encodeURIComponent(organizationId)}/members`),client.auth.getUser()]);if(version!==loadVersion.current)return;setMembers(result.data??[]);setDrafts(Object.fromEntries((result.data??[]).map(member=>[member.user_id,member.role])));setUserId(user?.id??'');}catch(error){if(version===loadVersion.current)setMessage(error instanceof Error?error.message:'Could not load organization members.');}}
  useEffect(()=>{setMembers([]);setDrafts({});void load();return()=>{loadVersion.current++;};},[organizationId,canManage]);
  async function save(member:Member){const role=drafts[member.user_id];if(!role||role===member.role)return;setBusy(true);setMessage('');try{await request(`/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(member.user_id)}`,{method:'PATCH',body:JSON.stringify({role})});await load();setMessage(`Updated ${member.display_name||'member'} to ${role}.`);}catch(error){setMessage(error instanceof Error?error.message:'Could not update member role.');}finally{setBusy(false);}}
  async function remove(member:Member){if(!window.confirm(`Remove ${member.display_name||'this member'} from the organization?`))return;setBusy(true);setMessage('');try{await request(`/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(member.user_id)}`,{method:'DELETE'});await load();setMessage('Member removed. Their organization access has been revoked.');}catch(error){setMessage(error instanceof Error?error.message:'Could not remove member.');}finally{setBusy(false);}}
  if(!canManage)return null;
  return <section className="workspace-panel"><div className="panel-title"><div><h2><Users size={20}/> Organization members</h2><p>Only owners and administrators can manage roles. The owner and your own account are protected from changes here.</p></div></div>{message&&<div className="form-message" role="status">{message}</div>}<div className="document-list">{members.map(member=><article className="document-row" key={member.user_id}><span className="pdf-icon"><UserRoundCog size={16}/></span><div className="document-main"><b>{member.display_name||`Member ${member.user_id.slice(0,8)}`}</b><small>{member.user_id} · Joined {new Date(member.joined_at).toLocaleDateString()}</small></div><span className={`document-status status-${member.role}`}>{member.role}</span>{member.role!=='owner'&&member.user_id!==userId&&<div className="document-actions"><select aria-label={`Role for ${member.display_name||member.user_id}`} value={drafts[member.user_id]??member.role} onChange={e=>setDrafts(current=>({...current,[member.user_id]:e.target.value as Member['role']}))}><option value="administrator" disabled={role!=='owner'}>Administrator</option><option value="developer">Developer</option><option value="member">Member</option><option value="viewer">Viewer</option></select><button disabled={busy||drafts[member.user_id]===member.role} onClick={()=>void save(member)}>Save role</button><button disabled={busy} onClick={()=>void remove(member)}><ShieldOff size={14}/> Remove</button></div>}</article>)}</div></section>;
}
