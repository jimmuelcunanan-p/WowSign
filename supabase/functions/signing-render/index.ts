import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { z } from 'zod';
import { constantTimeStringEqual } from '../_shared/constant-time';
import { findMissingRequiredSigningField } from '../_shared/signing-fields';

const MAX_PDF_BYTES = 10 * 1024 * 1024;
const inputSchema = z.object({
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  method: z.enum(['drawn', 'typed']),
  typedName: z.string().trim().min(1).max(120).optional(),
  signaturePng: z.string().max(600_000).optional(),
  fieldValues: z.array(z.object({ field_id: z.uuid(), value: z.string().max(4000) })).max(100),
}).refine(value => (value.method === 'typed') === Boolean(value.typedName));

const claimSchema = z.object({
  document_id: z.uuid(), organization_id: z.uuid(), signer_id: z.uuid(), signer_email: z.string().email(),
  signer_name: z.string(), document_title: z.string(), document_status: z.string(),
  source_bucket: z.enum(['original-documents', 'signed-documents']), source_path: z.string(),
  signing_mode: z.enum(['sequential', 'parallel']), expires_at: z.iso.datetime({ offset: true }),
});
const fieldSchema = z.object({ id: z.uuid(), signer_id: z.uuid(), field_type: z.enum(['signature', 'initials', 'date', 'text', 'checkbox']), page_number: z.number().int(), x: z.union([z.string(), z.number()]), y: z.union([z.string(), z.number()]), width: z.union([z.string(), z.number()]), height: z.union([z.string(), z.number()]), label: z.string(), required: z.boolean(), completed_value: z.string().nullable() });
const signerSchema = z.object({ id: z.uuid(), email: z.string().email(), display_name: z.string(), signing_order: z.number().int(), status: z.string(), signed_at: z.iso.datetime({ offset: true }).nullable() });
const consentSchema = z.object({ signer_id: z.uuid(), consent_text_version: z.string(), consent_text: z.string(), consented_at: z.iso.datetime({ offset: true }), user_agent: z.string() });

type Env = { SUPABASE_URL: string; SUPABASE_ANON_KEY: string; SUPABASE_SERVICE_ROLE_KEY: string; DIGSIGN_INTERNAL_SIGNING_SECRET?: string };
type FieldValue = { field_id: string; value: string };

function hex(bytes: Uint8Array) { return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(''); }
async function sha256(bytes: Uint8Array) {
  const copy=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength) as ArrayBuffer;
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)));
}
function randomHex() { const bytes = new Uint8Array(32); crypto.getRandomValues(bytes); return hex(bytes); }
function encodedPath(path: string) { return path.split('/').map(part => encodeURIComponent(part)).join('/'); }
function jsonError(code: string, message: string, status: number) { return Response.json({ error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } }); }
async function readJsonBounded(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.body) throw new Error('EMPTY_REQUEST');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new Error('REQUEST_TOO_LARGE'); }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(body));
}

async function rest(env: Env, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('apikey', env.SUPABASE_SERVICE_ROLE_KEY);
  headers.set('authorization', `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}${path}`, { ...init, headers });
}
function select(table: string, params: Record<string, string>) { return `/rest/v1/${table}?${new URLSearchParams(params)}`; }
async function parseJson(response: Response): Promise<unknown> { try { return await response.json(); } catch { return null; } }

async function downloadPdf(env: Env, bucket: string, path: string) {
  const response = await rest(env, `/storage/v1/object/${bucket}/${encodedPath(path)}`);
  if (!response.ok) throw new Error('SOURCE_PDF_UNAVAILABLE');
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > MAX_PDF_BYTES) throw new Error('PDF_TOO_LARGE');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_PDF_BYTES || new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new Error('INVALID_SOURCE_PDF');
  return bytes;
}

