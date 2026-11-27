import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { signatureSubmissionSchema } from '@digsign/validation';
import type { AppEnv } from '../index';
import { jsonBody, queryPath, requireUser, resolveSignedStorageUrl, secureToken, sha256Hex, signedDownloadPath, supabaseService } from '../supabase';
import { authenticateDeveloperKey } from './developers';

export const signingRoutes = new Hono<AppEnv>();
signingRoutes.use('/signing/:token/sign', bodyLimit({ maxSize: 900_000, onError: c => apiError(c, 'REQUEST_TOO_LARGE', 'Signature request exceeds the free processing limit.', 413) }));

const uuidSchema = z.uuid();
const documentSchema = z.object({
  id: z.uuid(), organization_id: z.uuid(), title: z.string(), storage_path: z.string(),
  status: z.string(), api_environment: z.enum(['test','live']), upload_ready: z.boolean(), signing_mode: z.enum(['sequential', 'parallel']), expires_at: z.iso.datetime({ offset: true }).nullable(),
  signing_pdf_path: z.string().nullable(), completed_pdf_path: z.string().nullable(),
});
const signerRowsSchema = z.array(z.object({ id: z.uuid(), email: z.string().email(), display_name: z.string(), signing_order: z.number().int(), status: z.string() }));
const fieldRowsSchema = z.array(z.object({ id: z.uuid(), signer_id: z.uuid(), field_type: z.enum(['signature', 'initials', 'date', 'text', 'checkbox']), page_number: z.number().int(), x: z.union([z.number(), z.string()]), y: z.union([z.number(), z.string()]), width: z.union([z.number(), z.string()]), height: z.union([z.number(), z.string()]), label: z.string(), required: z.boolean() }));
const invitationSchema = z.object({ id: z.uuid(), signer_id: z.uuid(), expires_at: z.iso.datetime({ offset: true }), used_at: z.iso.datetime({ offset: true }).nullable(), revoked_at: z.iso.datetime({ offset: true }).nullable() });
const signerSchema = z.object({ id: z.uuid(), document_id: z.uuid(), email: z.string().email(), display_name: z.string(), signing_order: z.number().int(), status: z.string() });
const orgSchema = z.array(z.object({ role: z.enum(['owner', 'administrator', 'developer', 'member', 'viewer']) }));
const consentBodySchema = z.object({ consent: z.literal(true) });

const consentTextVersion = 'esign-v1-2026-11';
const consentText = 'I agree to use an electronic signature for this document. I understand that my signature will be recorded with the document and its signing record.';

function apiError(c: Context<AppEnv>, code: string, message: string, status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503) {
  const limited=c.get('apiRateLimit');if(status===401&&limited){c.header('Retry-After',String(limited.retryAfter));return c.json({error:{code:'RATE_LIMITED',message:'API key request limit reached. Retry after the indicated interval.'},requestId:c.get('requestId')},429);}
  if(status===401&&c.get('apiAuthUnavailable'))return c.json({error:{code:'AUTH_SERVICE_UNAVAILABLE',message:'API key validation or rate-limit service is unavailable. Try again shortly.'},requestId:c.get('requestId')},503);
  return c.json({ error: { code, message }, requestId: c.get('requestId') }, status);
}

