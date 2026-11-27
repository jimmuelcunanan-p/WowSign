# DigSign cost tracker

Last reviewed: 2026-11-25 (provider pages checked)

This inventory tracks mandatory product dependencies. Provider quotas and plan terms change; confirm provider pricing and limits immediately before deployment. No provider credentials or paid plans are assumed to exist.

| Dependency | Purpose | Mandatory paid cost | Notes |
|---|---|---:|---|
| React / Vite / TypeScript | Web application | $0 | Open-source tooling |
| Hono / Cloudflare Workers | REST API | $0 | Target Workers Free only; reject paid-only features |
| Cloudflare Pages | Frontend hosting | $0 | Free tier and `pages.dev` hostname |
| Supabase Auth / PostgreSQL / Storage | Auth, data, private files | $0 | Free project; quota-limited. Storage is exclusive |
| PDF.js (`pdfjs-dist`) | PDF preview | $0 | Open-source; renderer is loaded on demand |
| pdf-lib / signature_pad | Signing | $0 | Open-source PDF generation and signature capture; PDF processing runs in Supabase Edge Functions |
| Deno Supabase Edge Functions | PDF rendering | $0 | Free quota is bounded (2 seconds CPU/invocation, 150 seconds wall time in current docs); complex documents may fail gracefully |
| ESLint / Vitest | Lint and tests | $0 | Local open-source tooling |
| PGlite | In-process PostgreSQL migration and RLS smoke tests | $0 | Apache-2.0 WASM test engine; does not replace Supabase integration tests |
| Email | Invitations and notifications | $0 mandatory | Optional adapter; manual links/local sink work without a provider |

## Guardrails

- No R2, S3, alternate object storage, paid database add-on, paid email, SMS, analytics, monitoring, AI API, or commercial signature vendor.
- No billing integration in the MVP.
- Unknown dependency pricing is a release blocker until checked and recorded here.
- Quota exhaustion must result in a clear application error, not an unexpected upgrade or charge.
- Provider limits rechecked 2026-11-25: [Pages](https://developers.cloudflare.com/pages/platform/limits/) allows 500 builds/month and 20,000 files/site; [Workers](https://developers.cloudflare.com/workers/platform/limits/) allows 100,000 requests/day, 10 ms CPU/request, and five Cron Triggers/account on Free; [Supabase Free](https://supabase.com/pricing) lists 500 MB database, 1 GB Storage, 5 GB egress, 50 MB maximum upload, two active projects, and pausing after one week inactive. Supabase Free has no automatic backups; Edge Functions allow 2 seconds CPU and 150 seconds wall time ([limits](https://supabase.com/docs/guides/functions/limits)). The app deliberately uses a 10 MB PDF upload cap and 200 MiB per-organization original cap. These quotas must be rechecked before deployment.

## Review log

- 2026-11-24: New empty workspace inspected; no existing dependencies or services found. Initial scaffold uses open-source packages and targets only free tiers. Provider-specific quotas remain subject to confirmation at deployment time.
- 2026-11-25: Signing, verification, API key, webhook, admin resource view, template, notification-preference, and API idempotency code added. Supabase Edge Function free runtime is used for PDF generation; cron-backed delivery uses Cloudflare Workers Free. No paid dependency, R2, S3, commercial signing service, paid email, or SMS was added. Live migrations and provider integration remain unverified without service credentials.
- 2026-11-25: Added Apache-2.0 PGlite as a development-only dependency for local migration and selected RLS/trigger validation. It has no paid service requirement and does not replace hosted Supabase integration tests.
