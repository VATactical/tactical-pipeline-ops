-- TP OPS lives at ops.tacticalpipeline.com: every "Open in TP OPS" link uses it.
create or replace function private.tp_ops_app_url()
returns text language sql immutable set search_path = '' as $$ select 'https://ops.tacticalpipeline.com' $$;