async function authenticatedEditor(c: Context<AppEnv>, organizationId: string) {
  const apiKey = await authenticateDeveloperKey(c, 'documents:write');
  if (apiKey) {
    if (apiKey.organization_id !== organizationId) return { user: null, response: apiError(c, 'FORBIDDEN', 'API key cannot access this organization.', 403) };
    return { user: { id: apiKey.user_id, email: undefined }, response: null, apiKey };
  }
  if(c.get('apiRateLimit'))return {user:null,response:apiError(c,'RATE_LIMITED','API key request limit reached. Retry after the indicated interval.',401),apiKey:null};
  if(c.get('apiAuthUnavailable'))return {user:null,response:apiError(c,'AUTH_SERVICE_UNAVAILABLE','API key validation or rate-limit service is unavailable. Try again shortly.',503),apiKey:null};
  const user = await requireUser(c.env, c.req.header('authorization'));
  if (!user) return { user: null, response: apiError(c, 'UNAUTHORIZED', 'Valid Supabase authentication is required.', 401), apiKey:null };
  const response = await supabaseService(c.env, queryPath('organization_members', { select: 'role', organization_id: `eq.${organizationId}`, user_id: `eq.${user.id}` }));
  const parsed = orgSchema.safeParse(await jsonBody(response));
  if (!response.ok || !parsed.success || !['owner', 'administrator', 'developer', 'member'].includes(parsed.data[0]?.role ?? '')) {
    return { user: null, response: apiError(c, 'FORBIDDEN', 'You do not have permission to manage this organization document.', 403), apiKey:null };
  }
  return { user, response: null, apiKey:null };
}

signingRoutes.post('/documents/:id/send', async c => {
  if (!c.env.SUPABASE_URL || !c.env.SUPABASE_ANON_KEY || !c.env.SUPABASE_SERVICE_ROLE_KEY) return apiError(c, 'SERVICE_UNAVAILABLE', 'Supabase backend secrets are not configured.', 503);
  const documentId = uuidSchema.safeParse(c.req.param('id'));
  if (!documentId.success) return apiError(c, 'INVALID_DOCUMENT_ID', 'Document ID must be a UUID.', 400);
  const documentResponse = await supabaseService(c.env, queryPath('documents', { select: 'id,organization_id,title,storage_path,status,api_environment,upload_ready,signing_mode,expires_at,signing_pdf_path,completed_pdf_path', id: `eq.${documentId.data}`, deleted_at: 'is.null', limit: '1' }));
  const documents = z.array(documentSchema).safeParse(await jsonBody(documentResponse));
  if (!documentResponse.ok || !documents.success || !documents.data[0]) return apiError(c, 'DOCUMENT_NOT_FOUND', 'Document was not found.', 404);
  const document = documents.data[0];
  if (!['draft', 'preparing'].includes(document.status)||!document.upload_ready) return apiError(c, 'INVALID_DOCUMENT_STATE', 'Only an uploaded and prepared draft can be sent for signing.', 409);
  const auth = await authenticatedEditor(c, document.organization_id);
  if (!auth.user) return auth.response;
  const apiKey = auth.apiKey;
  if (apiKey && apiKey.environment !== document.api_environment) return apiError(c,'ENVIRONMENT_MISMATCH','Test keys can send only test documents; live keys can send only live documents.',403);
  const signerResponse = await supabaseService(c.env, queryPath('document_signers', { select: 'id,email,display_name,signing_order,status', document_id: `eq.${document.id}`, order: 'signing_order.asc,id.asc' }));
  const signers = signerRowsSchema.safeParse(await jsonBody(signerResponse));
  if (!signerResponse.ok || !signers.success || signers.data.length < 1 || signers.data.length > 10) return apiError(c, 'SIGNERS_REQUIRED', 'Add between 1 and 10 signers before sending.', 422);
  const fieldResponse = await supabaseService(c.env, queryPath('document_fields', { select: 'id,signer_id,field_type', document_id: `eq.${document.id}` }));
  const fieldsValue: unknown = await jsonBody(fieldResponse);
  const fields = z.array(z.object({ id: z.uuid(), signer_id: z.uuid(), field_type: z.enum(['signature','initials','date','text','checkbox']) })).safeParse(fieldsValue);
  if (!fieldResponse.ok || !fields.success || signers.data.some(signer => !fields.data.some(field => field.signer_id === signer.id && field.field_type === 'signature'))) return apiError(c, 'SIGNATURE_FIELDS_REQUIRED', 'Assign a signature field to every signer before sending.', 422);
  const expiresAt = document.expires_at ?? new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  const issued = await Promise.all(signers.data.map(async signer => {
    const token = secureToken();
    return { signer, token, tokenHash: await sha256Hex(token) };
  }));
  const rpc = await supabaseService(c.env, '/rest/v1/rpc/create_signing_invitations', {
    method: 'POST', body: JSON.stringify({ p_document_id: document.id, p_actor_id: auth.user.id, p_entries: issued.map(item => ({ signer_id: item.signer.id, token_hash: item.tokenHash })), p_expires_at: expiresAt }),
  });
  if (!rpc.ok) {
    const failure = z.object({ code: z.string().optional(), message: z.string().optional() }).passthrough().safeParse(await jsonBody(rpc));
    const code = failure.success ? failure.data.code : undefined;
    console.error({ requestId: c.get('requestId'), task: 'create-signing-invitations', status: rpc.status, databaseCode: code ?? 'unknown' });
    const message = code === 'PGRST202'
      ? 'The signing invitation database function is missing from this Supabase project. Apply or repair migration 0003_signing.sql, then refresh the API schema cache.'
      : code === '40001'
        ? 'The signer list changed. Refresh preparation and send again.'
        : code === '23514'
          ? 'Every signer needs an assigned signature or initials field.'
          : code === '42501'
            ? 'The database denied permission to create signing invitations. Check the service role grants from migration 0003_signing.sql.'
            : code === '55000'
              ? 'This document is no longer in a state that can be sent for signing.'
              : code === '42703' && failure.success && failure.data.message
                ? `Supabase schema error: ${failure.data.message.slice(0, 240)}`
                : `Signing invitations could not be created (database error ${code && /^[A-Z0-9]{5,10}$/.test(code) ? code : 'unknown'}). Check the Supabase migration status and document state.`;
    return apiError(c, 'SEND_FAILED', message, 409);
  }
  const origin = c.env.CORS_ORIGINS.split(',')[0]?.trim().replace(/\/$/, '') ?? '';
  return c.json({ documentId: document.id, expiresAt, invitations: issued.map(item => ({ signerId: item.signer.id, email: item.signer.email, displayName: item.signer.display_name, url: `${origin}/sign/${item.token}` })) }, 201);
});

