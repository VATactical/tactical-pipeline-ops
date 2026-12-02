-- Slack → dossier for Meta setup:
--  * Meta IDs (dataset/pixel, ad account, business portfolio) found in a client channel fill the dossier when
--    the field is empty (the Slack suggestion is marked applied); a different existing value stays a suggestion.
--  * A Meta access token (dataset / Conversions API) posted by a team member goes straight into the protected
--    vault (private.client_secrets), logged as updated by that person. It is never stored anywhere in plain text.
create or replace function public.autofill_dossier_field_from_slack(p_client_id text, p_field text, p_value text)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  current_value text;
begin
  if p_field not in ('meta_pixel_id', 'meta_ad_account_id', 'meta_business_portfolio_id') or nullif(btrim(p_value), '') is null then
    return false;
  end if;
  execute format('select coalesce(%I::text, '''') from public.clients where id = $1 and not archived', p_field) into current_value using p_client_id;
  if current_value is null then return false; end if;
  if btrim(current_value) <> '' and btrim(current_value) !~* '^(n/?a|na|none|pending|pendiente|tbd|-|0)$' then
    return false;
  end if;
  execute format('update public.clients set %I = $1 where id = $2', p_field) using btrim(p_value), p_client_id;
  update public.client_dossier_suggestions set status = 'applied', decided_at = now()
    where client_id = p_client_id and field = p_field and suggested_value = btrim(p_value) and status = 'pending';
  return true;
end;
$$;
revoke all on function public.autofill_dossier_field_from_slack(text, text, text) from public, anon, authenticated;
grant execute on function public.autofill_dossier_field_from_slack(text, text, text) to service_role;

-- 'stored' | 'same' (already in the vault) | 'no_author' (the Slack user is not an active TP OPS member)
create or replace function public.store_client_meta_token_from_slack(p_client_id text, p_token text, p_slack_user text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid;
  token text := btrim(coalesce(p_token, ''));
begin
  if token !~ '^EAA[A-Za-z0-9]{40,}$' then return 'invalid'; end if;
  select id into actor from public.profiles
    where active and deleted_at is null and coalesce(slack_contact, '') ~ ('(^|[^A-Z0-9])' || p_slack_user || '([^A-Z0-9]|$)')
    limit 1;
  if actor is null then return 'no_author'; end if;
  if exists (select 1 from private.client_secrets where client_id = p_client_id and meta_access_token = token) then return 'same'; end if;
  insert into private.client_secrets (client_id, meta_access_token, updated_at, updated_by)
  values (p_client_id, token, now(), actor)
  on conflict (client_id) do update
    set meta_access_token = excluded.meta_access_token, updated_at = excluded.updated_at, updated_by = excluded.updated_by;
  insert into private.client_secret_access_log (client_id, actor_id, action) values (p_client_id, actor, 'updated');
  return 'stored';
end;
$$;
revoke all on function public.store_client_meta_token_from_slack(text, text, text) from public, anon, authenticated;
grant execute on function public.store_client_meta_token_from_slack(text, text, text) to service_role;
