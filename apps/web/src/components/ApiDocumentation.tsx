import { Link } from 'react-router-dom';
import { ArrowRight, BookOpen, ShieldCheck } from 'lucide-react';

const api=(import.meta.env.VITE_API_BASE_URL||'http://localhost:8787').replace(/\/$/,'');
const routes=[['POST','/auth/api-keys','Create one-time test/live key'],['GET','/auth/api-keys','List keys'],['GET','/auth/api-keys/{id}/usage','View bounded API request logs'],['POST','/auth/api-keys/{id}/rotate','Rotate key'],['DELETE','/auth/api-keys/{id}','Revoke key'],['GET','/organizations/{organizationId}/invitations','List organization invitations'],['POST','/organizations/{organizationId}/invitations','Create manual invitation link'],['DELETE','/organizations/{organizationId}/invitations/{id}','Revoke invitation'],['GET','/organizations/{organizationId}/members','List members'],['PATCH','/organizations/{organizationId}/members/{userId}','Update member role'],['DELETE','/organizations/{organizationId}/members/{userId}','Remove member'],['POST','/organization-invitations/accept','Accept invitation with verified email'],['GET','/admin/resources','View project usage and scheduled jobs (configured platform admins only)'],['GET','/admin/errors','View redacted Worker errors (configured platform admins only)'],['GET','/admin/users','List Auth users (configured platform admins only)'],['POST','/admin/users/{id}/ban','Block new sign-ins for 24 hours'],['POST','/admin/users/{id}/unban','Remove sign-in ban'],['GET','/admin/organizations','List organizations (configured platform admins only)'],['PATCH','/admin/organizations/{id}','Rename, suspend, or restore organization'],['POST','/documents','Create and stream PDF; Idempotency-Key supported'],['GET','/documents','List documents'],['GET','/documents/{id}','Get document'],['GET','/documents/{id}/status','Get status'],['GET','/documents/{id}/download','Get original, current, or completed PDF URL'],['DELETE','/documents/{id}','Soft-delete document; Idempotency-Key supported'],['POST','/documents/{id}/signers','Add signer and fields; Idempotency-Key supported'],['POST','/documents/{id}/send','Create invitations; encrypted Idempotency-Key replay'],['POST','/documents/{id}/void','Void workflow; Idempotency-Key supported'],['GET','/documents/{id}/certificate','Get completion certificate'],['POST','/verify','Compare PDF SHA-256'],['GET','/signing/{token}','Load invitation'],['POST','/signing/{token}/consent','Record consent'],['POST','/signing/{token}/sign','Submit signature'],['POST','/signing/{token}/decline','Decline invitation'],['GET','/signing/{token}/status','Get signer status'],['POST','/webhooks','Create webhook'],['GET','/webhooks','List webhooks'],['POST','/webhooks/{id}/test','Send test'],['GET','/webhooks/{id}/deliveries','Review attempts'],['DELETE','/webhooks/{id}','Disable endpoint']];
const example=`const api = '${api}/v1';
const key = process.env.DIGSIGN_TEST_KEY;
const pdf = await fs.readFile('contract.pdf');
const created = await fetch(api + '/documents', {
  method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/pdf',
    'Content-Length': String(pdf.byteLength), 'X-Document-Title': 'Agreement', 'X-File-Name': 'contract.pdf' },
  body: pdf
}).then(r => r.json());
await fetch(api + '/documents/' + created.data.id + '/signers', {
  method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'signer@example.com', displayName: 'Jordan Lee', signingOrder: 1,
    fields: [{ type: 'signature', page: 1, x: 0.12, y: 0.78, width: 0.32, height: 0.08 }] })
});
const sent = await fetch(api + '/documents/' + created.data.id + '/send', {
  method: 'POST', headers: { Authorization: 'Bearer ' + key }
}).then(r => r.json());
console.log(sent.invitations); // copy the invitation link to the signer`;
const webhookSample=`const [tPart, vPart] = req.headers['x-digsign-signature'].split(',');
const timestamp = tPart.slice(2), signature = vPart.slice(3);
if (Math.abs(Date.now()/1000 - Number(timestamp)) > 300) throw new Error('stale');
const expected = crypto.createHmac('sha256', secret).update(timestamp + '.' + rawBody).digest('hex');
if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new Error('invalid');`;

