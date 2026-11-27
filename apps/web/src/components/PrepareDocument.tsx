import { useEffect, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Copy, Minus, Plus, Send, Trash2 } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { pdfUploadMetadataSchema } from '@digsign/validation';
import type { PreviewField } from './PdfPreview';
import PdfPreview from './PdfPreview';
import DocumentTemplateControls, { type LayoutField } from './DocumentTemplateControls';
import { apiBaseUrl, supabase } from '../lib/supabase';
import '../prepare.css';

type Signer = { id: string; email: string; display_name: string; signing_order: number; status: string };
type SavedField = PreviewField & { signerId: string };
type Doc = { id: string; organization_id: string; title: string; storage_path: string; file_size: number; status: string; signing_mode: 'sequential'|'parallel' };
type Invitation = { signerId: string; email: string; displayName: string; url: string };

const sizes: Record<PreviewField['type'], { width: number; height: number }> = {
  signature: { width: .28, height: .06 }, initials: { width: .14, height: .055 }, date: { width: .18, height: .05 }, text: { width: .32, height: .055 }, checkbox: { width: .06, height: .06 },
};

export default function PrepareDocument() {
  const { id = '' } = useParams(); const navigate = useNavigate();
  const [doc, setDoc] = useState<Doc|null>(null); const [url, setUrl] = useState(''); const [signers, setSigners] = useState<Signer[]>([]); const [fields, setFields] = useState<SavedField[]>([]);
  const [name, setName] = useState(''); const [email, setEmail] = useState(''); const [signingMode, setSigningMode] = useState<'sequential'|'parallel'>('sequential');
  const [selectedSigner, setSelectedSigner] = useState(''); const [selectedType, setSelectedType] = useState<PreviewField['type']>('signature'); const [selectedFieldId, setSelectedFieldId] = useState('');
  const [invites, setInvites] = useState<Invitation[]>([]); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(true); const [saving, setSaving] = useState(false);
  const [pageCount,setPageCount]=useState(0);
  const [originalMissing,setOriginalMissing]=useState(false);
  useEffect(() => {
    let active = true;
    async function load() {
      if (!supabase) { setMessage('Configure Supabase to prepare a document.'); setBusy(false); return; }
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { navigate('/login'); return; }
      const { data: document, error } = await supabase.from('documents').select('id,organization_id,title,storage_path,file_size,status,signing_mode').eq('id', id).maybeSingle();
      if (error || !document) { setMessage(error?.message ?? 'Document not found.'); setBusy(false); return; }
      const download = await fetch(`${apiBaseUrl}/v1/documents/${encodeURIComponent(id)}/download?version=original`, { headers: { authorization: `Bearer ${session.access_token}` } });
      const downloadResult = await download.json().catch(() => null) as { url?: string; error?: { code?: string; message?: string } } | null;
      if (!download.ok || !downloadResult?.url) {
        const missingFile = downloadResult?.error?.code === 'DOCUMENT_FILE_MISSING';
        if (missingFile) { setDoc(document as Doc); setOriginalMissing(true); }
        setMessage(missingFile
          ? 'The document record exists, but its PDF is missing from private storage. Upload the PDF again from the workspace, then prepare the new document.'
          : `Could not open this private PDF: ${downloadResult?.error?.message ?? 'The secure download service is unavailable.'}`);
        setBusy(false);
        return;
      }
      const [signerRows, fieldRows] = await Promise.all([
        supabase.from('document_signers').select('id,email,display_name,signing_order,status').eq('document_id', id).order('signing_order', { ascending: true }),
        supabase.from('document_fields').select('id,signer_id,field_type,page_number,x,y,width,height,label,required').eq('document_id', id).order('page_number', { ascending: true }),
      ]);
      if (!active) return;
      if (signerRows.error || fieldRows.error) { setMessage(`Could not load preparation data: ${signerRows.error?.message ?? fieldRows.error?.message}`); setBusy(false); return; }
      const signersData = (signerRows.data ?? []) as Signer[];
      const fieldsData = (fieldRows.data ?? []).map((field: { id: string; signer_id: string; field_type: PreviewField['type']; page_number: number; x: number|string; y: number|string; width: number|string; height: number|string; label: string; required: boolean }) => ({ id: field.id, signerId: field.signer_id, type: field.field_type, page: field.page_number, x: Number(field.x), y: Number(field.y), width: Number(field.width), height: Number(field.height), label: field.label, required: field.required })) as SavedField[];
      setDoc(document as Doc); setUrl(downloadResult.url); setSigners(signersData); setFields(fieldsData); setSigningMode(document.signing_mode); setSelectedSigner(signersData[0]?.id ?? ''); setBusy(false);
    }
    void load(); return () => { active = false; };
  }, [id, navigate]);

  async function addSigner(event: React.FormEvent) {
    event.preventDefault(); if (!supabase || !doc) return; setMessage(''); setSaving(true);
    if (signers.length >= 10) { setMessage('This free-tier workflow supports up to 10 signers per document.'); setSaving(false); return; }
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { setSaving(false); navigate('/login'); return; }
    const { data, error } = await supabase.from('document_signers').insert({ document_id: doc.id, email: email.trim().toLowerCase(), display_name: name.trim(), signing_order: signers.length + 1 }).select('id,email,display_name,signing_order,status').single();
    if (error || !data) setMessage(`Could not add signer: ${error?.message ?? 'unknown error'}`);
    else { setSigners(current => [...current, data as Signer]); setSelectedSigner(data.id); setEmail(''); setName(''); }
    setSaving(false);
  }

  async function addField(page: number, x: number, y: number) {
    if (!supabase || !doc) return;
    if (!selectedSigner) { setMessage('Add or select a signer before placing fields.'); return; }
    if (!['draft', 'preparing'].includes(doc.status)) { setMessage('Fields are locked after a document is sent.'); return; }
    const size = sizes[selectedType]; const left = Math.min(x, 1 - size.width); const top = Math.min(y, 1 - size.height);
    const { data, error } = await supabase.from('document_fields').insert({ document_id: doc.id, signer_id: selectedSigner, field_type: selectedType, page_number: page, x: left, y: top, width: size.width, height: size.height, label: `${selectedType[0].toUpperCase()}${selectedType.slice(1)}`, required: true }).select('id,signer_id,field_type,page_number,x,y,width,height,label,required').single();
    if (error || !data) { setMessage(`Could not place field: ${error?.message ?? 'unknown error'}`); return; }
    const field: SavedField = { id: data.id, signerId: data.signer_id, type: data.field_type, page: data.page_number, x: Number(data.x), y: Number(data.y), width: Number(data.width), height: Number(data.height), label: data.label, required: data.required };
    setFields(current => [...current, field]); setSelectedFieldId(field.id); setMessage('Field saved.');
  }

  async function updateField(id: string, changes: Partial<Pick<SavedField,'x'|'y'|'width'|'height'|'required'|'label'|'signerId'>>) {
    if (!supabase) return;
    const current = fields.find(field => field.id === id); if (!current) return;
    const next = { ...current, ...changes };
    if (next.x < 0 || next.y < 0 || next.x + next.width > 1 || next.y + next.height > 1 || next.width <= 0 || next.height <= 0) return;
    setSaving(true);
    const { error } = await supabase.from('document_fields').update({ x: next.x, y: next.y, width: next.width, height: next.height, required: next.required, label: next.label, signer_id: next.signerId }).eq('id', id);
    if (error) setMessage(`Could not update field: ${error.message}`); else { setFields(value => value.map(field => field.id === id ? next : field)); setMessage('Field updated.'); }
    setSaving(false);
  }
  async function removeField(id: string) {
    if (!supabase) return;
    if (!['draft', 'preparing'].includes(doc?.status ?? '')) { setMessage('Fields are locked after a document is sent.'); return; }
    const field = fields.find(item => item.id === id);
    if (!field || !window.confirm(`Remove this ${field.label || field.type} field from the document?`)) return;
    setSaving(true); setMessage('');
    try {
      const { error } = await supabase.from('document_fields').delete().eq('id', id);
      if (error) setMessage(`Could not remove field: ${error.message}`);
      else {
        setFields(current => current.filter(item => item.id !== id));
        setSelectedFieldId(current => current === id ? '' : current);
        setMessage('Field removed.');
      }
    } catch (error) {
      setMessage(`Could not remove field: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      setSaving(false);
    }
  }
  async function saveMode(value: 'sequential'|'parallel') {
    if (!supabase || !doc) return;
    const { error } = await supabase.rpc('set_document_signing_mode', { p_document: doc.id, p_mode: value });
    if (error) setMessage(`Could not save signing order: ${error.message}`); else setSigningMode(value);
  }
  async function applyTemplate(layout:LayoutField[],mode:'sequential'|'parallel'):Promise<string|null>{
    if(!supabase||!doc)return 'Document preparation is unavailable.';
    const mapped=layout.map(field=>({document_id:doc.id,signer_id:signers[field.signerIndex]?.id??'',field_type:field.type,page_number:field.page,x:field.x,y:field.y,width:field.width,height:field.height,label:field.label,required:field.required}));
    if(mapped.some(field=>!field.signer_id))return 'Add signers in the same order used when this template was saved.';
    if(mode!==signingMode){const modeResult=await supabase.rpc('set_document_signing_mode',{p_document:doc.id,p_mode:mode});if(modeResult.error)return `Could not apply the template signing order: ${modeResult.error.message}`;setSigningMode(mode);}
    const {data,error}=await supabase.from('document_fields').insert(mapped).select('id,signer_id,field_type,page_number,x,y,width,height,label,required');
    if(error||!data)return `Template fields could not be applied: ${error?.message??'unknown error'}`;
    setFields(data.map((field:{id:string;signer_id:string;field_type:PreviewField['type'];page_number:number;x:number|string;y:number|string;width:number|string;height:number|string;label:string;required:boolean})=>({id:field.id,signerId:field.signer_id,type:field.field_type,page:field.page_number,x:Number(field.x),y:Number(field.y),width:Number(field.width),height:Number(field.height),label:field.label,required:field.required})));
    return null;
  }
  async function sendDocument() {
    if (!supabase || !doc) return;
    if (!signers.length) { setMessage('Add at least one signer first.'); return; }
    if (signers.some(signer=>!fields.some(field=>field.signerId===signer.id&&field.type==='signature'))) { setMessage('Assign a signature field to each signer before sending.'); return; }
    const { data: { session } } = await supabase.auth.getSession(); if (!session) { navigate('/login'); return; }
    setSaving(true); setMessage('');
    try {
      const response = await fetch(`${apiBaseUrl}/v1/documents/${doc.id}/send`, { method: 'POST', headers: { authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json' }, body: '{}' });
      const result = await response.json() as { invitations?: Invitation[]; error?: { message?: string } };
      if (!response.ok) throw new Error(result.error?.message ?? 'Invitations could not be created.');
      setInvites(result.invitations ?? []); setMessage('Secure signing links are ready. Copy and send each link to its signer. No email provider is configured.');
      setDoc(current => current ? { ...current, status: 'sent' } : current);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Invitations could not be created.'); }
    finally { setSaving(false); }
  }
  async function copy(value: string) { try { await navigator.clipboard.writeText(value); setMessage('Signing link copied.'); } catch { setMessage('Clipboard is unavailable. Select and copy the signing link.'); } }

  async function restoreOriginal(event: React.ChangeEvent<HTMLInputElement>) {
    const input=event.currentTarget;const file=input.files?.[0];input.value='';if(!file||!supabase||!doc)return;
    const header=new TextDecoder().decode(await file.slice(0,5).arrayBuffer());
    const valid=pdfUploadMetadataSchema.safeParse({fileName:file.name,contentType:file.type,size:file.size,header});
    if(!valid.success){setMessage('Choose a valid PDF no larger than 10 MB.');return;}
    if(file.size!==doc.file_size){setMessage(`Choose the original PDF with the same file size (${(doc.file_size/1024/1024).toFixed(2)} MB) so the document record stays consistent.`);return;}
    setSaving(true);setMessage('Restoring the original PDF to private storage…');
    const {data:{session}}=await supabase.auth.getSession();
    if(!session){setMessage('Log in again to restore this document.');setSaving(false);return;}
    let response:Response;
    try{response=await fetch(`${apiBaseUrl}/v1/documents/${encodeURIComponent(doc.id)}/upload`,{method:'POST',headers:{authorization:`Bearer ${session.access_token}`,'content-type':'application/pdf'},body:file});}
    catch{setMessage('The API Worker could not be reached. Start npm run dev:api, then retry.');setSaving(false);return;}
    const result=await response.json().catch(()=>null) as {uploaded?:boolean;error?:{message?:string}}|null;
    if(!response.ok||!result?.uploaded){setMessage(`The PDF could not be restored: ${result?.error?.message??'The secure upload service rejected it.'}`);setSaving(false);return;}
    window.location.reload();
  }

  const selectedField = fields.find(field=>field.id===selectedFieldId);
  const previewFields: PreviewField[] = fields.map(({ signerId: _signerId, ...field })=>field);
  if (busy) return <main className="workspace"><p className="muted">Loading document preparation…</p></main>;
  if (!doc || originalMissing) return <main className="workspace"><div className="form-message">{message || 'Document unavailable.'}</div>{originalMissing&&doc&&<section className="workspace-panel"><h2>Restore this document</h2><p>Choose the original PDF with the same file size to restore it to its existing private storage path.</p><label className="button upload-button">Restore original PDF<input type="file" accept="application/pdf,.pdf" disabled={saving} onChange={event=>void restoreOriginal(event)}/></label></section>}<Link className="text-link" to="/dashboard">Back to workspace</Link></main>;
  return <main className="prepare-page"><div className="prepare-top"><Link className="text-link" to="/dashboard"><ArrowLeft size={15}/>Back to workspace</Link><div><div className="eyebrow">DOCUMENT PREPARATION</div><h1>{doc.title}</h1><p>Place fields on the PDF and assign each one to a signer.</p></div><button className="button" disabled={saving || invites.length>0} onClick={()=>void sendDocument()}><Send size={15}/>{saving?'Preparing…':invites.length?'Sent':'Send for signing'}</button></div>
    <div className="prepare-layout"><section className="prepare-preview"><div className="prepare-toolbar"><label>Place a field<select value={selectedType} onChange={event=>setSelectedType(event.target.value as PreviewField['type'])}><option value="signature">Signature</option><option value="initials">Initials</option><option value="date">Date</option><option value="text">Text</option><option value="checkbox">Checkbox</option></select></label><label>Assign to<select value={selectedSigner} onChange={event=>setSelectedSigner(event.target.value)}><option value="">Choose signer</option>{signers.map(signer=><option key={signer.id} value={signer.id}>{signer.display_name}</option>)}</select></label><span>Click a PDF page to place the selected field.</span></div><PdfPreview url={url} fields={previewFields} readOnlyFields onPageCount={setPageCount} onPageClick={(page,x,y)=>void addField(page,x,y)} onFieldClick={setSelectedFieldId}/></section>
      <aside className="prepare-sidebar"><section className="prepare-card"><div className="prepare-card-title"><div><h2>Signers</h2><p>{signers.length} added · maximum 10 for free PDF processing</p></div><div className="order-toggle"><button className={signingMode==='sequential'?'selected':''} onClick={()=>void saveMode('sequential')}>In order</button><button className={signingMode==='parallel'?'selected':''} onClick={()=>void saveMode('parallel')}>Any order</button></div></div>{signers.map((signer,index)=><div className="prepare-signer" key={signer.id}><span className="signer-index">{index+1}</span><div><b>{signer.display_name}</b><small>{signer.email}</small></div><small className="assigned-count">{fields.filter(field=>field.signerId===signer.id).length} fields</small></div>)}<form className="add-signer" onSubmit={event=>void addSigner(event)}><label>Name<input required maxLength={120} value={name} onChange={event=>setName(event.target.value)} placeholder="Full name"/></label><label>Email<input type="email" required maxLength={254} value={email} onChange={event=>setEmail(event.target.value)} placeholder="signer@example.com"/></label><button className="button" disabled={saving || signers.length>=10}>Add signer <Plus size={14}/></button></form></section>
      <DocumentTemplateControls organizationId={doc.organization_id} signers={signers} fields={fields} signingMode={signingMode} pageCount={pageCount} onApply={applyTemplate}/>
      <section className="prepare-card"><div className="prepare-card-title"><div><h2>Signature fields</h2><p>Normalized page coordinates are saved automatically.</p></div></div>{fields.length?fields.map((field,index)=><div className={`field-list-item ${selectedFieldId===field.id?'selected':''}`} key={field.id}><button type="button" className="field-list-select" aria-pressed={selectedFieldId===field.id} onClick={()=>setSelectedFieldId(field.id)}><span className="field-order">{index+1}</span><span><b>{field.label||field.type}</b><small>Page {field.page} · {signers.find(signer=>signer.id===field.signerId)?.display_name??'Signer'}</small></span></button><button type="button" className="danger-icon field-remove-button" disabled={saving || invites.length>0 || !['draft','preparing'].includes(doc.status)} onClick={()=>void removeField(field.id)} aria-label={`Remove ${field.label||field.type} field on page ${field.page}`} title="Remove field"><Trash2 size={14}/></button></div>):<div className="empty-documents compact-empty">Place signature and other fields on the PDF.</div>}{selectedField&&<div className="field-controls"><div className="field-control-title"><b>Adjust field</b><button className="danger-icon" disabled={saving || invites.length>0 || !['draft','preparing'].includes(doc.status)} onClick={()=>void removeField(selectedField.id)} aria-label="Remove field"><Trash2 size={15}/></button></div><label>Assigned signer<select disabled={saving || invites.length>0} value={selectedField.signerId} onChange={event=>void updateField(selectedField.id,{signerId:event.target.value})}>{signers.map(signer=><option key={signer.id} value={signer.id}>{signer.display_name}</option>)}</select></label><label>Field label<input disabled={saving || invites.length>0} maxLength={100} value={selectedField.label} onChange={event=>void updateField(selectedField.id,{label:event.target.value})}/></label><label className="required-toggle"><input type="checkbox" disabled={saving || invites.length>0} checked={selectedField.required} onChange={event=>void updateField(selectedField.id,{required:event.target.checked})}/>Required</label><div className="field-move-controls"><span>Move</span><button disabled={saving || invites.length>0} onClick={()=>void updateField(selectedField.id,{y:Math.max(0,selectedField.y-.02)})} aria-label="Move field up"><ArrowUp size={14}/></button><button disabled={saving || invites.length>0} onClick={()=>void updateField(selectedField.id,{x:Math.max(0,selectedField.x-.02)})} aria-label="Move field left"><ArrowLeft size={14}/></button><button disabled={saving || invites.length>0} onClick={()=>void updateField(selectedField.id,{x:Math.min(1-selectedField.width,selectedField.x+.02)})} aria-label="Move field right"><ArrowRight size={14}/></button><button disabled={saving || invites.length>0} onClick={()=>void updateField(selectedField.id,{y:Math.min(1-selectedField.height,selectedField.y+.02)})} aria-label="Move field down"><ArrowDown size={14}/></button></div><div className="field-move-controls"><span>Resize</span><button disabled={saving || invites.length>0} onClick={()=>void updateField(selectedField.id,{width:Math.min(1-selectedField.x,selectedField.width+.02),height:Math.min(1-selectedField.y,selectedField.height+.01)})} aria-label="Increase field size"><Plus size={14}/></button><button disabled={saving || invites.length>0} onClick={()=>void updateField(selectedField.id,{width:Math.max(.04,selectedField.width-.02),height:Math.max(.035,selectedField.height-.01)})} aria-label="Reduce field size"><Minus size={14}/></button></div></div>}</section>
      </aside></div>
      {message&&<div className="prepare-message" role="status">{message}</div>}{invites.length>0&&<section className="invite-results"><div className="eyebrow">INVITATIONS READY</div><h2>Send each signer their private link.</h2><p>Links are shown once here. Copy them now. No notification was sent.</p>{invites.map(invite=><div className="invite-link-row" key={invite.signerId}><b>{invite.displayName}</b><code>{invite.url}</code><button className="button button-outline" onClick={()=>void copy(invite.url)}><Copy size={14}/>Copy</button></div>)}</section>}
    </main>;
}
