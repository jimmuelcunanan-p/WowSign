# DigSign zero-cost architecture

DigSign is being built to have no mandatory paid dependency. Free-tier terms and quotas change; verify the current provider terms before each deployment and configure application caps conservatively. A free plan is not a promise of perpetual availability or unlimited usage.

## Selected services

| Component | Choice | Free requirement / limit | Fallback |
|---|---|---|---|
| Web | React, Vite, TypeScript; Cloudflare Pages Free for deployment | Current docs list 500 builds/month, one concurrent build, 20,000 files/site, 25 MiB max individual site asset, and 30-day deployment retention except the current and 100 most recent deploys | Run the static app locally or host on another free static tier |
| API | Hono on Cloudflare Workers Free | Current docs list 100,000 requests/day, 10 ms CPU/request, 128 MB memory, 50 subrequests/request, and 5 Cron Triggers/account. Exceeding the daily request quota can return Error 1027; 10 ms CPU can terminate heavy PDF work | Local Worker development; pause workload and return a limit error |
| Auth/database | Supabase Auth + PostgreSQL Free | Current pricing lists 500 MB database, 5 GB egress, 50,000 MAU, 1-day logs, no automatic backups, and pause after 1 week inactive | Self-host PostgreSQL and auth components; migration interface remains SQL |
| Files | Supabase Storage Free only | Current pricing lists 1 GB storage, 5 GB cached egress, 50 MB max upload, custom access controls; enforce smaller application caps and check usage | Reject uploads gracefully; user may export/delete files. No external object store |
| PDF preview | PDF.js (`pdfjs-dist`) | Open-source package; renderer is loaded on demand | Browser viewer fallback or reject an unreadable PDF |
| PDF signing / certificate | pdf-lib in Supabase Edge Functions; signature_pad in browser | Current Supabase Edge Function Free quota is 2 seconds CPU and 150 seconds wall time per invocation; complex PDFs can fail | Reject safely without storing a completed signature; user can retry with a simpler/smaller PDF |
| Webhook and storage cleanup | Postgres delivery/cleanup rows and Cloudflare Worker Cron Trigger | Free Workers quota allows up to 5 cron triggers and 50 subrequests per invocation; the five-minute schedule caps webhook deliveries at 10 and cleanup objects at 8 to leave request budget for retention and maintenance writes | Pause queue processing on quota/secret errors and show delivery failures |
| Email | Optional provider adapter; local logging/manual invitation links by default | No paid email service required | Copy invitation URL; no message is reported as sent unless delivery succeeds |
| Tests | TypeScript checks, Vitest, and PGlite | Run locally; no paid CI required | PGlite validates standard SQL and selected RLS/trigger behavior; run hosted Supabase integration tests before release |

## Safety limits

- Never enable provider billing or paid-plan-only features as a hidden prerequisite.
- Keep Supabase service-role credentials in Worker secrets only; browser receives only the public anon key.
- Keep all document buckets private. No permanent public document links.
- Set application-level file (10 MB), original-PDF storage (200 MB per organization), document count (1,000 per organization, SQL-configurable), and project storage (800 MiB default) caps; generated signatures, completed PDFs, and certificates reserve project quota before upload. Signer (10 per document) and API limits (60/minute, 5,000/day) also apply. DigSign writes stop at the project cap; out-of-band writes still require provider-dashboard monitoring.
- API test and live keys select isolated document environments; invitation signer URLs remain usable regardless of key environment after sending.
- Do not treat a signature image, a hash, or an application audit event as identity proof, a certificate-based digital signature, or universal legal compliance.
- Supabase Storage is the sole object storage target. R2, S3, and other object storage are prohibited.

## Initial deployment shape

`apps/web` deploys to Cloudflare Pages Free. `apps/api` deploys to Cloudflare Workers Free. Both use the Supabase Free project. Deploy `supabase/functions/signing-render` and `supabase/functions/document-verify` to the same Supabase project. Configure the Supabase URL and public anon key as web variables; configure `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and a base64 32-byte `WEBHOOK_ENCRYPTION_KEY` as Worker secrets. Apply SQL migrations 0001 through 0021. Migration 0012 provides organization-scoped template and notification-preference tables; migration 0013 enforces a signature placement for every signer before an invitation can be created; migration 0014 enforces organization suspension through RLS and API-key authentication; migration 0015 adds redacted Worker error logs; migration 0016 configures the per-organization document cap; migration 0017 adds project-wide storage reservations and a configurable cap; migration 0018 queues every private document artifact for deletion after soft-delete and retries failed Storage API removals through the existing five-minute Worker cron. The cron also processes webhook attempts and bounded log, rate-counter, idempotency, Worker-error, and storage-reservation retention. Platform-wide resource reporting is available only to explicitly configured Supabase user IDs; database size and Storage object metadata are estimates to compare with provider dashboards. No custom domain, payment processor, SMS provider, commercial e-signature provider, or paid AI/monitoring service is required.

See `COST_TRACKER.md` for the dependency inventory and review checklist.

Provider limits were checked against official pricing/limits pages on 2026-11-25: [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits/), [Supabase pricing](https://supabase.com/pricing), and [Supabase Edge Function limits](https://supabase.com/docs/guides/functions/limits). Supabase Free projects pause after a week of inactivity and do not include automatic backups; Edge Functions have a two-second CPU limit on Free. These quotas can change; recheck before deployment. The product must not use a paid plan or paid-only feature as a silent fallback.
