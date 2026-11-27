import { useEffect, useState } from 'react';
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ArrowRight, Check, FileCheck2, LockKeyhole, Menu, PenLine, ShieldCheck, X } from 'lucide-react';
import { apiBaseUrl, supabase, supabaseConfigured } from './lib/supabase';
import { pdfUploadMetadataSchema } from '@digsign/validation';
import PdfPreview from './components/PdfPreview';
import SigningPage from './components/SigningPage';
import PrepareDocument from './components/PrepareDocument';
import DocumentActivityPage from './components/DocumentActivityPage';
import DeveloperDashboard from './components/DeveloperDashboard';
import PlatformAdminDashboard from './components/PlatformAdminDashboard';
import ApiDocumentation from './components/ApiDocumentation';
import VerificationPage from './components/VerificationPage';
import { AcceptOrganizationInvitation, OrganizationInvitations } from './components/OrganizationInvitations';
import OrganizationMembers from './components/OrganizationMembers';
import OrganizationPreferences from './components/OrganizationPreferences';
import './workspace.css';

function SiteHeader() {
  const [open, setOpen] = useState(false);
  const [hasSession, setHasSession] = useState(false);
  useEffect(() => {
    if (!supabase) return;
    void supabase.auth.getSession().then(({ data }) => setHasSession(Boolean(data.session)));
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => setHasSession(Boolean(session)));
    return () => subscription.unsubscribe();
  }, []);
  return <header className="site-header"><Link to="/" className="brand"><span className="brand-icon"><PenLine size={19} /></span>WowSign</Link><button className="menu-toggle" aria-label="Toggle navigation" onClick={() => setOpen(!open)}>{open ? <X /> : <Menu />}</button><nav className={open ? 'nav-links open' : 'nav-links'}><Link to="/#features" onClick={() => setOpen(false)}>Features</Link><Link to="/security" onClick={() => setOpen(false)}>Security</Link><Link to="/developers" onClick={() => setOpen(false)}>Developers</Link>{hasSession ? <Link className="nav-login" to="/dashboard">Workspace</Link> : <Link className="nav-login" to="/login">Log in</Link>}<Link className="button button-small" to={hasSession ? '/dashboard' : '/register'}>{hasSession ? 'Open workspace' : 'Get started'} <ArrowRight size={15} /></Link></nav></header>;
}

function PortalHeader() {
  const navigate = useNavigate();
  async function signOut() { await supabase?.auth.signOut(); navigate('/login'); }
  return <header className="portal-header"><Link to="/dashboard" className="brand"><span className="brand-icon"><PenLine size={18}/></span>WowSign <span className="portal-label">Workspace</span></Link><nav aria-label="Workspace navigation"><Link to="/dashboard">Documents</Link><Link to="/dashboard/developers">Developer settings</Link><Link to="/api-documentation">API reference</Link><button className="button button-outline" onClick={()=>void signOut()}>Log out</button></nav></header>;
}

