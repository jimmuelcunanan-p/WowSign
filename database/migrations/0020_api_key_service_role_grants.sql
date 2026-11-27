-- The API Worker creates and manages API keys through the Supabase REST API.
-- Keep these write privileges limited to the trusted service_role key.
grant select, insert, update, delete on table public.api_keys to service_role;
