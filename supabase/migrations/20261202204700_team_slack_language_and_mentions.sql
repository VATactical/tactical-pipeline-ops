-- Language TP OPS uses when it writes to a team member in Slack (independent of the app language).
-- A Slack note that mentions several people is in Spanish only when all of them read Spanish, otherwise English.
alter table public.profiles add column if not exists slack_language text not null default 'en';
alter table public.profiles drop constraint if exists profiles_slack_language_check;
alter table public.profiles add constraint profiles_slack_language_check check (slack_language in ('en', 'es'));
update public.profiles set slack_language = 'es' where active and deleted_at is null and lower(btrim(full_name)) = 'diego';

-- Slack mentions of the active members of some departments and the language for a note to them:
-- { "mentions": "<@U1> <@U2>", "language": "es" | "en" }.
create or replace function public.team_slack_mentions(p_departments text[])
returns jsonb
language sql stable security definer set search_path = '' as $$
  with members as (
    select distinct p.id, private.slack_user_of(p.id) slack_id, p.slack_language
    from public.profiles p
    join public.profile_department_roles pdr on pdr.profile_id = p.id
    join public.department_roles dr on dr.id = pdr.department_role_id
    where p.active and p.deleted_at is null and dr.department_id = any(p_departments)
      and private.slack_user_of(p.id) is not null
  )
  select jsonb_build_object(
    'mentions', coalesce((select string_agg('<@' || slack_id || '>', ' ' order by slack_id) from members), ''),
    'language', case when exists (select 1 from members) and not exists (select 1 from members where slack_language <> 'es') then 'es' else 'en' end)
$$;
revoke all on function public.team_slack_mentions(text[]) from public, anon, authenticated;
grant execute on function public.team_slack_mentions(text[]) to service_role;

-- Slack language of a member by Slack user id (for replies to whoever wrote the message).
create or replace function public.slack_language_of(p_slack_user text)
returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select p.slack_language from public.profiles p
    where p.active and p.deleted_at is null and coalesce(p.slack_contact, '') ~ ('(^|[^A-Z0-9])' || p_slack_user || '([^A-Z0-9]|$)') limit 1), 'en')
$$;
revoke all on function public.slack_language_of(text) from public, anon, authenticated;
grant execute on function public.slack_language_of(text) to service_role;
