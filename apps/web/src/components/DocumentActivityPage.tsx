import { useEffect, useState } from 'react';
import { ArrowLeft, Activity, AlertTriangle } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';

type ActivityEvent={id:string;actor_type:string;actor_email:string|null;event_type:string;created_at:string};
type DocumentRecord={id:string;title:string;status:string};

export default function DocumentActivityPage(){
  const {id=''}=useParams();
  const navigate=useNavigate();
  const [document,setDocument]=useState<DocumentRecord|null>(null);
  const [events,setEvents]=useState<ActivityEvent[]>([]);
  const [busy,setBusy]=useState(true);
  const [message,setMessage]=useState('');

  useEffect(()=>{
    let active=true;
    async function load(){
      if(!supabase){setMessage('Configure Supabase to view document activity.');setBusy(false);return;}
      const {data:{session}}=await supabase.auth.getSession();
      if(!session){navigate('/login');return;}
      const {data:doc,error:docError}=await supabase.from('documents').select('id,title,status').eq('id',id).maybeSingle();
      if(docError||!doc){if(active){setMessage(docError?.message??'Document not found or access denied.');setBusy(false);}return;}
      const {data:rows,error}=await supabase.from('audit_logs').select('id,actor_type,actor_email,event_type,created_at').eq('document_id',id).order('created_at',{ascending:false}).limit(50);
      if(!active)return;
      if(error){setMessage(`Could not load document activity: ${error.message}`);setBusy(false);return;}
      setDocument(doc as DocumentRecord);setEvents((rows??[]) as ActivityEvent[]);setBusy(false);
    }
    void load();
    return()=>{active=false;};
  },[id,navigate]);

  return <main className="workspace"><Link className="text-link" to="/dashboard"><ArrowLeft size={15}/> Back to workspace</Link>{busy?<section className="workspace-panel"><p className="muted">Loading document activity…</p></section>:!document?<section className="workspace-panel"><div className="form-message" role="alert"><AlertTriangle size={16}/>{message||'Document activity is unavailable.'}</div></section>:<><div className="workspace-top"><div><div className="eyebrow">DOCUMENT ACTIVITY</div><h1>{document.title}</h1><p>Recorded events · status: {document.status.replaceAll('_',' ')}</p></div><Activity size={22}/></div><section className="workspace-panel"><div className="panel-title"><div><h2><Activity size={19}/> Activity timeline</h2><p>Most recent 50 audit events. These records describe application activity and do not independently verify identity.</p></div></div>{events.length?<div className="document-list">{events.map(event=><article className="document-row" key={event.id}><span className="pdf-icon"><Activity size={16}/></span><div className="document-main"><b>{event.event_type.replaceAll('.',' ')}</b><small>{event.actor_email??event.actor_type}</small></div><time dateTime={event.created_at}>{new Date(event.created_at).toLocaleString()}</time></article>)}</div>:<p className="muted">No activity has been recorded for this document.</p>}</section></>}{message&&document&&<div className="form-message" role="status">{message}</div>}</main>;
}
