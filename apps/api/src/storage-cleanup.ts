import { z } from 'zod';
import type { DigSignBindings } from './index';
import { jsonBody, supabaseService } from './supabase';

const bucketSchema = z.enum(['original-documents', 'signed-documents', 'signature-assets', 'completion-certificates']);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const jobsSchema = z.array(z.object({
  id: z.uuid(),
  bucket_id: bucketSchema,
  object_path: z.string().min(1).max(1024),
  attempt_count: z.number().int().positive(),
})).max(50);

function validDocumentPath(path: string) {
  const parts = path.split('/');
  return parts.length >= 3 && uuidPattern.test(parts[0]!) && uuidPattern.test(parts[1]!)
    && parts.every(part => part.length > 0 && part !== '.' && part !== '..');
}

async function deleteStorageObject(env: DigSignBindings, bucket: z.infer<typeof bucketSchema>, path: string) {
  if (!validDocumentPath(path)) return false;
  const response = await supabaseService(env, `/storage/v1/object/${encodeURIComponent(bucket)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ prefixes: [path] }),
  });
  return response.ok;
}

export async function processStorageCleanupBatch(env: DigSignBindings) {
  const claimed = await supabaseService(env, '/rest/v1/rpc/claim_storage_cleanup_jobs', {
    method: 'POST', body: JSON.stringify({ p_batch: 8 }),
  });
  const jobs = jobsSchema.safeParse(await jsonBody(claimed));
  if (!claimed.ok || !jobs.success) throw new Error('Could not claim document storage cleanup jobs.');

  let failedJobs = 0;
  await Promise.all(jobs.data.map(async job => {
    let deleted = false;
    let errorCode: 'STORAGE_DELETE_FAILED' | 'STORAGE_DELETE_TIMEOUT' = 'STORAGE_DELETE_FAILED';
    try {
      deleted = await deleteStorageObject(env, job.bucket_id, job.object_path);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') errorCode = 'STORAGE_DELETE_TIMEOUT';
    }
    const finished = await supabaseService(env, '/rest/v1/rpc/finish_storage_cleanup_job', {
      method: 'POST', body: JSON.stringify({ p_id: job.id, p_deleted: deleted, p_error_code: deleted ? null : errorCode }),
    });
    if (!finished.ok) throw new Error('Could not finish a document storage cleanup job.');
    if (!deleted) failedJobs++;
  }));
  if (failedJobs > 0) {
    console.error({ task: 'document-storage-cleanup', code: 'STORAGE_DELETE_FAILED', failedJobs });
    const logged = await supabaseService(env, '/rest/v1/platform_error_logs', {
      method: 'POST',
      body: JSON.stringify({ request_id: `storage-cleanup-${crypto.randomUUID()}`, source: 'cron', code: 'STORAGE_DELETE_FAILED', task: 'document-storage-cleanup' }),
    });
    if (!logged.ok) console.error({ task: 'storage-cleanup-error-log', code: 'ERROR_LOG_WRITE_FAILED' });
  }
  return jobs.data.length;
}
