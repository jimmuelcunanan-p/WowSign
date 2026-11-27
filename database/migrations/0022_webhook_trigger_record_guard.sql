-- Avoid reading a table-specific OLD/NEW field before checking which table fired
-- the shared webhook trigger function (audit_logs has no upload_ready column).
create or replace function public.enqueue_document_webhook()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  event_name text;
  event_environment text;
begin
  if tg_table_name = 'documents' then
    if tg_op = 'UPDATE' and not old.upload_ready and new.upload_ready then
      delete from public.organization_storage_reservations where document_id = new.id;
      perform public.dispatch_webhook_event(
        new.organization_id,
        'document.created',
        jsonb_build_object('documentId', new.id, 'title', new.title, 'status', new.status, 'apiEnvironment', new.api_environment),
        new.api_environment
      );
      return new;
    end if;

    if tg_op = 'UPDATE' and new.status is distinct from old.status then
      event_name := case new.status::text
        when 'partially_signed' then 'document.partially_signed'
        when 'expired' then 'document.expired'
        else null
      end;
      if event_name is not null then
        perform public.dispatch_webhook_event(
          new.organization_id,
          event_name,
          jsonb_build_object('documentId', new.id, 'status', new.status, 'apiEnvironment', new.api_environment),
          new.api_environment
        );
      end if;
    end if;
    return new;
  end if;

  if tg_table_name = 'audit_logs' then
    event_name := case new.event_type
      when 'document.sent' then 'document.sent'
      when 'document.viewed' then 'document.viewed'
      when 'document.signed' then 'document.signed'
      when 'document.completed' then 'document.completed'
      when 'document.declined' then 'document.declined'
      when 'document.voided' then 'document.voided'
      else null
    end;
    if event_name is not null and new.document_id is not null then
      select api_environment into event_environment from public.documents where id = new.document_id;
      if event_environment is not null then
        perform public.dispatch_webhook_event(
          new.organization_id,
          event_name,
          jsonb_build_object(
            'documentId', new.document_id,
            'actorId', new.actor_id,
            'actorEmail', new.actor_email,
            'data', new.event_data,
            'apiEnvironment', event_environment
          ),
          event_environment
        );
      end if;
    end if;
    return new;
  end if;

  return new;
end;
$$;
