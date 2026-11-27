import { afterEach, describe, expect, it, vi } from 'vitest';
import { processStorageCleanupBatch } from '../apps/api/src/storage-cleanup';

const env = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-test-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-test-key',
} as never;
const job = {
  id: 'ac30cf8d-436f-4bbc-8b79-372e7832692f',
  bucket_id: 'signed-documents',
  object_path: 'd79b6c18-2ef6-4d2c-b471-aeeadf24b45e/9e77a1bf-4760-4b31-98e5-713e647534d2/signatures/7d815e1d-32f0-4692-a4a7-8f93e6917f90.pdf',
  attempt_count: 1,
};

afterEach(() => vi.unstubAllGlobals());

describe('document storage cleanup worker', () => {
  it('deletes the queued object through the Storage API and clears the job', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); calls.push({ url, init });
      if (url.endsWith('/claim_storage_cleanup_jobs')) return Response.json([job]);
      if (url.includes('/storage/v1/object/signed-documents')) return new Response(null, { status: 200 });
      if (url.endsWith('/finish_storage_cleanup_job')) return new Response(null, { status: 204 });
      return new Response(null, { status: 500 });
    }));

    await expect(processStorageCleanupBatch(env)).resolves.toBe(1);
    expect(calls.map(call => call.init?.method)).toEqual(['POST', 'DELETE', 'POST']);
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ p_batch: 8 }));
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ prefixes: [job.object_path] }));
    expect(calls[2]?.init?.body).toBe(JSON.stringify({ p_id: job.id, p_deleted: true, p_error_code: null }));
  });

  it('releases failed deletes for retry without storing provider error text', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); calls.push({ url, init });
      if (url.endsWith('/claim_storage_cleanup_jobs')) return Response.json([job]);
      if (url.includes('/storage/v1/object/signed-documents')) return new Response('sensitive provider detail', { status: 503 });
      if (url.endsWith('/finish_storage_cleanup_job')) return new Response(null, { status: 204 });
      if (url.endsWith('/rest/v1/platform_error_logs')) return new Response(null, { status: 201 });
      return new Response(null, { status: 500 });
    }));

    await expect(processStorageCleanupBatch(env)).resolves.toBe(1);
    expect(calls[2]?.init?.body).toBe(JSON.stringify({ p_id: job.id, p_deleted: false, p_error_code: 'STORAGE_DELETE_FAILED' }));
    const log = JSON.parse(String(calls[3]?.init?.body)) as { request_id: string; source: string; code: string; task: string };
    expect(log).toMatchObject({ source: 'cron', code: 'STORAGE_DELETE_FAILED', task: 'document-storage-cleanup' });
    expect(log.request_id).toMatch(/^storage-cleanup-[0-9a-f-]{36}$/);
    expect(JSON.stringify(log)).not.toContain('sensitive provider detail');
  });

  it('never passes an invalid database path to the Storage API', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); calls.push({ url, init });
      if (url.endsWith('/claim_storage_cleanup_jobs')) return Response.json([{ ...job, object_path: '../../private/key' }]);
      if (url.endsWith('/finish_storage_cleanup_job')) return new Response(null, { status: 204 });
      if (url.endsWith('/rest/v1/platform_error_logs')) return new Response(null, { status: 201 });
      return new Response(null, { status: 500 });
    }));

    await expect(processStorageCleanupBatch(env)).resolves.toBe(1);
    expect(calls.some(call => call.url.includes('/storage/v1/object/'))).toBe(false);
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ p_id: job.id, p_deleted: false, p_error_code: 'STORAGE_DELETE_FAILED' }));
  });
});