function Home() {
  return <><section className="hero"><div className="hero-copy"><div className="eyebrow"><span className="pulse" /> THE SIGNING WORKSPACE THAT’S YOURS</div><h1>Agreements move faster when signing feels <em>simple.</em></h1><p>Prepare, send, and track documents in one calm workspace. Bring signing into your own products with the WowSign API.</p><div className="hero-actions"><Link className="button" to="/register">Start signing free <ArrowRight size={17} /></Link><Link className="text-link" to="/how-it-works">See how it works <ArrowRight size={15} /></Link></div><div className="hero-proof"><span><Check size={15} /> No card required</span><span><Check size={15} /> Your own signing workflow</span></div></div><div className="preview-wrap"><div className="float-tag"><span className="tag-check"><Check size={13} /></span><span><b>All signatures collected</b><small>Completion record ready</small></span></div><div className="doc-card"><div className="doc-top"><span className="doc-label"><FileCheck2 size={15} /> SERVICE AGREEMENT</span><span className="status-pill"><i /> Completed</span></div><div className="doc-title">Independent Services<br />Agreement</div><div className="doc-meta">Prepared for <b>Northstar Studio</b><br />Updated just now</div><div className="doc-line wide"/><div className="doc-line"/><div className="doc-line short"/><div className="signature-box"><div><small>AUTHORIZED SIGNATURE</small><div className="signature-script">Jordan Lee</div></div><div className="signed-mark"><Check size={13} /></div></div><div className="doc-line wide"/><div className="doc-line short"/><div className="activity-row"><span className="avatar">JL</span><span><b>Jordan Lee</b><small>Signed securely · just now</small></span><ShieldCheck className="shield" size={18}/></div></div><div className="preview-caption"><LockKeyhole size={13} /> Illustrative preview · Private document workspace</div></div></section><section className="trust-strip"><span>BUILT FOR AGREEMENTS THAT MATTER</span><div><b>CLIENT SERVICES</b><b>PEOPLE &amp; TALENT</b><b>INDEPENDENT TEAMS</b><b>PRODUCT DEVELOPERS</b></div></section><section className="features" id="features"><div className="section-heading"><div className="eyebrow">A CLEARER WAY TO SIGN</div><h2>Everything in order.<br/><em>Nothing in the way.</em></h2><p>From first draft to final signature, keep the important parts moving in one place.</p></div><div className="feature-grid"><article><span className="feature-icon blue"><FileCheck2/></span><h3>One home for every document</h3><p>Keep agreements organized, searchable, and easy to follow from the moment you send them.</p></article><article><span className="feature-icon violet"><PenLine/></span><h3>Signing that stays simple</h3><p>Invite people to review and sign with a clear, guided flow on desktop or mobile.</p></article><article><span className="feature-icon green"><LockKeyhole/></span><h3>Build signing into your product</h3><p>Use an independent REST API to create signing workflows from your own applications.</p></article></div></section><section className="bottom-cta"><div><div className="eyebrow">YOUR NEXT AGREEMENT, IN BETTER SHAPE</div><h2>Make room for the work<br/>that comes after “signed.”</h2></div><Link className="button button-light" to="/register">Create your free account <ArrowRight size={16}/></Link></section><footer><Link to="/" className="brand"><span className="brand-icon"><PenLine size={17}/></span>WowSign</Link><span>Electronic signatures, made straightforward.</span><div><Link to="/security">Security</Link><Link to="/developers">Developers</Link><Link to="/pricing">Pricing</Link></div><small>© 2026 WowSign</small></footer></>;
}

function Auth({ mode }: { mode: 'login' | 'register' }) {
  const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false); const navigate = useNavigate();const location=useLocation();const from=(location.state as {from?:unknown}|null)?.from;
  async function submit(event: React.FormEvent) { event.preventDefault(); setMessage(''); if (!supabase) { setMessage('Authentication is not configured yet. Add the public Supabase URL and anon key to the web environment.'); return; } setBusy(true); try { const result = mode === 'register' ? await supabase.auth.signUp({ email, password }) : await supabase.auth.signInWithPassword({ email, password }); if (result.error) throw result.error; if (mode === 'register' && !result.data.session) setMessage('Account created. Check your email to verify your address, then log in.'); else navigate(typeof from==='string'?from:'/dashboard'); } catch (e) { setMessage(e instanceof Error ? e.message : 'Authentication failed.'); } finally { setBusy(false); } }
  return <main className="auth-page"><div className="auth-card"><Link to="/" className="brand"><span className="brand-icon"><PenLine size={18}/></span>WowSign</Link><h1>{mode === 'register' ? 'Start signing simply.' : 'Welcome back.'}</h1><p>{mode === 'register' ? 'Create your workspace to keep every agreement moving.' : 'Log in to your WowSign workspace.'}</p><form onSubmit={submit}><label>Email address<input type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@company.com"/></label><label>Password<input type="password" autoComplete={mode==='register'?'new-password':'current-password'} minLength={8} required value={password} onChange={e=>setPassword(e.target.value)} placeholder="At least 8 characters"/></label>{message && <div className="form-message" role="status">{message}</div>}<button className="button auth-submit" disabled={busy}>{busy?'Please wait…':mode==='register'?'Create account':'Log in'} <ArrowRight size={16}/></button></form>{mode==='login' && <div className="auth-switch"><Link to="/forgot-password">Forgot your password?</Link></div>}<div className="auth-switch">{mode==='register'?'Already have an account?':'New to WowSign?'} <Link to={mode==='register'?'/login':'/register'} state={from?{from}:undefined}>{mode==='register'?'Log in':'Create an account'}</Link></div>{!supabaseConfigured && <div className="setup-note"><LockKeyhole size={15}/> Development setup required: configure Supabase Auth before accounts can be created.</div>}</div><div className="auth-foot"><ShieldCheck size={14}/> Private-by-default document workflows</div></main>;
}

