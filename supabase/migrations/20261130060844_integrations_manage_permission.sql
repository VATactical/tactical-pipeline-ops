-- "Administrar integraciones (tokens e IDs)": lets the people who set up integrations save or
-- replace a client's GHL Private Integration Token and Meta access token without being Superadmin.
-- Write-only: revealing a token still needs sensitive_credentials_view. Every save stays in
-- private.client_secret_access_log.
-- On for Dirección, GHL / Tecnología y Automatizaciones and Onboarding (CSM); other departments can
-- turn it on later. Profiles pick it up through their department roles.
create or replace function private.can_manage_integrations()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select p.active and (p.role = 'superadmin' or coalesce((p.permissions ->> 'integrations_manage')::boolean, false))
    from public.profiles p where p.id = (select auth.uid())
  ), false)
$$;
revoke all on function private.can_manage_integrations() from public, anon;
grant execute on function private.can_manage_integrations() to authenticated;

create or replace function public.save_client_ghl_token(p_client_id text, p_token text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not private.can_manage_integrations() then
    raise exception 'You do not have permission to manage integrations';
  end if;

  insert into private.client_secrets (client_id, ghl_private_token, updated_at, updated_by)
  values (p_client_id, btrim(coalesce(p_token, '')), now(), (select auth.uid()))
  on conflict (client_id) do update
  set ghl_private_token = excluded.ghl_private_token,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by;

  insert into private.client_secret_access_log (client_id, actor_id, action)
  values (p_client_id, (select auth.uid()), 'updated');
end;
$$;

create or replace function public.save_client_meta_token(p_client_id text, p_token text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not private.can_manage_integrations() then
    raise exception 'You do not have permission to manage integrations';
  end if;

  if nullif(btrim(p_token), '') is null then
    raise exception 'Access token cannot be empty';
  end if;

  insert into private.client_secrets (client_id, meta_access_token, updated_at, updated_by)
  values (p_client_id, btrim(p_token), now(), (select auth.uid()))
  on conflict (client_id) do update
  set meta_access_token = excluded.meta_access_token,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by;

  insert into private.client_secret_access_log (client_id, actor_id, action)
  values (p_client_id, (select auth.uid()), 'updated');
end;
$$;

update public.departments
set permissions = permissions || jsonb_build_object('integrations_manage', id in ('direction', 'ghl_tech_automation', 'onboarding_csm'));

do $$
declare member record;
begin
  for member in select distinct profile_id from public.profile_department_roles loop
    perform private.sync_profile_department_permissions(member.profile_id);
  end loop;
end;
$$;