async function upload(env: Env, bucket: string, path: string, bytes: Uint8Array, contentType: string) {
  if (bytes.byteLength > MAX_PDF_BYTES) throw new Error('OUTPUT_TOO_LARGE');
  const organizationId=path.split('/')[0];
  const reservationId=crypto.randomUUID();
  const reservation=await rest(env,'/rest/v1/rpc/reserve_project_storage',{method:'POST',body:JSON.stringify({p_reservation:reservationId,p_org:organizationId,p_bucket:bucket,p_object_path:path,p_bytes:bytes.byteLength})});
  if(!reservation.ok){const detail=await reservation.text();throw new Error(detail.includes('PROJECT_STORAGE_LIMIT')?'PROJECT_STORAGE_LIMIT':'STORAGE_RESERVATION_FAILED');}
  let stored=false;
  try{
    const response=await rest(env,`/storage/v1/object/${bucket}/${encodedPath(path)}`,{
      method:'POST',headers:{'content-type':contentType,'x-upsert':'false'},body:bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength) as ArrayBuffer,
    });
    if(!response.ok)throw new Error('STORAGE_UPLOAD_FAILED');
    stored=true;
  }finally{
    const released=await rest(env,'/rest/v1/rpc/release_project_storage',{method:'POST',body:JSON.stringify({p_reservation:reservationId})});
    if(!released.ok){if(stored)await rest(env,`/storage/v1/object/${bucket}/${encodedPath(path)}`,{method:'DELETE'});throw new Error('STORAGE_RESERVATION_RELEASE_FAILED');}
  }
}

function decodeSignature(value: string) {
  const body = value.replace(/^data:image\/png;base64,/, '');
  if (body.length > 600_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error('INVALID_SIGNATURE_IMAGE');
  const binary = atob(body);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  const pngMagic = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !pngMagic.every((byte, index) => bytes[index] === byte)) throw new Error('INVALID_SIGNATURE_IMAGE');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || height < 1 || width > 2000 || height > 1000) throw new Error('INVALID_SIGNATURE_IMAGE');
  return bytes;
}

async function createCertificate(data: Record<string, unknown>) {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = 48;
  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;
  const nextPage = () => { page = pdf.addPage([pageWidth, pageHeight]); y = pageHeight - margin; };
  const line = (text: string, isBold = false, size = 10) => {
    const font = isBold ? bold : regular;
    const words = text.split(' ');
    let current = '';
    const lines: string[] = [];
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) > pageWidth - margin * 2) { if (current) lines.push(current); current = word; }
      else current = candidate;
    }
    if (current) lines.push(current);
    for (const item of lines) {
      if (y < margin + 18) nextPage();
      page.drawText(item, { x: margin, y, size, font, color: rgb(0.12, 0.17, 0.27) });
      y -= size + 6;
    }
  };
  line('WOWSIGN COMPLETION CERTIFICATE', true, 18);
  y -= 10;
  line('Electronic signature record. This record describes application events and does not independently verify signer identity or establish universal legal validity.', false, 9);
  y -= 14;
  line(`Document: ${String(data.documentTitle ?? '')}`, true);
  line(`Document ID: ${String(data.documentId ?? '')}`);
  line(`Organization: ${String(data.organization ?? '')}`);
  line(`Completed: ${String(data.completedAt ?? '')}`);
  line(`Final document SHA-256: ${String(data.documentSha256 ?? '')}`);
  y -= 10;
  line(`Signing sequence: ${String(data.signingMode ?? '')}`, true);
  const signers = Array.isArray(data.signers) ? data.signers as Array<Record<string, unknown>> : [];
  for (const signer of signers) {
    line(`Signer ${String(signer.order ?? '')}: ${String(signer.name ?? '')} <${String(signer.email ?? '')}>` , true);
    line(`Status: ${String(signer.status ?? '')}; signed at: ${String(signer.signedAt ?? '')}`);
    line(`Electronic consent: ${String(signer.consentVersion ?? '')} at ${String(signer.consentAt ?? '')}`);
    line(`Consent text: ${String(signer.consentText ?? '')}`, false, 8);
    y -= 5;
  }
  y -= 5;
  line('Recorded audit events', true, 12);
  const events = Array.isArray(data.auditEvents) ? data.auditEvents as Array<Record<string, unknown>> : [];
  for (const event of events) line(`${String(event.created_at ?? '')} · ${String(event.event_type ?? '')} · ${String(event.actor_email ?? event.actor_type ?? '')}`);
  return new Uint8Array(await pdf.save({ useObjectStreams: true, addDefaultPage: false }));
}