signingRoutes.get('/signing/:token', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return apiError(c, 'INVITATION_INVALID', 'Signing invitation is invalid or expired.', 404);
  const tokenHash = await sha256Hex(token);
  if (!c.env.SUPABASE_URL || !c.env.SUPABASE_SERVICE_ROLE_KEY) return apiError(c, 'SERVICE_UNAVAILABLE', 'Signing service is not configured.', 503);
  const view = await supabaseService(c.env, '/rest/v1/rpc/record_signer_view', { method: 'POST', body: JSON.stringify({ p_token_hash: tokenHash }) });
  const viewInfo = z.object({ document_id: z.uuid(), signer_id: z.uuid(), status: z.string() }).safeParse(await jsonBody(view));
  if (!view.ok || !viewInfo.success) return apiError(c, 'INVITATION_INVALID', 'This invitation is invalid, expired, or waiting for another signer.', 404);
  const [invitationResponse, signerResponse] = await Promise.all([
    supabaseService(c.env, queryPath('signing_invitations', { select: 'id,signer_id,expires_at,used_at,revoked_at', token_hash: `eq.${tokenHash}`, limit: '1' })),
    supabaseService(c.env, queryPath('document_signers', { select: 'id,document_id,email,display_name,signing_order,status', id: `eq.${viewInfo.data.signer_id}`, limit: '1' })),
  ]);
  const invitations = z.array(invitationSchema).safeParse(await jsonBody(invitationResponse));
  const signers = z.array(signerSchema).safeParse(await jsonBody(signerResponse));
  if (!invitations.success || !invitations.data[0] || !signers.success || !signers.data[0]) return apiError(c, 'INVITATION_INVALID', 'This invitation is invalid or expired.', 404);
  const signer = signers.data[0];
  const documentResponse = await supabaseService(c.env, queryPath('documents', { select: 'id,organization_id,title,storage_path,status,api_environment,upload_ready,signing_mode,expires_at,signing_pdf_path,completed_pdf_path', id: `eq.${signer.document_id}`, limit: '1' }));
  const documents = z.array(documentSchema).safeParse(await jsonBody(documentResponse));
  if (!documents.success || !documents.data[0]) return apiError(c, 'DOCUMENT_NOT_FOUND', 'Signing document is no longer available.', 404);
  const document = documents.data[0];
  const [orgResponse, fieldsResponse, consentResponse] = await Promise.all([
    supabaseService(c.env, queryPath('organizations', { select: 'name', id: `eq.${document.organization_id}`, limit: '1' })),
    supabaseService(c.env, queryPath('document_fields', { select: 'id,signer_id,field_type,page_number,x,y,width,height,label,required', document_id: `eq.${document.id}`, signer_id: `eq.${signer.id}`, order: 'page_number.asc,id.asc' })),
    supabaseService(c.env, queryPath('signing_consents', { select: 'consented_at', signer_id: `eq.${signer.id}`, limit: '1' })),
  ]);
  const organizations = z.array(z.object({ name: z.string() })).safeParse(await jsonBody(orgResponse));
  const fields = fieldRowsSchema.safeParse(await jsonBody(fieldsResponse));
  const consents = z.array(z.object({ consented_at: z.iso.datetime({ offset: true }) })).safeParse(await jsonBody(consentResponse));
  if (!fields.success || !fieldsResponse.ok) return apiError(c, 'DOCUMENT_UNAVAILABLE', 'Assigned signing fields could not be loaded.', 503);
  const sourcePath = document.signing_pdf_path ?? document.storage_path;
  const signedResponse = await supabaseService(c.env, signedDownloadPath(document.signing_pdf_path ? 'signed-documents' : 'original-documents', sourcePath, 120), { method: 'POST', body: JSON.stringify({ expiresIn: 120 }) });
  const signedUrl = z.object({ signedURL: z.string().min(1) }).safeParse(await jsonBody(signedResponse));
  if (!signedResponse.ok || !signedUrl.success) return apiError(c, 'DOCUMENT_UNAVAILABLE', 'The PDF preview could not be prepared.', 503);
  const documentUrl=resolveSignedStorageUrl(c.env.SUPABASE_URL,signedUrl.data.signedURL);
  if(!documentUrl)return apiError(c,'DOCUMENT_UNAVAILABLE','Supabase returned an invalid temporary PDF link.',503);
  return c.json({
    document: { id: document.id, title: document.title, status: document.status, organization: organizations.success ? organizations.data[0]?.name ?? '' : '' },
    signer: { id: signer.id, displayName: signer.display_name, email: signer.email, status: signer.status },
    fields: fields.data.map(field => ({ id: field.id, type: field.field_type, page: field.page_number, x: Number(field.x), y: Number(field.y), width: Number(field.width), height: Number(field.height), label: field.label, required: field.required })),
    documentUrl,
    expiresAt: invitations.data[0].expires_at,
    consentRequired: !consents.success || !consents.data[0],
    consentTextVersion,
    consentText,
  });
});

