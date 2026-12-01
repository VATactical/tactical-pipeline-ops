-- Leads that only exist in GHL (their notice never reached Slack) are kept with channel_id 'ghl':
-- they have no Slack link.
create or replace function public.lead_tracker(p_days int default 30)
returns table (
  channel_id text, message_ts text, client_id text, client_code text, business_name text, posted_at timestamptz,
  lead_name text, lead_phone text, email text, service text, budget text, timeline text,
  status text, auto_status text, manual_status text, status_by_name text, status_at timestamptz,
  first_call_at timestamptz, first_sms_at timestamptz, calls_out int, calls_answered int, ghl_replied boolean,
  appointment_at timestamptz, slack_url text, is_test boolean
)
language sql stable security definer set search_path = '' as $$
  with base as (
    select l.*, c.code, c.business_name as client_name,
      f.first_call_at, f.first_sms_at, f.calls_out, f.calls_answered, f.replied as ghl_replied
    from public.lead_coach l
    join public.clients c on c.id = l.client_id
    left join lateral (
      select * from public.client_lead_followups f
      where f.client_id = l.client_id
        and ((l.channel_id = 'ghl' and f.contact_id = l.message_ts)
          or (l.lead_name <> ''
            and lower(regexp_replace(f.lead_name, '\s+', ' ', 'g')) = lower(regexp_replace(l.lead_name, '\s+', ' ', 'g'))
            and f.lead_created_at between l.posted_at - interval '2 hours' and l.posted_at + interval '2 hours'))
      order by abs(extract(epoch from f.lead_created_at - l.posted_at)) limit 1
    ) f on true
    where l.posted_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 120)))
      and exists (select 1 from public.profiles p where p.id = auth.uid() and p.active)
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
  order by b.posted_at desc
$$;
revoke all on function public.lead_tracker(int) from public, anon;
grant execute on function public.lead_tracker(int) to authenticated;