function ForgotPassword() {
  const [email, setEmail] = useState(''); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false);
  async function submit(event: React.FormEvent) { event.preventDefault(); if (!supabase) { setMessage('Configure Supabase Auth before requesting a password reset.'); return; } setBusy(true); const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${window.location.origin}/reset-password` }); setMessage(error ? error.message : 'If an account exists for that address, password reset instructions have been sent.'); setBusy(false); }
  return <main className="auth-page"><div className="auth-card"><Link to="/" className="brand"><span className="brand-icon"><PenLine size={18}/></span>WowSign</Link><h1>Reset your password.</h1><p>We’ll send reset instructions to your account email.</p><form onSubmit={submit}><label>Email address<input type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@company.com"/></label>{message && <div className="form-message" role="status">{message}</div>}<button className="button auth-submit" disabled={busy}>{busy?'Sending…':'Send reset instructions'} <ArrowRight size={16}/></button></form><div className="auth-switch"><Link to="/login">Back to log in</Link></div></div></main>;
}

function ResetPassword() {
  const [password, setPassword] = useState(''); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false); const navigate = useNavigate();
  async function submit(event: React.FormEvent) { event.preventDefault(); if (!supabase) { setMessage('Configure Supabase Auth before changing your password.'); return; } setBusy(true); const { error } = await supabase.auth.updateUser({ password }); if (error) setMessage(error.message); else { setMessage('Password updated. You can now log in.'); window.setTimeout(() => navigate('/login'), 1200); } setBusy(false); }
  return <main className="auth-page"><div className="auth-card"><Link to="/" className="brand"><span className="brand-icon"><PenLine size={18}/></span>WowSign</Link><h1>Choose a new password.</h1><p>Use at least 8 characters for your new password.</p><form onSubmit={submit}><label>New password<input type="password" autoComplete="new-password" minLength={8} maxLength={128} required value={password} onChange={e=>setPassword(e.target.value)} placeholder="At least 8 characters"/></label>{message && <div className="form-message" role="status">{message}</div>}<button className="button auth-submit" disabled={busy}>{busy?'Saving…':'Update password'} <ArrowRight size={16}/></button></form></div></main>;
}

function InfoPage({ title, description }: { title: string; description: string }) { return <main className="info-page"><div className="eyebrow">WOWSIGN PLATFORM</div><h1>{title}</h1><p>{description}</p><Link className="button" to="/register">Get started <ArrowRight size={16}/></Link></main>; }

function Dashboard() {
  const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [orgs, setOrgs] = useState<Array<{ id: string; name: string; role: string }>>([]); const [documents, setDocuments] = useState<Array<{ id: string; organization_id: string; title: string; file_name: string; storage_path: string; signing_pdf_path:string|null; completed_pdf_path:string|null; status: string; created_at: string; file_size: number }>>([]); const [selectedOrg, setSelectedOrg] = useState(''); const [query, setQuery] = useState(''); const [statusFilter, setStatusFilter] = useState('all'); const [preview, setPreview] = useState<{ title: string; url: string } | null>(null); const [renameId, setRenameId] = useState(''); const [renameValue, setRenameValue] = useState(''); const [message, setMessage] = useState(''); const [documentActionMessage,setDocumentActionMessage]=useState(''); const [deletingId,setDeletingId]=useState(''); const [busy, setBusy] = useState(true); const [uploading, setUploading] = useState(false); const [uploadMessage, setUploadMessage] = useState(''); const [documentsBusy, setDocumentsBusy] = useState(false); const navigate = useNavigate();
  async function load() {
    if (!supabase) { setMessage('Configure Supabase to use your workspace.'); setBusy(false); return; }
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { navigate('/login'); return; }
    setEmail(user.email ?? '');
    const { data, error } = await supabase.from('organizations').select('id,name,organization_members!inner(role)').order('created_at', { ascending: true });
    if (error) setMessage(`Could not load organizations: ${error.message}`);
    else {
      const organizations = (data ?? []).map((row: { id: string; name: string; organization_members: Array<{ role: string }> }) => ({ id: row.id, name: row.name, role: row.organization_members[0]?.role ?? 'member' }));
      setOrgs(organizations);
      setSelectedOrg(current => current || organizations[0]?.id || '');
    }
    setBusy(false);
  }
  useEffect(() => { void load(); }, []);
  async function createOrganization(event: React.FormEvent) { event.preventDefault(); if (!supabase) return; setMessage(''); const { data: { user } } = await supabase.auth.getUser(); if (!user) { navigate('/login'); return; } const { error } = await supabase.from('organizations').insert({ name, created_by: user.id }); if (error) setMessage(`Could not create organization: ${error.message}`); else { setName(''); await load(); } }
  useEffect(() => {
    let active = true;
    async function loadDocuments() {
      if (!supabase || !selectedOrg) { setDocuments([]); return; }
      setDocumentsBusy(true);
      const { data, error } = await supabase.from('documents').select('id,organization_id,title,file_name,storage_path,signing_pdf_path,completed_pdf_path,status,created_at,file_size').eq('organization_id', selectedOrg).order('created_at', { ascending: false });
      if (!active) return;
      if (error) setMessage(`Could not load documents: ${error.message}`);
      else setDocuments(data ?? []);
      setDocumentsBusy(false);
    }
    void loadDocuments();
    return () => { active = false; };
  }, [selectedOrg]);
  async function refreshDocuments() {
    if (!supabase || !selectedOrg) return;
    const { data, error } = await supabase.from('documents').select('id,organization_id,title,file_name,storage_path,signing_pdf_path,completed_pdf_path,status,created_at,file_size').eq('organization_id', selectedOrg).order('created_at', { ascending: false });
    if (error) setMessage(`Could not refresh documents: ${error.message}`); else setDocuments(data ?? []);
  }
  async function uploadPdf(event: React.ChangeEvent<HTMLInputElement>) {
    event.preventDefault();
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setUploadMessage('Checking the selected PDF…');
    const uploadClient = supabase;
    if (!uploadClient) { setUploadMessage('Supabase is not configured for this site.'); return; }
    if (!selectedOrg) { setUploadMessage('Choose an organization before uploading.'); return; }
    setUploading(true);
    try {
      const header = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
      const validation = pdfUploadMetadataSchema.safeParse({ fileName: file.name, contentType: file.type, size: file.size, header });
      if (!validation.success) { setUploadMessage('Choose a valid PDF no larger than 10 MB. The extension, MIME type, size, and PDF header must all match.'); return; }
      setUploadMessage('Checking storage limits…');
      const {data:usage,error:usageError}=await uploadClient.rpc('get_org_usage',{p_org:selectedOrg});
      if(usageError) throw new Error(`Could not check organization storage usage: ${usageError.message}`);
      const usedBytes=Number((usage as {document_bytes?:number|string}|null)?.document_bytes??0);
      if(!Number.isFinite(usedBytes)||usedBytes+file.size>200*1024*1024) throw new Error('This organization has reached the 200 MB original-PDF cap. Delete unused documents or check project storage usage.');
      const { data: { user } } = await uploadClient.auth.getUser();
      if (!user) { navigate('/login'); return; }
      const documentId = crypto.randomUUID();
      const storagePath = `${selectedOrg}/${documentId}/original.pdf`;
      const title = file.name.replace(/\.pdf$/i, '').slice(0, 200) || 'Untitled document';
      setUploadMessage('Preparing a private document record…');
      const {error:reservationError}=await uploadClient.rpc('reserve_document_storage',{p_org:selectedOrg,p_document:documentId,p_file_size:file.size,p_actor:user.id});
      if(reservationError) throw new Error(reservationError.message.includes('ORGANIZATION_STORAGE_LIMIT')?'This organization has reached the 200 MB original-PDF cap. Delete unused documents or check project storage usage.':`Could not reserve organization storage: ${reservationError.message}`);
      const releaseReservation=()=>uploadClient.rpc('release_document_storage_reservation',{p_document:documentId,p_org:selectedOrg,p_actor:user.id});
      const { error: insertError } = await uploadClient.from('documents').insert({ id: documentId, organization_id: selectedOrg, title, file_name: file.name, storage_path: storagePath, content_type: 'application/pdf', file_size: file.size, created_by: user.id, status: 'preparing' });
      if (insertError) {
        await releaseReservation();
        const quotaMessage=insertError.message.includes('ORGANIZATION_DOCUMENT_LIMIT')?'This organization has reached its configured document limit. Delete unused documents or ask an administrator to adjust it.':insertError.message.includes('PROJECT_STORAGE_LIMIT')?'WowSign has reached its configured project storage cap. Delete unused files or contact the platform administrator.':`Could not prepare document upload: ${insertError.message}`;
        throw new Error(quotaMessage);
      }
      setUploadMessage('Uploading PDF to private storage…');
      let uploadResponse:Response;
      try{uploadResponse=await fetch(`${apiBaseUrl}/v1/documents/${encodeURIComponent(documentId)}/upload`,{method:'POST',headers:{authorization:`Bearer ${(await uploadClient.auth.getSession()).data.session?.access_token??''}`,'content-type':'application/pdf'},body:file});}
      catch{await releaseReservation();await uploadClient.from('documents').update({deleted_at:new Date().toISOString()}).eq('id',documentId);throw new Error('The API Worker could not be reached. Start npm run dev:api and retry the upload.');}
      const uploadResult=await uploadResponse.json().catch(()=>null) as {uploaded?:boolean;error?:{message?:string}}|null;
      if (!uploadResponse.ok || !uploadResult?.uploaded) {
        await releaseReservation();
        await uploadClient.from('documents').update({ deleted_at: new Date().toISOString() }).eq('id', documentId);
        throw new Error(`The PDF was not uploaded: ${uploadResult?.error?.message??'The secure upload service rejected it.'}`);
      }
      const {error:readyError}=await uploadClient.rpc('mark_document_upload_ready',{p_document:documentId});
      if(readyError){await releaseReservation();await uploadClient.storage.from('original-documents').remove([storagePath]);await uploadClient.from('documents').update({deleted_at:new Date().toISOString()}).eq('id',documentId);throw new Error(`The PDF was stored, but its document record could not be finalized: ${readyError.message}`);}
      setUploadMessage('PDF uploaded successfully.');
      await refreshDocuments();
    } catch (error) {
      setUploadMessage(`Upload failed: ${error instanceof Error ? error.message : 'Unexpected error. Please try again.'}`);
    } finally {
      setUploading(false);
    }
  }
  async function openPreview(document: { id:string; title: string; storage_path: string; signing_pdf_path:string|null; completed_pdf_path:string|null },version:'current'|'original'|'completed'='current') {
    if (!supabase) return;
    setMessage('');
    const {data:{session}}=await supabase.auth.getSession();
    if(!session){setMessage('Log in again to access this document.');return;}
    try{const response=await fetch(`${(import.meta.env.VITE_API_BASE_URL||'http://localhost:8787').replace(/\/$/,'')}/v1/documents/${encodeURIComponent(document.id)}/download?version=${version}`,{headers:{authorization:`Bearer ${session.access_token}`}});const result=await response.json() as {url?:string;error?:{message?:string}};if(!response.ok||!result.url)throw new Error(result.error?.message||'Unknown storage error');setPreview({title:version==='current'?document.title:`${version==='original'?'Original':'Completed'}: ${document.title}`,url:result.url});}catch(error){setMessage(`Could not create a secure preview link: ${error instanceof Error?error.message:'Unknown storage error'}`);}
  }
  async function renameDocument(id: string) {
    if (!supabase) return;
    const title = renameValue.trim();
    if (title.length < 1 || title.length > 200) { setMessage('Document titles must be 1 to 200 characters.'); return; }
    const { error } = await supabase.from('documents').update({ title }).eq('id', id);
    if (error) setMessage(`Could not rename document: ${error.message}`); else { setRenameId(''); setMessage('Document renamed.'); await refreshDocuments(); }
  }
  async function deleteDocument(document: { id: string; title: string }) {
    if (!supabase || deletingId || !window.confirm(`Move “${document.title}” to deleted documents?`)) return;
    const {data:{session}}=await supabase.auth.getSession();if(!session){navigate('/login');return;}
    setDeletingId(document.id);setDocumentActionMessage('');
    try{
      const response=await fetch(`${apiBaseUrl}/v1/documents/${encodeURIComponent(document.id)}`,{method:'DELETE',headers:{authorization:`Bearer ${session.access_token}`} });
      const result=await response.json().catch(()=>null) as {error?:{message?:string}}|null;
      if(!response.ok)throw new Error(result?.error?.message??'The document could not be deleted.');
      setDocuments(current=>current.filter(item=>item.id!==document.id));
      setDocumentActionMessage('Document moved to deleted documents. Its private files are queued for cleanup.');
    }catch(error){setDocumentActionMessage(`Could not delete document: ${error instanceof Error?error.message:'Unexpected error.'}`);}
    finally{setDeletingId('');}
  }
  const visibleDocuments = documents.filter(document => (statusFilter === 'all' || document.status === statusFilter) && `${document.title} ${document.file_name}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <main className="workspace"><div className="workspace-top"><div><div className="eyebrow">YOUR WOWSIGN WORKSPACE</div><h1>Good to see you.</h1><p>{email}</p></div></div><section className="workspace-panel"><div className="panel-title"><div><h2>Your organizations</h2><p>Each organization has a separate, access-controlled workspace.</p></div></div>{busy ? <p className="muted">Loading your organizations…</p> : orgs.length ? <div className="org-list">{orgs.map(org => <article className="org-row" key={org.id}><span className="org-avatar">{org.name.slice(0,1).toUpperCase()}</span><span><b>{org.name}</b><small>{org.role}</small></span></article>)}</div> : <div className="empty-org"><span className="feature-icon blue"><FileCheck2/></span><b>Your workspace starts with an organization</b><p>Create one for your team, studio, or business.</p></div>}<form className="create-org" onSubmit={createOrganization}><label htmlFor="org-name">Create an organization</label><div><input id="org-name" required minLength={2} maxLength={120} value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Northstar Studio"/><button className="button" disabled={!supabase}>Create organization <ArrowRight size={15}/></button></div></form>{message && <div className="form-message" role="status">{message}</div>}{!supabaseConfigured && <div className="setup-note"><LockKeyhole size={15}/> Supabase isn't configured. Workspace data will be available after setup.</div>}</section>{selectedOrg&&<OrganizationInvitations organizationId={selectedOrg} role={orgs.find(org=>org.id===selectedOrg)?.role??"member"}/>}{selectedOrg&&<OrganizationMembers organizationId={selectedOrg} role={orgs.find(org=>org.id===selectedOrg)?.role??"member"}/>} {selectedOrg&&<OrganizationPreferences organizationId={selectedOrg}/>}<section className="workspace-panel documents-panel"><div className="documents-heading"><div><div className="eyebrow">DOCUMENT LIBRARY</div><h2>Your documents</h2><p>Upload PDFs to private storage for an organization.</p></div><label className={`button upload-button ${uploading || !selectedOrg ? 'disabled' : ''}`}>{uploading ? 'Uploading…' : 'Upload PDF'}<input type="file" accept="application/pdf,.pdf" disabled={uploading || !selectedOrg || !supabase} onChange={uploadPdf}/></label></div>{(uploadMessage || uploading) && <div className="form-message upload-status" role="status" aria-live="polite">{uploading && <span className="upload-spinner" aria-hidden="true"/>}{uploadMessage}</div>}<div className="document-toolbar"><label>Organization<select value={selectedOrg} onChange={e=>setSelectedOrg(e.target.value)} disabled={!orgs.length}>{orgs.map(org=><option value={org.id} key={org.id}>{org.name}</option>)}</select></label><label className="search-label">Search<input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Document name"/></label><label>Status<select value={statusFilter} onChange={e=>setStatusFilter(e.target.value)}><option value="all">All statuses</option><option value="preparing">Preparing</option><option value="draft">Draft</option><option value="sent">Sent</option><option value="viewed">Viewed</option><option value="partially_signed">Partially signed</option><option value="completed">Completed</option><option value="declined">Declined</option><option value="expired">Expired</option><option value="voided">Voided</option></select></label></div>{documentActionMessage&&<div className="form-message" role="status">{documentActionMessage}</div>}{documentsBusy ? <p className="muted">Loading documents…</p> : visibleDocuments.length ? <div className="document-list">{visibleDocuments.map(document=><article className="document-row" key={document.id}><span className="pdf-icon"><FileCheck2 size={18}/></span><div className="document-main">{renameId===document.id ? <div className="rename-box"><input value={renameValue} maxLength={200} onChange={e=>setRenameValue(e.target.value)} aria-label="New document title"/><button onClick={()=>void renameDocument(document.id)}>Save</button><button onClick={()=>setRenameId('')}>Cancel</button></div> : <b>{document.title}</b>}<small>{document.file_name} · {(document.file_size/1024/1024).toFixed(2)} MB · {new Date(document.created_at).toLocaleDateString()}</small></div><span className={`document-status status-${document.status}`}>{document.status.replaceAll('_',' ')}</span><div className="document-actions"><Link to={`/dashboard/documents/${document.id}/prepare`}>Prepare</Link><Link to={`/dashboard/documents/${document.id}/activity`}>Activity</Link><button onClick={()=>void openPreview(document)}>Latest PDF</button><button onClick={()=>void openPreview(document,'original')}>Original PDF</button>{document.completed_pdf_path&&<button onClick={()=>void openPreview(document,'completed')}>Completed PDF</button>}<button onClick={()=>{setRenameId(document.id);setRenameValue(document.title);}}>Rename</button><button className="danger-action" disabled={deletingId===document.id||Boolean(deletingId)} onClick={()=>void deleteDocument(document)}>{deletingId===document.id?'Deleting…':'Delete'}</button></div></article>)}</div> : <div className="empty-documents"><FileCheck2 size={23}/><b>{documents.length ? 'No documents match your filters.' : 'No documents yet.'}</b><span>{documents.length ? 'Try another search or status.' : 'Upload a PDF to start your library.'}</span></div>}</section>{preview && <div className="modal-backdrop" role="presentation" onClick={()=>setPreview(null)}><section className="preview-modal" role="dialog" aria-modal="true" aria-label={`Preview ${preview.title}`} onClick={event=>event.stopPropagation()}><div className="preview-modal-head"><div><b>{preview.title}</b><small>Temporary secure link · expires in about one minute</small></div><button className="modal-close" aria-label="Close preview" onClick={()=>setPreview(null)}>×</button></div><PdfPreview url={preview.url}/><a className="button modal-download" href={preview.url} target="_blank" rel="noreferrer">Open or download PDF <ArrowRight size={15}/></a></section></div>}</main>;
}