signingRoutes.post('/signing/:token/consent', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return apiError(c, 'INVITATION_INVALID', 'Signing invitation is invalid or expired.', 404);
  const body = consentBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return apiError(c, 'CONSENT_REQUIRED', 'Explicit consent is required before signing.', 422);
  const tokenHash = await sha256Hex(token);
  const response = await supabaseService(c.env, '/rest/v1/rpc/record_signer_consent', { method: 'POST', body: JSON.stringify({ p_token_hash: tokenHash, p_text_version: consentTextVersion, p_consent_text: consentText, p_user_agent: (c.req.header('user-agent') ?? '').slice(0, 512) }) });
  const record = z.object({ signer_id: z.uuid(), consented_at: z.iso.datetime({ offset: true }) }).safeParse(await jsonBody(response));
  if (!response.ok || !record.success) return apiError(c, 'CONSENT_FAILED', 'Consent could not be recorded for this invitation.', 409);
  return c.json({ consented: true, consentedAt: record.data.consented_at });
});

signingRoutes.get('/signing/:token/status', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return apiError(c, 'INVITATION_INVALID', 'Signing invitation is invalid or expired.', 404);
  const tokenHash = await sha256Hex(token);
  const response = await supabaseService(c.env, '/rest/v1/rpc/get_signing_status', { method: 'POST', body: JSON.stringify({ p_token_hash: tokenHash }) });
  const result = z.object({ document_id: z.uuid(), document_status: z.string(), signer_id: z.uuid(), signer_status: z.string(), expires_at: z.iso.datetime({ offset: true }), expired: z.boolean(), used: z.boolean() }).safeParse(await jsonBody(response));
  if (!response.ok || !result.success) return apiError(c, 'INVITATION_INVALID', 'Signing invitation is invalid or expired.', 404);
  return c.json({ documentId: result.data.document_id, documentStatus: result.data.document_status, signerStatus: result.data.signer_status, expiresAt: result.data.expires_at, expired: result.data.expired, used: result.data.used }, 200, { 'Cache-Control': 'no-store' });
});

