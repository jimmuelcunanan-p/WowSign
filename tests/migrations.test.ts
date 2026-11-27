import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const migrationFiles = [
  '0001_foundation.sql', '0002_documents.sql', '0003_signing.sql', '0004_signing_locks_and_certificates.sql',
  '0005_developer_platform.sql', '0006_api_environments_and_usage.sql', '0007_api_rate_limits.sql',
  '0008_organization_invitations.sql', '0009_organization_member_management.sql', '0010_api_idempotency.sql',
  '0011_platform_resource_usage.sql', '0012_templates_and_notification_preferences.sql', '0013_signer_signature_field.sql',
  '0014_organization_suspension.sql', '0015_platform_error_logs.sql', '0016_document_count_limit.sql',
  '0017_project_storage_cap.sql', '0018_document_storage_cleanup.sql', '0019_organization_invitation_acl_hardening.sql',
];

describe('database migrations', () => {
  let db: PGlite | undefined;
  afterEach(async () => { await db?.close(); db = undefined; });

  it('applies in order, isolates tenant document reads, and queues every artifact on soft delete', async () => {
    db = new PGlite();
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create schema auth;
      create schema storage;
      create table auth.users(id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      grant usage on schema auth to authenticated;
      grant execute on function auth.uid() to authenticated;
      create table storage.buckets(
        id text primary key, name text not null, public boolean not null default false,
        file_size_limit bigint, allowed_mime_types text[]
      );
      create table storage.objects(
        id uuid primary key default gen_random_uuid(), bucket_id text not null references storage.buckets(id),
        name text not null, metadata jsonb, unique(bucket_id,name)
      );
    `);

    const userOne = '11111111-1111-4111-8111-111111111111';
    const userTwo = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const orgOne = '22222222-2222-4222-8222-222222222222';
    const orgTwo = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const docOne = '33333333-3333-4333-8333-333333333333';
    const docTwo = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const docThree = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const docBackfill = '99999999-9999-4999-8999-999999999999';
    for (const file of migrationFiles) {
      if (file === '0019_organization_invitation_acl_hardening.sql') {
        await db.exec(`
          grant select on public.organization_invitations to anon, authenticated;
          grant execute on function public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz) to anon, authenticated;
          grant execute on function public.accept_organization_invitation(text,uuid,text) to anon, authenticated;
        `);
      }
      const { readFile } = await import('node:fs/promises');
      const sql = (await readFile(`database/migrations/${file}`, 'utf8'))
        // PGlite does not bundle this extension; gen_random_uuid is native in PostgreSQL 13+.
        .replace(/create extension if not exists pgcrypto\s*;/i, '-- pgcrypto omitted by the WASM test; its native UUID function is present.');
      await expect(db.exec(sql), file).resolves.toBeDefined();
      if (file === '0008_organization_invitations.sql') {
        const invitationSchema = await db.query<{
          table_exists: boolean; index_exists: boolean; rls_enabled: boolean;
          anon_can_select: boolean; authenticated_can_select: boolean;
          create_rpc_exists: boolean; accept_rpc_exists: boolean;
          anon_can_execute: boolean; authenticated_can_execute: boolean; service_role_can_execute: boolean;
          service_role_can_accept: boolean;
        }>(`
          select
            to_regclass('public.organization_invitations') is not null as table_exists,
            to_regclass('public.organization_invitations_org_created_idx') is not null as index_exists,
            (select relrowsecurity from pg_class where oid='public.organization_invitations'::regclass) as rls_enabled,
            has_table_privilege('anon','public.organization_invitations','SELECT') as anon_can_select,
            has_table_privilege('authenticated','public.organization_invitations','SELECT') as authenticated_can_select,
            to_regprocedure('public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)') is not null as create_rpc_exists,
            to_regprocedure('public.accept_organization_invitation(text,uuid,text)') is not null as accept_rpc_exists,
            has_function_privilege('anon','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE') as anon_can_execute,
            has_function_privilege('authenticated','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE') as authenticated_can_execute,
            has_function_privilege('service_role','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE') as service_role_can_execute,
            has_function_privilege('service_role','public.accept_organization_invitation(text,uuid,text)','EXECUTE') as service_role_can_accept
        `);
        expect(invitationSchema.rows[0]).toEqual({
          table_exists: true, index_exists: true, rls_enabled: true,
          anon_can_select: false, authenticated_can_select: false,
          create_rpc_exists: true, accept_rpc_exists: true,
          anon_can_execute: false, authenticated_can_execute: false, service_role_can_execute: true, service_role_can_accept: true,
        });
      }
      if (file === '0019_organization_invitation_acl_hardening.sql') {
        const invitationAcl = await db.query<{ anon_table: boolean; authenticated_table: boolean; anon_rpc: boolean; authenticated_rpc: boolean; service_rpc: boolean }>(`
          select
            has_table_privilege('anon','public.organization_invitations','SELECT') as anon_table,
            has_table_privilege('authenticated','public.organization_invitations','SELECT') as authenticated_table,
            has_function_privilege('anon','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE') as anon_rpc,
            has_function_privilege('authenticated','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE') as authenticated_rpc,
            has_function_privilege('service_role','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE') as service_rpc
        `);
        expect(invitationAcl.rows[0]).toEqual({ anon_table: false, authenticated_table: false, anon_rpc: false, authenticated_rpc: false, service_rpc: true });
      }
      if (file === '0017_project_storage_cap.sql') {
        await db.exec(`
          insert into auth.users(id,email) values ('${userOne}','one@example.test');
          insert into public.organizations(id,name,created_by) values ('${orgOne}','First Org','${userOne}');
          insert into public.documents(id,organization_id,title,file_name,storage_path,content_type,file_size,created_by,status,deleted_at)
          values ('${docBackfill}','${orgOne}','Deleted before migration','old.pdf','${orgOne}/${docBackfill}/original.pdf','application/pdf',100,'${userOne}','preparing',now());
        `);
      }
    }

    await db.exec(`
      insert into auth.users(id,email) values ('${userTwo}','two@example.test');
      insert into public.organizations(id,name,created_by) values ('${orgTwo}','Second Org','${userTwo}');
      insert into public.documents(id,organization_id,title,file_name,storage_path,content_type,file_size,created_by,status,signing_pdf_path,completed_pdf_path)
      values
        ('${docOne}','${orgOne}','First doc','first.pdf','${orgOne}/${docOne}/original.pdf','application/pdf',100,'${userOne}','completed','${orgOne}/${docOne}/intermediate.pdf','${orgOne}/${docOne}/completed.pdf'),
        ('${docTwo}','${orgTwo}','Second doc','second.pdf','${orgTwo}/${docTwo}/original.pdf','application/pdf',100,'${userTwo}','preparing',null,null),
        ('${docThree}','${orgOne}','Another first doc','another.pdf','${orgOne}/${docThree}/original.pdf','application/pdf',100,'${userOne}','preparing',null,null);
      insert into public.document_signers(id,document_id,email,display_name) values
        ('44444444-4444-4444-8444-444444444444','${docOne}','signer@example.test','Signer');
      insert into public.signatures(signer_id,method,asset_path,completed_pdf_path,document_sha256) values
        ('44444444-4444-4444-8444-444444444444','drawn','${orgOne}/${docOne}/signatures/signer.png','${orgOne}/${docOne}/completed.pdf',repeat('a',64));
      insert into public.completion_certificates(document_id,storage_path,sha256,certificate_data) values
        ('${docOne}','${orgOne}/${docOne}/certificate.pdf',repeat('b',64),'{}');
      update public.documents set deleted_at=now() where id='${docOne}';
    `);

    const queue = await db.query<{ bucket_id: string; object_path: string }>(
      'select bucket_id, object_path from public.storage_cleanup_jobs order by bucket_id, object_path',
    );
    expect(queue.rows).toHaveLength(6);
    expect(queue.rows.some(row => row.bucket_id === 'original-documents' && row.object_path === `${orgOne}/${docBackfill}/original.pdf`)).toBe(true);
    expect(queue.rows.filter(row => row.object_path.startsWith(`${orgOne}/${docOne}/`))).toHaveLength(5);
    expect(queue.rows.map(row => row.bucket_id)).toEqual([
      'original-documents',
      'completion-certificates', 'original-documents', 'signature-assets', 'signed-documents', 'signed-documents',
    ].sort());
    const claimed = await db.query('select * from public.claim_storage_cleanup_jobs(3)');
    expect(claimed.rows).toHaveLength(3);
    await db.query('select public.finish_storage_cleanup_job($1, false, $2)', [claimed.rows[0]!.id, 'STORAGE_DELETE_FAILED']);
    const retried = await db.query<{ attempt_count: number; locked_until: string | null; last_error_code: string | null }>(
      'select attempt_count, locked_until, last_error_code from public.storage_cleanup_jobs where id=$1',
      [claimed.rows[0]!.id],
    );
    expect(retried.rows[0]).toMatchObject({ attempt_count: 1, locked_until: null, last_error_code: 'STORAGE_DELETE_FAILED' });
    await db.query('select public.finish_storage_cleanup_job($1, true, null)', [claimed.rows[1]!.id]);
    const removed = await db.query('select id from public.storage_cleanup_jobs where id=$1', [claimed.rows[1]!.id]);
    expect(removed.rows).toHaveLength(0);

    await db.exec('set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userTwo]);
    const visibleToSecondTenant = await db.query<{ id: string }>('select id from public.documents order by id');
    expect(visibleToSecondTenant.rows.map(row => row.id)).toEqual([docTwo]);
    await db.exec('reset role');

    const maintenanceRls = await db.query<{ relrowsecurity: boolean }>(
      "select relrowsecurity from pg_class where oid='public.platform_maintenance_runs'::regclass",
    );
    expect(maintenanceRls.rows[0]?.relrowsecurity).toBe(true);
    await db.query("insert into public.platform_maintenance_runs(task,last_ran_at) values ('rls-test',now())");
    await db.exec('grant select on public.platform_maintenance_runs to authenticated, service_role');
    await db.exec('set role authenticated');
    const clientMaintenanceRows = await db.query<{ task: string }>('select task from public.platform_maintenance_runs');
    expect(clientMaintenanceRows.rows).toHaveLength(0);
    await db.exec('reset role');
    await db.exec('set role service_role');
    const serviceMaintenanceRows = await db.query<{ task: string }>('select task from public.platform_maintenance_runs');
    expect(serviceMaintenanceRows.rows.map(row => row.task)).toEqual(['rls-test']);
    await db.exec('reset role');

    const { readFile } = await import('node:fs/promises');
    const invitationPreflight = await readFile('database/diagnostics/0008_organization_invitations_status.sql', 'utf8');
    await expect(db.exec(invitationPreflight)).resolves.toBeDefined();
  });
});
