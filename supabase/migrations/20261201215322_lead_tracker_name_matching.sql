-- GHL shortens names ("Nish R.") while the LeadConnector notice has the full name ("Nish Rana"):
-- match leads by first name + last initial, same client, within 12 hours.
--   * a Slack lead picks up its GHL calls/SMS/replies with that rule;
--   * a GHL-only lead is hidden when the same lead is already there from Slack;
--   * the same GHL lead twice (two contacts) is shown once.
create or replace function private.lead_name_key(p_name text)
returns text language sql immutable set search_path = '' as $$
  select nullif(trim(lower(split_part(n, ' ', 1) || ' ' || left(split_part(n, ' ', 2), 1))), '')
  from (select trim(regexp_replace(regexp_replace(coalesce(p_name, ''), '[^[:alpha:][:space:]]', '', 'g'), '\s+', ' ', 'g')) as n) x
$$;

create or replace function public.lead_tracker(p_days int default 30)
returns table (
  channel_id text, message_ts text, client_id text, client_code text, business_name text, posted_at timestamptz,
  lead_name text, lead_phone text, email text, service text, budget text, timeline text,
  status text, auto_status text, manual_status text, status_by_name text, status_at timestamptz,
  first_call_at timestamptz, first_sms_at timestamptz, calls_out int, calls_answered int, ghl_replied boolean,
  appointment_at timestamptz, slack_url text, is_test boolean
)
language sql stable security definer set search_path = '' as $$
  with leads as (
    select l.*, private.lead_name_key(l.lead_name) as name_key
    from public.lead_coach l
    where l.posted_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 120)))
      and exists (select 1 from public.profiles p where p.id = auth.uid() and p.active)
  ),
  kept as (
    select l.* from leads l
    where l.channel_id <> 'ghl'
      or l.name_key is null
      or not exists (
        select 1 from leads o
        where o.client_id = l.client_id and o.name_key = l.name_key
          and abs(extract(epoch from o.posted_at - l.posted_at)) < 12 * 3600
          and (o.channel_id <> 'ghl' or (o.posted_at, o.message_ts) < (l.posted_at, l.message_ts)))
  ),
  base as (
    select l.*, c.code, c.business_name as client_name,
      f.first_call_at, f.first_sms_at, f.calls_out, f.calls_answered, f.replied as ghl_replied
    from kept l
    join public.clients c on c.id = l.client_id
    left join lateral (
      select * from public.client_lead_followups f
      where f.client_id = l.client_id
        and ((l.channel_id = 'ghl' and f.contact_id = l.message_ts)
          or (l.name_key is not null and private.lead_name_key(f.lead_name) = l.name_key
            and f.lead_created_at between l.posted_at - interval '12 hours' and l.posted_at + interval '12 hours'))
      order by (l.channel_id = 'ghl' and f.contact_id = l.message_ts) desc, abs(extract(epoch from f.lead_created_at - l.posted_at)) limit 1
    ) f on true
  )
  select b.channel_id, b.message_ts, b.client_id, b.code, b.client_name, b.posted_at,
    b.lead_name, b.lead_phone, b.email, b.service, b.budget, b.timeline,
    coalesce(nullif(b.manual_status, ''), auto.status), auto.status, b.manual_status,
    (select full_name from public.profiles where id = b.status_by), b.status_at,
    b.first_call_at, b.first_sms_at, b.calls_out, b.calls_answered, b.ghl_replied,
    b.appointment_at,
    case when b.channel_id = 'ghl' then ''
      else 'https://tacticalpipel-cck5989.slack.com/archives/' || b.channel_id || '/p' || replace(b.message_ts, '.', '') end,
    b.skipped <> ''
  from base b
  cross join lateral (select case
    when b.appointment_at is not null then 'done'
    when b.first_call_at is not null or b.first_sms_at is not null or b.contacted_at is not null or coalesce(b.ghl_replied, false) then 'in_progress'
    else 'new' end as status) auto
  order by b.code, b.posted_at desc
$$;
revoke all on function public.lead_tracker(int) from public, anon;
grant execute on function public.lead_tracker(int) to authenticated;