signingRoutes.post('/signing/:token/decline', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return apiError(c, 'INVITATION_INVALID', 'Signing invitation is invalid or expired.', 404);
  const bodySchema = z.object({ reason: z.string().trim().max(500).default('') });
  const body = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return apiError(c, 'INVALID_DECLINE_REASON', 'Decline reason must be 500 characters or fewer.', 422);
  const response = await supabaseService(c.env, '/rest/v1/rpc/record_signer_decline', { method: 'POST', body: JSON.stringify({ p_token_hash: await sha256Hex(token), p_reason: body.data.reason }) });
  const result = z.object({ document_id: z.uuid(), signer_id: z.uuid(), status: z.literal('declined') }).safeParse(await jsonBody(response));
  if (!response.ok || !result.success) return apiError(c, 'DECLINE_FAILED', 'This invitation can no longer be declined.', 409);
  return c.json({ documentId: result.data.document_id, status: result.data.status });
});

signingRoutes.post('/signing/:token/sign', async c => {
  const token = c.req.param('token');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return apiError(c, 'INVITATION_INVALID', 'Signing invitation is invalid or expired.', 404);
  const body = signatureSubmissionSchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return apiError(c, 'INVALID_SIGNATURE', 'Signature and field values are not valid.', 422);
  const tokenHash = await sha256Hex(token);
  const response = await fetch(`${c.env.SUPABASE_URL.replace(/\/$/, '')}/functions/v1/signing-render`, {
    method: 'POST',
    headers: { apikey: c.env.SUPABASE_ANON_KEY, 'x-digsign-signing-secret': c.env.DIGSIGN_INTERNAL_SIGNING_SECRET ?? '', 'content-type': 'application/json' },
    body: JSON.stringify({ tokenHash, ...body.data }),
  });
  const result: unknown = await jsonBody(response);
  if (!response.ok) {
    const failure = z.object({ error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional() }).safeParse(result);
    const code = failure.success ? failure.data.error?.code : undefined;
    const message = code === 'UNAUTHORIZED'
      ? 'Supabase rejected the internal signing request. Check the signing-render Edge Function authorization settings and service role secret.'
      : code === 'SIGNING_UNAVAILABLE'
        ? 'The invitation is not usable yet, or another signing attempt is in progress.'
        : code && /^[A-Z0-9_]{2,64}$/.test(code)
          ? `Signature processing failed (${code}). The signature was not recorded.`
          : `The signed document could not be completed (signing service HTTP ${response.status}). No completed signature was recorded.`;
    console.error({ requestId: c.get('requestId'), task: 'signing-render', status: response.status, functionCode: code ?? 'unknown' });
    return apiError(c, 'SIGNING_FAILED', message, response.status === 413 ? 413 : 422);
  }
  return c.json(result, 201);
});