export default {
  async fetch(request: Request, runtimeEnv?: Env): Promise<Response> {
    const env: Env = runtimeEnv ?? {
      SUPABASE_URL: Deno.env.get('SUPABASE_URL') ?? '',
      SUPABASE_ANON_KEY: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      DIGSIGN_INTERNAL_SIGNING_SECRET: Deno.env.get('DIGSIGN_INTERNAL_SIGNING_SECRET') ?? '',
    };
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY || !env.DIGSIGN_INTERNAL_SIGNING_SECRET) {
      return jsonError('SERVICE_UNAVAILABLE', 'Supabase function secrets are not configured.', 503);
    }
    if (request.method !== 'POST') return jsonError('METHOD_NOT_ALLOWED', 'Use POST.', 405);
    const receivedSecret = request.headers.get('x-digsign-signing-secret') ?? '';
    if (!(await constantTimeStringEqual(receivedSecret, env.DIGSIGN_INTERNAL_SIGNING_SECRET))) return jsonError('UNAUTHORIZED', 'Internal signing request is unauthorized.', 401);
    const contentLength = Number(request.headers.get('content-length') ?? '0');
    if (contentLength > 900_000) return jsonError('REQUEST_TOO_LARGE', 'Signature submission exceeds the free processing limit.', 413);
    let raw: unknown;
    try { raw = await readJsonBounded(request, 900_000); }
    catch (error) { return jsonError(error instanceof Error && error.message === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE' : 'INVALID_JSON', 'Signature request is missing or too large.', error instanceof Error && error.message === 'REQUEST_TOO_LARGE' ? 413 : 400); }
    const input = inputSchema.safeParse(raw);
    if (!input.success || (input.data.method === 'drawn' && !input.data.signaturePng)) return jsonError('INVALID_SIGNATURE', 'Signature data is incomplete or invalid.', 422);

    const lockHash = randomHex();
    const claimResponse = await rest(env, '/rest/v1/rpc/claim_signing_attempt', { method: 'POST', body: JSON.stringify({ p_token_hash: input.data.tokenHash, p_lock_hash: lockHash }) });
    const claim = claimSchema.safeParse(await parseJson(claimResponse));
    if (!claimResponse.ok || !claim.success) return jsonError('SIGNING_UNAVAILABLE', 'Invitation cannot be used yet or another signature is being processed.', 409);
    const claimed = claim.data;
    let uploadedPaths: Array<{ bucket: string; path: string }> = [];
    try {
      const [documentResponse, fieldsResponse, signersResponse, consentResponse] = await Promise.all([
        rest(env, select('documents', { select: 'id,organization_id,title', id: `eq.${claimed.document_id}`, limit: '1' })),
        rest(env, select('document_fields', { select: 'id,signer_id,field_type,page_number,x,y,width,height,label,required,completed_value', document_id: `eq.${claimed.document_id}`, signer_id: `eq.${claimed.signer_id}`, order: 'page_number.asc,id.asc' })),
        rest(env, select('document_signers', { select: 'id,email,display_name,signing_order,status,signed_at', document_id: `eq.${claimed.document_id}`, order: 'signing_order.asc' })),
        rest(env, select('signing_consents', { select: 'signer_id,consent_text_version,consent_text,consented_at,user_agent', signer_id: `eq.${claimed.signer_id}`, limit: '1' })),
      ]);
      const documents = z.array(z.object({ id: z.uuid(), organization_id: z.uuid(), title: z.string() })).safeParse(await parseJson(documentResponse));
      const fields = z.array(fieldSchema).safeParse(await parseJson(fieldsResponse));
      const signers = z.array(signerSchema).safeParse(await parseJson(signersResponse));
      const consents = z.array(consentSchema).safeParse(await parseJson(consentResponse));
      if (!documents.success || !documents.data[0] || !fields.success || !signers.success || !consents.success || !consents.data[0]) throw new Error('SIGNING_RECORD_UNAVAILABLE');
      const document = documents.data[0];
      const signer = signers.data.find(value => value.id === claimed.signer_id);
      if (!signer) throw new Error('SIGNER_UNAVAILABLE');
      const submittedValues = new Map<string, string>();
      for (const value of input.data.fieldValues) {
        if (submittedValues.has(value.field_id)) throw new Error('DUPLICATE_FIELD_VALUE');
        submittedValues.set(value.field_id, value.value);
      }
      const ownFields = fields.data.filter(field => field.signer_id === claimed.signer_id);
      const signatureFields = ownFields.filter(field => field.field_type === 'signature');
      if (signatureFields.length === 0) throw new Error('SIGNATURE_FIELD_REQUIRED');
      const fieldValues: FieldValue[] = ownFields.map(field => {
        if (field.field_type === 'signature') return { field_id: field.id, value: input.data.typedName ?? 'drawn signature' };
        if (field.field_type === 'initials') {
          const initials=(submittedValues.get(field.id)??'').trim();
          if(initials.length>12)throw new Error('INVALID_INITIALS');
          return {field_id:field.id,value:initials};
        }
        if (field.field_type === 'date' && !submittedValues.has(field.id)) return { field_id: field.id, value: new Date().toISOString().slice(0, 10) };
        return { field_id: field.id, value: submittedValues.get(field.id) ?? (field.field_type === 'date' ? new Date().toISOString().slice(0,10) : field.field_type === 'checkbox' ? 'false' : '') };
      });
      const valueById = new Map(fieldValues.map(value => [value.field_id, value.value]));
      const requiredMissing = findMissingRequiredSigningField(ownFields.map(field=>({id:field.id,type:field.field_type,required:field.required,label:field.label})),Object.fromEntries(valueById));
      if (requiredMissing) throw new Error('REQUIRED_FIELDS_MISSING');
      for (const field of ownFields) {
        const value = valueById.get(field.id) ?? '';
        if (field.field_type === 'checkbox' && value !== 'true' && value !== 'false') throw new Error('INVALID_CHECKBOX_VALUE');
        if (field.field_type !== 'checkbox' && field.required && !value.trim()) throw new Error('REQUIRED_FIELDS_MISSING');
      }

      const source = await downloadPdf(env, claimed.source_bucket, claimed.source_path);
      const pdf = await PDFDocument.load(source, { updateMetadata: false });
      const regular = await pdf.embedFont(StandardFonts.Helvetica);
      const italic = await pdf.embedFont(StandardFonts.TimesRomanItalic);
      const signatureImage = input.data.signaturePng ? await pdf.embedPng(decodeSignature(input.data.signaturePng)) : null;
      for (const field of ownFields) {
        const page = pdf.getPage(field.page_number - 1);
        if (!page) throw new Error('SIGNATURE_FIELD_PAGE_INVALID');
        const { width: pageWidth, height: pageHeight } = page.getSize();
        const x = Number(field.x) * pageWidth;
        const boxWidth = Number(field.width) * pageWidth;
        const boxHeight = Number(field.height) * pageHeight;
        const y = pageHeight - (Number(field.y) + Number(field.height)) * pageHeight;
        const value = valueById.get(field.id) ?? '';
        if (field.field_type === 'signature') {
          if (signatureImage) page.drawImage(signatureImage, { x: x + 2, y: y + 2, width: boxWidth - 4, height: boxHeight - 4 });
          else page.drawText(input.data.typedName!, {
            x: x + 3, y: y + Math.max(2, boxHeight * 0.2), size: Math.max(10, Math.min(28, boxHeight * 0.64)), font: italic, maxWidth: Math.max(5, boxWidth - 6),
          });
        } else if (field.field_type === 'initials' && value) {
          page.drawText(value.trim().slice(0, 12), { x: x + 3, y: y + Math.max(2, boxHeight * 0.2), size: Math.max(9, Math.min(18, boxHeight * 0.64)), font: italic, maxWidth: Math.max(5, boxWidth - 6) });
        } else if (field.field_type === 'checkbox' && value === 'true') {
          page.drawLine({ start: { x: x + boxWidth * 0.18, y: y + boxHeight * 0.5 }, end: { x: x + boxWidth * 0.43, y: y + boxHeight * 0.24 }, thickness: 1.5, color: rgb(0.12, 0.2, 0.38) });
          page.drawLine({ start: { x: x + boxWidth * 0.43, y: y + boxHeight * 0.24 }, end: { x: x + boxWidth * 0.83, y: y + boxHeight * 0.79 }, thickness: 1.5, color: rgb(0.12, 0.2, 0.38) });
        } else if (value) {
          const fontSize = Math.max(7, Math.min(16, boxHeight * 0.65));
          page.drawText(value.slice(0, 300), { x: x + 2, y: y + Math.max(2, boxHeight * 0.2), size: fontSize, font: regular, maxWidth: Math.max(5, boxWidth - 4) });
        }
      }
      pdf.setTitle(document.title);
      pdf.setSubject(`WowSign electronic signature record ${document.id}`);
      pdf.setKeywords(['WowSign', 'electronic signature', document.id]);
      const signedBytes = new Uint8Array(await pdf.save({ useObjectStreams: true, addDefaultPage: false }));
      if (signedBytes.byteLength > MAX_PDF_BYTES) throw new Error('OUTPUT_TOO_LARGE');
      const pdfHash = await sha256(signedBytes);
      const now = new Date().toISOString();
      const signaturePath = `${claimed.organization_id}/${claimed.document_id}/signatures/${claimed.signer_id}.png`;
      let assetPath: string | null = null;
      if (signatureImage) {
        const imageBytes = decodeSignature(input.data.signaturePng!);
        await upload(env, 'signature-assets', signaturePath, imageBytes, 'image/png');
        uploadedPaths.push({ bucket: 'signature-assets', path: signaturePath });
        assetPath = signaturePath;
      }
      const signedPath = `${claimed.organization_id}/${claimed.document_id}/signatures/${claimed.signer_id}.pdf`;
      await upload(env, 'signed-documents', signedPath, signedBytes, 'application/pdf');
      uploadedPaths.push({ bucket: 'signed-documents', path: signedPath });

      const willComplete = signers.data.every(value => value.id === signer.id || value.status === 'signed');
      let certificateBytes: Uint8Array | null = null;
      let certificateData: Record<string, unknown> | null = null;
      let certificatePath: string | null = null;
      let certificateHash: string | null = null;
      if (willComplete) {
        const [organizationResponse, auditResponse, allConsentsResponse] = await Promise.all([
          rest(env, select('organizations', { select: 'name', id: `eq.${claimed.organization_id}`, limit: '1' })),
          rest(env, select('audit_logs', { select: 'actor_type,actor_email,event_type,created_at', document_id: `eq.${claimed.document_id}`, order: 'created_at.asc', limit: '100' })),
          rest(env, select('signing_consents', { select: 'signer_id,consent_text_version,consent_text,consented_at', signer_id: `in.(${signers.data.map(value => value.id).join(',')})` })),
        ]);
        const organizations = z.array(z.object({ name: z.string() })).safeParse(await parseJson(organizationResponse));
        const auditEvents = z.array(z.object({ actor_type: z.string(), actor_email: z.string().nullable(), event_type: z.string(), created_at: z.iso.datetime({ offset: true }) })).safeParse(await parseJson(auditResponse));
        const consentRows = z.array(z.object({ signer_id: z.uuid(), consent_text_version: z.string(), consent_text: z.string(), consented_at: z.iso.datetime({ offset: true }) })).safeParse(await parseJson(allConsentsResponse));
        if (!organizations.success || !auditEvents.success || !consentRows.success || !organizationResponse.ok || !auditResponse.ok || !allConsentsResponse.ok) throw new Error('COMPLETION_RECORD_UNAVAILABLE');
        const consentsBySigner = new Map(consentRows.data.map(item => [item.signer_id, item]));
        const completedSigners = signers.data.map(item => {
          const consent = consentsBySigner.get(item.id);
          return { order: item.signing_order, name: item.display_name, email: item.email, status: 'signed', signedAt: item.id === signer.id ? now : item.signed_at, consentVersion: consent?.consent_text_version ?? '', consentAt: consent?.consented_at ?? '', consentText: consent?.consent_text ?? '' };
        });
        const completionEvents=[
          ...auditEvents.data,
          {actor_type:'signer',actor_email:signer.email,event_type:'document.signed',created_at:now},
          {actor_type:'system',actor_email:null,event_type:'document.completed',created_at:now},
        ];
        certificateData = {
          documentId: document.id, organization: organizations.data[0]?.name ?? '', documentTitle: document.title,
          signers: completedSigners, completedAt: now, signingMode: claimed.signing_mode,
          documentSha256: pdfHash, auditEvents: completionEvents,
        };
        certificateBytes = await createCertificate(certificateData);
        certificateHash = await sha256(certificateBytes);
        certificatePath = `${claimed.organization_id}/${claimed.document_id}/certificate.pdf`;
        await upload(env, 'completion-certificates', certificatePath, certificateBytes, 'application/pdf');
        uploadedPaths.push({ bucket: 'completion-certificates', path: certificatePath });
      }

      const signatureResponse = await rest(env, '/rest/v1/rpc/record_signer_signature', {
        method: 'POST', body: JSON.stringify({
          p_token_hash: input.data.tokenHash, p_lock_hash: lockHash,
          p_method: input.data.method, p_typed_name: input.data.typedName ?? null,
          p_asset_path: assetPath, p_pdf_path: signedPath, p_sha256: pdfHash,
          p_field_values: fieldValues,
          p_certificate_path: certificatePath, p_certificate_sha256: certificateHash,
          p_certificate_data: certificateData,
        }),
      });
      const result: unknown = await parseJson(signatureResponse);
      if (!signatureResponse.ok) throw new Error('SIGNING_RECORD_FAILED');
      uploadedPaths = [];
      if (claimed.source_bucket === 'signed-documents' && claimed.source_path !== signedPath) {
        await rest(env, `/storage/v1/object/${claimed.source_bucket}/${encodedPath(claimed.source_path)}`, { method: 'DELETE' }).catch(() => undefined);
      }
      return Response.json({ result, documentSha256: pdfHash, certificateGenerated: Boolean(certificatePath) }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      for (const item of uploadedPaths) {
        await rest(env, `/storage/v1/object/${item.bucket}/${encodedPath(item.path)}`, { method: 'DELETE' }).catch(() => undefined);
      }
      await rest(env, '/rest/v1/rpc/release_signing_attempt', { method: 'POST', body: JSON.stringify({ p_document_id: claimed.document_id, p_lock_hash: lockHash }) }).catch(() => undefined);
      const message = error instanceof Error ? error.message : 'SIGNING_FAILED';
      const status = message === 'DOCUMENT_PROCESSING' ? 409 : message.includes('TOO_LARGE') ? 413 : 422;
      return jsonError(message, 'The signature was not recorded. Review the required fields and try again.', status);
    }
  },
};