export default function App() {
  const { pathname } = useLocation();
  const isPortal = pathname.startsWith('/dashboard') || pathname === '/api-documentation';
  const isPublicSite = ['/', '/security', '/developers', '/how-it-works', '/features', '/pricing'].includes(pathname);
  return <>{isPortal ? <PortalHeader/> : isPublicSite ? <SiteHeader/> : null}<Routes><Route path="/" element={<Home/>}/><Route path="/accept-invitation" element={<AcceptOrganizationInvitation/>}/><Route path="/login" element={<Auth mode="login"/>}/><Route path="/register" element={<Auth mode="register"/>}/><Route path="/forgot-password" element={<ForgotPassword/>}/><Route path="/reset-password" element={<ResetPassword/>}/><Route path="/sign/:token" element={<SigningPage/>}/><Route path="/dashboard/documents/:id/prepare" element={<PrepareDocument/>}/><Route path="/dashboard/documents/:id/activity" element={<DocumentActivityPage/>}/><Route path="/dashboard/developers" element={<DeveloperDashboard/>}/><Route path="/dashboard/admin" element={<PlatformAdminDashboard/>}/><Route path="/api-documentation" element={<ApiDocumentation/>}/><Route path="/verify" element={<VerificationPage/>}/><Route path="/security" element={<InfoPage title="Security, designed into the workflow." description="Documents are intended for private storage with organization-scoped access controls. This foundation is not a claim of legal compliance or identity verification."/>}/><Route path="/developers" element={<InfoPage title="Signing belongs in your product." description="Create scoped API keys, manage signing documents, and access the OpenAPI reference from the developer dashboard. Free tier usage limits apply."/>}/><Route path="/how-it-works" element={<InfoPage title="A clearer path from upload to signed." description="Upload a PDF, place normalized fields, and create signer links. Each signer reviews the document, records consent, and signs. The owner can follow status and download the completed PDF and certificate."/>}/><Route path="/features" element={<InfoPage title="The essentials for agreement workflows." description="Manage private PDFs, prepare signature fields, collect sequential or parallel signatures, verify completed PDF hashes, and integrate with the REST API and webhooks."/>}/><Route path="/pricing" element={<InfoPage title="Free development and testing." description="The initial product is designed for free-tier infrastructure. Storage and usage are limited by provider quotas; no paid plan is required by this scaffold."/>}/><Route path="/dashboard/*" element={<Dashboard/>}/><Route path="*" element={<InfoPage title="Page not found." description="This WowSign page does not exist yet."/>}/></Routes></>;
}
