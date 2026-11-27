import { useEffect, useState } from 'react';
import { Bell, Save } from 'lucide-react';
import { supabase } from '../lib/supabase';

type Preferences={document_activity:boolean;webhook_failures:boolean;product_updates:boolean;digest_frequency:'never'|'daily'|'weekly'};
const defaults:Preferences={document_activity:true,webhook_failures:true,product_updates:false,digest_frequency:'never'};

export default function OrganizationPreferences({organizationId}:{organizationId:string}){
  const [preferences,setPreferences]=useState(defaults);const [message,setMessage]=useState('');const [busy,setBusy]=useState(false);const [loading,setLoading]=useState(true);
  useEffect(()=>{
    let active=true;
    async function load(){
      if(!supabase){setLoading(false);setMessage('Configure Supabase before editing notification preferences.');return;}
      const {data:{user},error:userError}=await supabase.auth.getUser();
      if(userError||!user){if(active){setMessage('Log in again to load notification preferences.');setLoading(false);}return;}
      const {data,error}=await supabase.from('notification_preferences').select('document_activity,webhook_failures,product_updates,digest_frequency').eq('organization_id',organizationId).eq('user_id',user.id).maybeSingle();
      if(!active)return;
      if(error){setMessage(error.message.includes('notification_preferences')?'Preferences are unavailable until database migration 0012 is applied.':`Could not load preferences: ${error.message}`);}
      else if(data)setPreferences(data as Preferences);
      setLoading(false);
    }
    setLoading(true);void load();return()=>{active=false;};
  },[organizationId]);
  async function save(){
    if(!supabase)return;
    const {data:{user},error:userError}=await supabase.auth.getUser();if(userError||!user){setMessage('Log in again to save notification preferences.');return;}
    setBusy(true);setMessage('');
    const {error}=await supabase.from('notification_preferences').upsert({organization_id:organizationId,user_id:user.id,...preferences},{onConflict:'organization_id,user_id'});
    setMessage(error?`Preferences were not saved: ${error.message}`:'Preferences saved. No email provider is configured, so saving preferences does not send messages.');setBusy(false);
  }
  return <section className="workspace-panel"><div className="panel-title"><div><h2><Bell size={19}/> Notification preferences</h2><p>Choose which organization activity should be eligible for future notifications.</p></div></div>{loading?<p className="muted">Loading preferences…</p>:<><div className="preference-list">{([['document_activity','Document activity'],['webhook_failures','Webhook delivery failures'],['product_updates','Product updates']] as const).map(([key,label])=><label key={key}><input type="checkbox" checked={preferences[key]} onChange={event=>setPreferences(current=>({...current,[key]:event.target.checked}))}/>{label}</label>)}<label>Digest frequency<select value={preferences.digest_frequency} onChange={event=>setPreferences(current=>({...current,digest_frequency:event.target.value as Preferences['digest_frequency']}))}><option value="never">Never</option><option value="daily">Daily</option><option value="weekly">Weekly</option></select></label></div><button className="button" disabled={busy} onClick={()=>void save()}><Save size={15}/>{busy?'Saving…':'Save preferences'}</button></>}{message&&<p className="muted" role="status">{message}</p>}</section>;
}
