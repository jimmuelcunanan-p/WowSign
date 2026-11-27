# Free-tier deployment runbook

## Required free accounts and values

- Supabase Free project URL, anon key, and service-role key.
- Cloudflare account with Workers/Pages Free enabled and the `workers.dev` subdomain initialized.
- `WEBHOOK_ENCRYPTION_KEY`: 32 random bytes encoded as base64. Keep it as a Worker secret and back it up offline; losing it prevents existing webhook secrets from decrypting.
- `PLATFORM_ADMIN_USER_IDS`: optional comma-separated UUIDs of trusted Supabase users allowed to see project-wide usage; the endpoint stays closed when unset.
- No custom domain, card, paid email/SMS, R2, S3, or commercial signature account is required by this setup.

The browser-safe Supabase URL and anon key are present in the ignored local `.env`. The service-role key and webhook encryption key are not configured. Do not paste secrets into Vite configuration or commit them.

## Supabase setup

1. Create a new Free project and save the URL, anon key, and service-role key.
2. For a new project only, run SQL migrations `0001_foundation.sql` through `0019_organization_invitation_acl_hardening.sql` in numeric order. For the existing production project in this workspace, the migration 0005 tables, function signatures, and policies are already present according to SQL Editor checks; do not replay 0005. Reconcile the remote migration history before using Supabase CLI, and inspect each later migration before applying it. The chain passes local PGlite tests, not hosted integration checks.
3. Deploy both `supabase/functions/signing-render` and `supabase/functions/document-verify` to that project with Supabase CLI after linking the project. Confirm the function is active and that `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are available in its runtime.
4. Configure Supabase Auth site URL and redirect URLs for the `pages.dev` site. Confirm email confirmation and password reset redirects; no outbound DigSign invitation email is sent by default.
5. Verify all four buckets are private and their configured limits remain appropriate.

## Cloudflare setup

1. Add `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_API_BASE_URL` as Pages build variables. Never add the service-role key here.
2. Build and publish the web app to a Pages project using `npm run build --workspace @digsign/web` then `wrangler pages deploy apps/web/dist --project-name digsign` from the repository root.
3. Set production Worker secrets from `apps/api` using `wrangler secret put SUPABASE_URL --env production`, then repeat for `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `WEBHOOK_ENCRYPTION_KEY`. Set the correct `CORS_ORIGINS` and API URL for the actual Pages hostname. Configure separate secret values for staging if that environment is used.
4. Deploy explicitly to the chosen environment with `npm run deploy:worker` from the repository root. This selects `apps/api/wrangler.jsonc` and the production environment. Confirm the Cron Trigger is configured at five-minute intervals.
5. Run `curl https://<worker>.<account>.workers.dev/health` and `curl https://<worker>.<account>.workers.dev/v1/openapi.json`.

## Release checks

- Register a test user, verify Auth redirects, create an organization, and check owner role.
- Apply RLS tests with two unrelated users. Verify cross-organization document reads, writes, storage downloads, API key access, and webhook configuration are rejected.
- Upload a small PDF, prepare at least two signers, complete sequential and parallel signing, then download and verify the exact completed PDF and certificate hashes.
- Create test and live keys and confirm each only sees its matching API environment. Rotate/revoke keys and confirm old values fail immediately.
- Use a public HTTPS webhook receiver to test HMAC, retries, timestamp handling, event environment isolation, duplicate deliveries, and disabled endpoints.
- Measure Worker CPU for API requests and Edge Function CPU for PDF rendering. Free Edge Function invocations have a 2-second CPU budget; oversized/complex PDFs must fail without claiming completion.
- Check Supabase Storage and database usage from the provider dashboard. DigSign reserves originals and signing artifacts against an 800 MiB configurable project cap; provider dashboard totals remain authoritative for other project writers.
- Create and restore a manual database export. Supabase Free has no automatic backups; there is no point-in-time restore guarantee.

## Known free-tier behavior

Supabase Free can pause a project after one week without activity. It lists 500 MB database, 1 GB storage, 5 GB egress, and 50 MB per object upload; DigSign caps individual PDFs at 10 MB. Cloudflare Workers Free lists 100,000 requests/day and 10 ms CPU/request. Supabase Edge Functions Free currently lists 2 seconds CPU and 150 seconds wall time per invocation. These limits can change and must be rechecked before launch.

DigSign-controlled original and signing-artifact writes use a configurable 800 MiB default project cap with reservation rows. Set `platform_resource_limits.project_storage_cap_bytes` lower if other services share the Supabase project. External writers are not coordinated by DigSign, so compare live project usage against provider quota. Never enable automatic paid upgrades.
