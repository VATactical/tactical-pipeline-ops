-- Individual permission overrides: a person can get (or lose) one permission on top of what their
-- department roles grant. Kept in profiles.permission_overrides and merged last by
-- private.sync_profile_department_permissions, so a department resync no longer erases them.
-- Users cannot edit this column themselves (no column grant to authenticated).
alter table public.profiles add column if not exists permission_overrides jsonb not null default '{}'::jsonb;
comment on column public.profiles.permission_overrides is
  'Per-person permission grants/denials merged over the department permissions (e.g. {"media_buyer_view": true}).';
revoke update (permission_overrides) on public.profiles from authenticated, anon;

create or replace function private.sync_profile_department_permissions(p_profile_id uuid)
returns void language plpgsql security definer set search_path = '' as $function$
declare
  v_role text;
  v_permissions jsonb;
begin
  select case
    when bool_or(d.legacy_app_role = 'superadmin') then 'superadmin'
    when bool_or(d.legacy_app_role = 'automation_funnels') then 'automation_funnels'
    when bool_or(d.legacy_app_role = 'user_admin') then 'user_admin'
    else 'onboarding_media'
  end
  into v_role
  from public.profile_department_roles pdr
  join public.department_roles dr on dr.id = pdr.department_role_id
  join public.departments d on d.id = dr.department_id
  where pdr.profile_id = p_profile_id;

  select coalesce(jsonb_object_agg(permission_name, granted), '{}'::jsonb)
  into v_permissions
  from (
    select permission.key as permission_name, bool_or(permission.value::boolean) as granted
    from public.profile_department_roles pdr
    join public.department_roles dr on dr.id = pdr.department_role_id
    join public.departments d on d.id = dr.department_id
    cross join lateral jsonb_each_text(d.permissions) as permission(key, value)
    where pdr.profile_id = p_profile_id
    group by permission.key
  ) as permission_union;

  update public.profiles
     set role = coalesce(v_role, 'onboarding_media'),
         permissions = coalesce(v_permissions, '{}'::jsonb) || coalesce(permission_overrides, '{}'::jsonb)
   where id = p_profile_id;
end;
$function$;