export default function ApiDocumentation(){
  return <main className="docs-page"><div className="eyebrow">WOWSIGN DEVELOPER REFERENCE</div><h1>Build signing into your product.</h1><p>OpenAPI 3.1: <a href={`${api}/v1/openapi.json`}>/v1/openapi.json</a>. API keys and webhook secrets are shown once. Invitation delivery is manual unless an email adapter is configured.</p>
    <div className="docs-alert"><ShieldCheck size={18}/><span>Use <code>ds_test_…</code> in development and <code>ds_live_…</code> in production. Keys access separate document environments. Keep keys on your server.</span></div>
    <section><h2><BookOpen size={19}/> Authentication and limits</h2><p>Send API keys as <code>Authorization: Bearer ds_test_…</code>. Key and webhook management use a Supabase user session with owner, administrator, or developer role. Each API key is limited to 60 requests per minute and 5,000 requests per UTC day; successful responses include <code>X-RateLimit-Limit</code>, <code>X-RateLimit-Remaining</code>, <code>X-RateLimit-Daily-Limit</code>, and <code>X-RateLimit-Daily-Remaining</code>. A <code>429</code> response includes <code>Retry-After</code>. For <code>POST /documents</code>, <code>POST /documents/:id/signers</code>, <code>POST /documents/:id/send</code>, <code>POST /documents/:id/void</code>, and <code>DELETE /documents/:id</code>, send an <code>Idempotency-Key</code> to replay a successful result for 24 hours; a changed request with the same key returns <code>409</code>. Send replay data is encrypted using the same API key. Idempotent request bodies are limited to 10 MB. Stream PDFs using <code>application/pdf</code>, <code>Content-Length</code> (or <code>X-Pdf-Size</code> for browser clients), <code>X-Document-Title</code>, and <code>X-File-Name</code> headers (10 MB maximum). Small JSON base64 requests are accepted up to 2 MB. Complex PDFs can exceed Supabase Edge Function free CPU limits and fail without recording a signature.</p></section>
    <section><h2>JavaScript contract signing example</h2><pre><code>{example}</code></pre></section>
    <section><h2>Endpoints</h2><div className="api-route-list">{routes.map(([method,path,summary])=><div key={`${method}:${path}`}><code className={`method method-${method.toLowerCase()}`}>{method}</code><code>{path}</code><span>{summary}</span></div>)}</div></section>
    <section><h2>Webhook signatures</h2><p>Headers: <code>X-DigSign-Signature: t=UNIX_SECONDS,v1=HEX_HMAC</code>, <code>X-DigSign-Event</code>, and <code>X-DigSign-Delivery</code>. Verify HMAC-SHA256 over the exact UTF-8 string <code>timestamp + "." + rawRequestBody</code>, compare in constant time, reject timestamps older than 5 minutes, and deduplicate delivery IDs. Retries are limited to 6 attempts.</p><pre><code>{webhookSample}</code></pre></section>
    <section><h2>Errors and verification meaning</h2><p>Error responses have <code>{`{ error: { code, message }, requestId }`}</code>. Common codes include <code>UNAUTHORIZED</code>, <code>FORBIDDEN</code>, <code>DOCUMENT_NOT_FOUND</code>, <code>STORAGE_LIMIT</code>, and <code>SIGNING_FAILED</code>. A matching SHA-256 establishes byte equality only; it does not prove signer identity or legal validity.</p><Link className="button" to="/dashboard/developers">Open developer dashboard <ArrowRight size={15}/></Link></section>
  </main>;
}
