import { useEffect, useState } from 'react';
import { Check, Save, Trash2 } from 'lucide-react';
import { z } from 'zod';
import type { PreviewField } from './PdfPreview';
import { supabase } from '../lib/supabase';

type Signer={id:string;display_name:string};
type SavedField=PreviewField&{signerId:string};
export type LayoutField=Omit<PreviewField,'id'>&{signerIndex:number};
type Template={id:string;name:string;description:string;signing_mode:'sequential'|'parallel';field_layout:unknown};
const layoutSchema=z.array(z.object({type:z.enum(['signature','initials','date','text','checkbox']),page:z.number().int().min(1),x:z.number().min(0).max(1),y:z.number().min(0).max(1),width:z.number().gt(0).max(1),height:z.number().gt(0).max(1),label:z.string().max(120),required:z.boolean(),signerIndex:z.number().int().min(0).max(9)}).refine(field=>field.x+field.width<=1&&field.y+field.height<=1)).min(1).max(100);

export default function DocumentTemplateControls({organizationId,signers,fields,signingMode,pageCount,onApply}: {
  organizationId:string;signers:Signer[];fields:SavedField[];signingMode:'sequential'|'parallel';pageCount:number;onApply:(layout:LayoutField[],mode:'sequential'|'parallel')=>Promise<string|null>;
}){
  const [templates,setTemplates]=useState<Template[]>([]);const [selected,setSelected]=useState('');const [name,setName]=useState('');const [message,setMessage]=useState('');const [busy,setBusy]=useState(false);
  async function load(){
    if(!supabase||!organizationId)return;
    const {data,error}=await supabase.from('document_templates').select('id,name,description,signing_mode,field_layout').eq('organization_id',organizationId).order('updated_at',{ascending:false}).limit(50);
    if(error){setMessage(error.message.includes('document_templates')?'Templates are unavailable until database migration 0012 is applied.':`Could not load templates: ${error.message}`);return;}
    const rows=(data??[]) as Template[];setTemplates(rows);setSelected(current=>rows.some(row=>row.id===current)?current:rows[0]?.id??'');
  }
  useEffect(()=>{void load();},[organizationId]);
  async function save(event:React.FormEvent){
    event.preventDefault();if(!supabase)return;
    if(!fields.length||!signers.length){setMessage('Add signers and fields before saving a template.');return;}
    if(!name.trim()){setMessage('Enter a template name.');return;}
    const layout=fields.map(field=>({type:field.type,page:field.page,x:field.x,y:field.y,width:field.width,height:field.height,label:field.label,required:field.required,signerIndex:signers.findIndex(signer=>signer.id===field.signerId)}));
    if(layout.some(field=>field.signerIndex<0)){setMessage('Every template field must belong to a current signer.');return;}
    const valid=layoutSchema.safeParse(layout);if(!valid.success){setMessage('The current field layout is invalid and cannot be saved as a template.');return;}
    const {data:{user},error:userError}=await supabase.auth.getUser();if(userError||!user){setMessage('Log in again to save a template.');return;}
    setBusy(true);setMessage('');
    const {data,error}=await supabase.from('document_templates').insert({organization_id:organizationId,created_by:user.id,name:name.trim(),signing_mode:signingMode,field_layout:valid.data}).select('id,name,description,signing_mode,field_layout').single();
    if(error||!data)setMessage(`Template could not be saved: ${error?.message??'unknown error'}`);
    else{setTemplates(current=>[data as Template,...current]);setSelected(data.id);setName('');setMessage('Reusable field layout saved.');}
    setBusy(false);
  }
  async function apply(){
    if(!supabase)return;
    if(fields.length){setMessage('Apply a template only to a document with no saved fields.');return;}
    const template=templates.find(row=>row.id===selected);if(!template){setMessage('Choose a saved template first.');return;}
    const parsed=layoutSchema.safeParse(template.field_layout);if(!parsed.success){setMessage('This template has an invalid field layout and cannot be applied.');return;}
    if(Math.max(...parsed.data.map(field=>field.signerIndex))>=signers.length){setMessage(`This template requires at least ${Math.max(...parsed.data.map(field=>field.signerIndex))+1} signers in the same order.`);return;}
    if(pageCount<1||parsed.data.some(field=>field.page>pageCount)){setMessage(`This template references pages beyond this PDF’s ${pageCount} pages.`);return;}
    setBusy(true);setMessage('');
    const result=await onApply(parsed.data,template.signing_mode);
    setMessage(result??'Template fields applied.');setBusy(false);
  }
  async function remove(){
    if(!supabase||!selected)return;
    const template=templates.find(row=>row.id===selected);if(!template||!window.confirm(`Archive template “${template.name}”?`))return;
    setBusy(true);const {error}=await supabase.from('document_templates').update({deleted_at:new Date().toISOString()}).eq('id',selected).eq('organization_id',organizationId);
    if(error)setMessage(`Template could not be archived: ${error.message}`);else{setTemplates(current=>current.filter(row=>row.id!==selected));setSelected('');setMessage('Template archived.');}
    setBusy(false);
  }
  return <section className="prepare-card"><div className="prepare-card-title"><div><h2>Reusable layouts</h2><p>Save normalized fields and assign them by signer order.</p></div></div><form className="add-signer" onSubmit={event=>void save(event)}><label>Template name<input maxLength={120} value={name} onChange={event=>setName(event.target.value)} placeholder="e.g. Service agreement"/></label><button className="button" disabled={busy||!fields.length}><Save size={14}/>Save layout</button></form><label className="template-select">Saved layouts<select value={selected} onChange={event=>setSelected(event.target.value)}><option value="">Choose a layout</option>{templates.map(template=><option key={template.id} value={template.id}>{template.name} · {template.signing_mode}</option>)}</select></label><div className="template-actions"><button className="button button-outline" disabled={busy||!selected||fields.length>0} onClick={()=>void apply()}><Check size={14}/>Apply to this document</button><button className="button button-outline" disabled={busy||!selected} onClick={()=>void remove()} aria-label="Archive selected template"><Trash2 size={14}/>Archive</button></div>{message&&<p className="muted" role="status">{message}</p>}</section>;
}
