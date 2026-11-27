import { z } from 'zod';
import type { DigSignBindings } from './index';

const authUserSchema = z.object({ id: z.uuid(), email: z.string().email().optional(), email_confirmed_at: z.iso.datetime({ offset: true }).nullable().optional() });

export async function supabaseService(env: DigSignBindings, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('apikey', env.SUPABASE_SERVICE_ROLE_KEY);
  headers.set('authorization', `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  try { return await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}${path}`, { ...init, headers }); }
  catch { throw new Error('SUPABASE_UPSTREAM_UNREACHABLE'); }
}

export async function requireUser(env: DigSignBindings, authorization: string | undefined) {
  if (!authorization?.startsWith('Bearer ')) return null;
  let response:Response;
  try { response = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, authorization } }); }
  catch { throw new Error('SUPABASE_UPSTREAM_UNREACHABLE'); }
  if (!response.ok) return null;
  const value: unknown = await response.json();
  const parsed = authUserSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function queryPath(table: string, params: Record<string, string>) {
  const query = new URLSearchParams(params);
  return `/rest/v1/${table}?${query.toString()}`;
}

export async function jsonBody(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { return null; }
}

export async function sha256Hex(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function secureToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function signedDownloadPath(bucket: string, path: string, _expiresIn: number) {
  const encodedPath = path.split('/').map(part => encodeURIComponent(part)).join('/');
  return `/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedPath}`;
}

export function resolveSignedStorageUrl(supabaseUrl: string, value: string) {
  try {
    const base = new URL(supabaseUrl);
    const candidate = value.startsWith('http://') || value.startsWith('https://')
      ? new URL(value)
      : new URL(value.startsWith('/storage/v1/') ? value : `/storage/v1${value.startsWith('/') ? '' : '/'}${value}`, base.origin);
    if (candidate.origin !== base.origin || candidate.protocol !== base.protocol) return null;
    return candidate.toString();
  } catch {
    return null;
  }
}
