import { useEffect, useRef, useState } from 'react';
import SignaturePad from 'signature_pad';
import { AlertTriangle, ArrowRight, Check, Eraser, FileCheck2, PenLine, ShieldCheck } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import PdfPreview, { type PreviewField } from './PdfPreview';
import { apiBaseUrl } from '../lib/supabase';
import { buildSignerFieldValues, findMissingRequiredSigningField } from '../../../../supabase/functions/_shared/signing-fields';

type SigningData = {
  document: { id: string; title: string; status: string; organization: string };
  signer: { id: string; displayName: string; email: string; status: string };
  fields: PreviewField[];
  documentUrl: string;
  expiresAt: string;
  consentRequired: boolean;
  consentTextVersion: string;
  consentText: string;
};

function typedSignatureImage(name: string) {
  if (!name.trim()) return '';
  const canvas = document.createElement('canvas');
  canvas.width = 720; canvas.height = 180;
  const context = canvas.getContext('2d');
  if (!context) return '';
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#20365f';
  context.font = 'italic 76px "Segoe Script", "Brush Script MT", cursive';
  context.textBaseline = 'middle';
  context.fillText(name.slice(0, 120), 18, 90, 680);
  return canvas.toDataURL('image/png');
}

export default function SigningPage() {
  const { token = '' } = useParams();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const padRef = useRef<SignaturePad | null>(null);
  const [data, setData] = useState<SigningData | null>(null);
  const [method, setMethod] = useState<'drawn' | 'typed'>('drawn');
  const [typedName, setTypedName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [agreed, setAgreed] = useState(false);
  const [consented, setConsented] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [complete, setComplete] = useState(false);
  const [drawnData, setDrawnData] = useState('');

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true); setMessage('');
      try {
        const response = await fetch(`${apiBaseUrl}/v1/signing/${encodeURIComponent(token)}`);
        const result = await response.json() as SigningData | { error?: { message?: string } };
        if (!response.ok) throw new Error('error' in result ? result.error?.message || 'This signing invitation is unavailable.' : 'This signing invitation is unavailable.');
        if (active) { setData(result as SigningData); setConsented(!(result as SigningData).consentRequired); }
      } catch (error) { if (active) setMessage(error instanceof Error ? error.message : 'Signing invitation could not be loaded.'); }
      finally { if (active) setLoading(false); }
    }
    void load();
    return () => { active = false; };
  }, [token]);

  useEffect(() => {
    if (method !== 'drawn' || !canvasRef.current) { padRef.current?.off(); padRef.current = null; return; }
    const canvas = canvasRef.current;
    const resize = () => {
      const ratio = Math.max(window.devicePixelRatio || 1, 1);
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, rect.width * ratio);
      canvas.height = Math.max(1, rect.height * ratio);
      const context = canvas.getContext('2d');
      context?.setTransform(ratio, 0, 0, ratio, 0, 0);
      padRef.current?.clear();
    };
    resize();
    const pad = new SignaturePad(canvas, { minWidth: 0.8, maxWidth: 2.2, penColor: '#20365f', backgroundColor: 'rgba(255,255,255,0)' });
    padRef.current = pad;
    pad.addEventListener('endStroke', () => setDrawnData(pad.isEmpty() ? '' : pad.toDataURL('image/png')));
    window.addEventListener('resize', resize);
    return () => { window.removeEventListener('resize', resize); pad.off(); padRef.current = null; };
  }, [method]);

  const signaturePreview = method === 'drawn' ? drawnData : typedSignatureImage(typedName);
  async function submitConsent() {
    if (!agreed) { setMessage('Check the consent box before continuing.'); return; }
    setBusy(true); setMessage('');
    try {
      const response = await fetch(`${apiBaseUrl}/v1/signing/${encodeURIComponent(token)}/consent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ consent: true }) });
      const result = await response.json() as { error?: { message?: string } };
      if (!response.ok) throw new Error(result.error?.message || 'Consent could not be recorded.');
      setConsented(true);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Consent could not be recorded.'); }
    finally { setBusy(false); }
  }
  async function sign() {
    if (!data || !consented) { setMessage('Record your electronic signing consent first.'); return; }
    if (method === 'drawn' && (!padRef.current || padRef.current.isEmpty())) { setMessage('Draw your signature in the signature box before signing.'); return; }
    if (method === 'typed' && !typedName.trim()) { setMessage('Type your full name to create a signature preview.'); return; }
    const missingField=findMissingRequiredSigningField(data.fields,values);
    if(missingField){const field=data.fields.find(item=>item.id===missingField.id)!;setMessage(field.type==='checkbox'?`Check the required ${field.label||'checkbox'} on page ${field.page}.`:`Complete the required ${field.label||field.type} field on page ${field.page}.`);return;}
    setBusy(true); setMessage('');
    const fieldValues = buildSignerFieldValues(data.fields,values,new Date().toISOString().slice(0,10));
    try {
      const response = await fetch(`${apiBaseUrl}/v1/signing/${encodeURIComponent(token)}/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, typedName: method === 'typed' ? typedName.trim() : undefined, signaturePng: method === 'drawn' ? padRef.current?.toDataURL('image/png') : undefined, fieldValues }) });
      const result = await response.json() as { result?: { status?: string }; error?: { message?: string } };
      if (!response.ok) throw new Error(result.error?.message || 'The document could not be signed.');
      setComplete(true); setMessage(result.result?.status === 'completed' ? 'All signers have completed this document.' : 'Your signature was recorded securely.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The document could not be signed.'); }
    finally { setBusy(false); }
  }
  async function decline() {
    if (!window.confirm('Decline this document? This cannot be undone.')) return;
    setBusy(true); setMessage('');
    try {
      const response = await fetch(`${apiBaseUrl}/v1/signing/${encodeURIComponent(token)}/decline`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: '' }) });
      const result = await response.json() as { error?: { message?: string } };
      if (!response.ok) throw new Error(result.error?.message || 'This document could not be declined.');
      setComplete(true); setMessage('You declined this document. The document owner will see its status.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'This document could not be declined.'); }
    finally { setBusy(false); }
  }

  return <main className="signing-page">
    <div className="signing-heading"><span className="brand-icon"><PenLine size={18}/></span><div><div className="eyebrow">WOWSIGN SECURE SIGNING</div><small>Review the document before you decide.</small></div><div className="signing-private"><ShieldCheck size={15}/>Private invitation</div></div>
    {loading ? <div className="signing-state"><p className="muted">Opening your invitation…</p></div> : !data ? <div className="signing-state"><AlertTriangle size={26}/><h1>Invitation unavailable</h1><p>{message || 'This signing link is invalid, expired, or already used.'}</p><Link to="/" className="text-link">Return to WowSign <ArrowRight size={15}/></Link></div> : complete ? <div className="signing-state success-state"><span className="success-icon"><Check size={23}/></span><h1>Signing complete</h1><p>{message}</p><p className="muted">You may close this page. Keep the invitation private.</p></div> : <div className="signing-layout">
      <section className="signing-document"><div className="signing-doc-title"><FileCheck2 size={18}/><div><h1>{data.document.title}</h1><small>{data.document.organization} · Signing invitation for {data.signer.displayName}</small></div></div><PdfPreview url={data.documentUrl} fields={data.fields} values={values} onValue={(id,value)=>setValues(current=>({...current,[id]:value}))} signaturePreview={signaturePreview}/></section>
      <aside className="signing-panel"><div className="eyebrow">REVIEW &amp; SIGN</div><h2>Make it official.</h2><p className="signer-email">Signing as <b>{data.signer.displayName}</b><br/>{data.signer.email}</p>
        <div className="consent-box"><label><input type="checkbox" checked={agreed} disabled={consented} onChange={event=>setAgreed(event.target.checked)}/><span>{data.consentText}</span></label>{!consented ? <button className="button consent-button" disabled={busy || !agreed} onClick={()=>void submitConsent()}>{busy?'Recording…':'Agree and continue'} <ArrowRight size={15}/></button> : <div className="consent-confirmed"><Check size={15}/> Electronic signing consent recorded</div>}</div>
        <div className="signature-method"><span>Signature style</span><div><button className={method==='drawn'?'active':''} onClick={()=>setMethod('drawn')}>Draw</button><button className={method==='typed'?'active':''} onClick={()=>setMethod('typed')}>Type</button></div></div>
        {method==='drawn' ? <div className="signature-canvas-wrap"><canvas ref={canvasRef} aria-label="Draw your signature here"/><small>Use your mouse, finger, or stylus</small><button className="clear-signature" onClick={()=>{padRef.current?.clear();setDrawnData('');}}><Eraser size={13}/> Clear signature</button></div> : <label className="typed-signature">Type your full name<input value={typedName} maxLength={120} onChange={event=>setTypedName(event.target.value)} placeholder="Your full name"/><span className="typed-preview">{typedName || 'Signature preview'}</span></label>}
        <p className="legal-note">Your typed or drawn signature is an electronic signature representation. WowSign does not independently verify identity or guarantee legal validity in every country.</p>
        {message && <div className="form-message" role="status">{message}</div>}
        <button className="button sign-button" disabled={busy || !consented} onClick={()=>void sign()}>{busy?'Processing securely…':'Sign document'} <Check size={16}/></button>
        <button className="decline-button" disabled={busy} onClick={()=>void decline()}>Decline to sign</button>
        <div className="expiry-note">Invitation expires {new Date(data.expiresAt).toLocaleString()}.</div>
      </aside>
    </div>}
  </main>;
}
