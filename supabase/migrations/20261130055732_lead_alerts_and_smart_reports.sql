-- 1) "Lead not called yet" alerts in each client channel (from client_lead_followups).
-- 2) The Monday hook rate summary goes to each client channel instead of #client-ops, and now
--    includes speed to lead.
-- 3) The Monday client report draft gets smarter: cost per appointment, week-over-week change,
--    best ad and who still needs a call.
alter table public.slack_outbox drop constraint if exists slack_outbox_kind_check;
alter table public.slack_outbox add constraint slack_outbox_kind_check check (kind in (
  'ticket_status', 'ticket_update', 'client_status', 'client_stage', 'client_comment',
  'dm_ticket_assigned', 'dm_task_assigned', 'dm_eod_reminder', 'dm_eod_hours', 'dm_notice',
  'onboarding_new', 'lead_alert', 'client_report_draft', 'meta_check', 'meta_payment', 'onboarding_call',
  'hook_rate_digest', 'lead_not_called'));

-- "2h 15m" / "1d 3h"
create or replace function private.format_age(p_interval interval)
returns text language sql immutable set search_path = '' as $$
  select case
    when extract(epoch from p_interval) >= 86400 then format('%sd %sh', floor(extract(epoch from p_interval) / 86400)::int, floor(extract(epoch from p_interval) / 3600)::int % 24)
    when extract(epoch from p_interval) >= 3600 then format('%sh %sm', floor(extract(epoch from p_interval) / 3600)::int, floor(extract(epoch from p_interval) / 60)::int % 60)
    else format('%sm', greatest(floor(extract(epoch from p_interval) / 60)::int, 0))
  end
$$;

-- Speed-to-lead totals for one client over a date range (New York days).
create or replace function private.followup_summary(p_client_id text, p_from date, p_to date)
returns table (tracked int, called int, never_called int, median_minutes numeric, replied int)
language sql stable security definer set search_path = '' as $$
  select count(*)::int,
    count(*) filter (where first_call_at is not null)::int,
    count(*) filter (where first_call_at is null)::int,
    round((percentile_cont(0.5) within group (order by extract(epoch from first_call_at - lead_created_at) / 60)
      filter (where first_call_at is not null))::numeric, 0),
    count(*) filter (where replied)::int
  from public.client_lead_followups
  where client_id = p_client_id
    and (lead_created_at at time zone 'America/New_York')::date between p_from and p_to
$$;

-- Every 30 minutes, 8 AM–9 PM New York: leads older than 60 minutes with no outbound call get one
-- alert in their client channel (leads from the night are alerted at 8 AM).
create or replace function private.alert_uncalled_leads(p_force boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ny timestamp := now() at time zone 'America/New_York';
  c record;
  lines text[];
  posted int := 0;
begin
  if not p_force and (extract(hour from ny) < 8 or extract(hour from ny) >= 21) then
    return jsonb_build_object('skipped', 'outside 8 AM–9 PM New York');
  end if;
  for c in
    select cl.id, cl.code, cl.business_name, substring(cl.slack_channel_link from 'C[A-Z0-9]{8,}') channel
    from public.clients cl
    where not cl.archived and cl.slack_channel_link ~ 'C[A-Z0-9]{8,}'
      and exists (select 1 from public.client_lead_followups f where f.client_id = cl.id
        and f.first_call_at is null and f.alerted_at is null
        and f.lead_created_at < now() - interval '60 minutes' and f.lead_created_at > now() - interval '72 hours'
        and f.checked_at > now() - interval '2 hours')
  loop
    select array_agg(format('• *%s* — came in %s ago · %s%s', private.slack_escape(f.lead_name),
        private.format_age(now() - f.lead_created_at),
        case when f.first_sms_at is not null then 'auto SMS sent' else 'no SMS sent' end,
        case when f.replied then ' · the lead replied, check the conversation' else '' end) order by f.lead_created_at)
      into lines
      from public.client_lead_followups f
      where f.client_id = c.id and f.first_call_at is null and f.alerted_at is null
        and f.lead_created_at < now() - interval '60 minutes' and f.lead_created_at > now() - interval '72 hours'
        and f.checked_at > now() - interval '2 hours';

    insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
    values ('lead_not_called', c.id, c.channel,
      format(':telephone_receiver: *%s not called yet · %s %s*', case when array_length(lines, 1) = 1 then 'Lead' else array_length(lines, 1) || ' leads' end, c.code, private.slack_escape(c.business_name))
      || E'\n' || array_to_string(lines, E'\n')
      || E'\nNo outbound call in GHL yet. Call them now from LeadConnector and remind the contractor: every hour without a call lowers the chance of booking. '
      || '<' || private.tp_ops_app_url() || '/clientes/' || c.id || '|Open in TP OPS>',
      'lead_not_called:' || c.id || ':' || to_char(now(), 'YYYYMMDDHH24MI'))
    on conflict (dedupe_key) where dedupe_key is not null do nothing;

    update public.client_lead_followups f set alerted_at = now()
    where f.client_id = c.id and f.first_call_at is null and f.alerted_at is null
      and f.lead_created_at < now() - interval '60 minutes' and f.lead_created_at > now() - interval '72 hours'
      and f.checked_at > now() - interval '2 hours';
    posted := posted + 1;
  end loop;
  return jsonb_build_object('clients_alerted', posted);
end;
$$;

-- Monday 9 AM New York, one internal message per client channel: hook rate, funnel diagnosis,
-- best/worst ad and speed to lead. Same benchmarks as the TP OPS page (hookRateService.js).
create or replace function private.post_weekly_hook_rate_digest(p_force boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ny timestamp := now() at time zone 'America/New_York';
  r record;
  f record;
  diagnosis text;
  icon text;
  best text;
  worst text;
  speed text;
  posted int := 0;
  fmt_pct constant text := 'FM990.0';
begin
  if not p_force and (extract(isodow from ny) <> 1 or extract(hour from ny) <> 9) then
    return jsonb_build_object('skipped', 'not Monday 9 AM New York');
  end if;

  for r in
    with totals as (
      select v.client_id,
        sum(v.impressions) impressions,
        sum(v.impressions) filter (where v.is_video) video_impressions,
        sum(v.video_3s_views)::numeric / nullif(sum(v.impressions) filter (where v.is_video), 0) hook_rate,
        sum(v.link_clicks)::numeric / nullif(sum(v.impressions), 0) ctr,
        sum(v.spend) * 1000 / nullif(sum(v.impressions), 0) cpm,
        sum(v.spend) spend,
        sum(v.meta_leads) leads,
        sum(v.spend) / nullif(sum(v.meta_leads), 0) cpl
      from public.client_ad_hook_rate_7d v group by v.client_id
    )
    select t.*, c.code, c.business_name, substring(c.slack_channel_link from 'C[A-Z0-9]{8,}') channel,
      g.leads ghl_leads, g.appointments_booked ghl_appts,
      g.appointments_booked::numeric / nullif(g.leads, 0) appt_rate,
      s.ok followup_ok
    from totals t
    join public.clients c on c.id = t.client_id and not c.archived and c.slack_channel_link ~ 'C[A-Z0-9]{8,}'
    left join lateral (
      select leads, appointments_booked from public.client_ghl_metrics m
      where m.client_id = t.client_id order by period_start desc limit 1
    ) g on true
    left join public.client_followup_sync_status s on s.client_id = t.client_id
  loop
    if r.impressions < 500 then diagnosis := 'Little data (under 500 impressions)'; icon := ':white_circle:';
    elsif coalesce(r.video_impressions, 0) >= 500 and r.hook_rate < 0.20 then diagnosis := 'Ad: the hook doesn''t grab — change the first 3 seconds'; icon := ':red_circle:';
    elsif r.ctr < 0.01 then diagnosis := 'Offer or copy: few clicks — test another offer or CTA'; icon := ':red_circle:';
    elsif r.cpm > 90 then diagnosis := 'Audience: expensive CPM — widen the radius or change targeting'; icon := ':red_circle:';
    elsif r.leads = 0 and r.spend >= 60 then diagnosis := 'Form or landing: spend with no leads'; icon := ':red_circle:';
    elsif r.cpl > 60 then diagnosis := 'Form or landing: high CPL — review the form questions or landing'; icon := ':large_yellow_circle:';
    elsif coalesce(r.ghl_leads, 0) >= 3 and r.appt_rate < 0.30 then diagnosis := 'Follow-up: few leads become appointments'; icon := ':large_yellow_circle:';
    elsif r.cpm > 60 then diagnosis := 'Audience: CPM above $60'; icon := ':large_yellow_circle:';
    else diagnosis := 'Healthy funnel — scale the winner and test new hooks'; icon := ':large_green_circle:';
    end if;

    select format('"%s" %s%%', private.slack_escape(left(ad_name, 60)), to_char(hook_rate * 100, fmt_pct)) into best
    from public.client_ad_hook_rate_7d where client_id = r.client_id and is_video and impressions >= 500
    order by hook_rate desc nulls last limit 1;
    worst := null;
    if (select count(*) from public.client_ad_hook_rate_7d x where x.client_id = r.client_id and x.is_video and x.impressions >= 500) > 1 then
      select format('"%s" %s%%', private.slack_escape(left(ad_name, 60)), to_char(hook_rate * 100, fmt_pct)) into worst
      from public.client_ad_hook_rate_7d where client_id = r.client_id and is_video and impressions >= 500
      order by hook_rate asc nulls last limit 1;
    end if;

    select * into f from private.followup_summary(r.client_id, ny::date - 7, ny::date - 1);
    speed := case
      when r.followup_ok is distinct from true then 'Speed to lead: not available yet (the GHL token needs the conversations scope)'
      when coalesce(f.tracked, 0) = 0 then 'Speed to lead: no leads tracked this week'
      else format('Speed to lead: %s of %s leads called%s%s', f.called, f.tracked,
        case when f.median_minutes is not null then ' · median first call ' || private.format_age(make_interval(mins => f.median_minutes::int)) else '' end,
        case when f.never_called > 0 then format(' · :warning: %s never called', f.never_called) else '' end)
    end;

    insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
    values ('hook_rate_digest', r.client_id, r.channel,
      format('%s *Weekly ad check · %s %s* (last 7 days in Meta)', icon, r.code, private.slack_escape(r.business_name))
      || E'\n' || format('$%s spent · hook %s · CTR %s · CPM %s · %s leads · CPL %s%s',
        to_char(r.spend, 'FM999990'),
        coalesce(to_char(r.hook_rate * 100, fmt_pct) || '%', '—'),
        coalesce(to_char(r.ctr * 100, 'FM990.00') || '%', '—'),
        coalesce('$' || to_char(r.cpm, 'FM99990'), '—'),
        r.leads,
        coalesce('$' || to_char(r.cpl, 'FM99990'), '—'),
        case when r.ghl_leads > 0 then format(' · GHL cycle: %s of %s leads booked', r.ghl_appts, r.ghl_leads) else '' end)
      || E'\n*Diagnosis:* ' || diagnosis
      || case when coalesce(r.ghl_leads, 0) >= 3 and r.appt_rate < 0.30 and diagnosis not like 'Follow-up%'
           then format(' · also follow-up: only %s%% of GHL leads booked', to_char(r.appt_rate * 100, 'FM990')) else '' end
      || E'\n' || speed
      || case when best is not null then E'\nBest hook: ' || best || coalesce(' · Worst: ' || worst, '') else '' end
      || E'\n<' || private.tp_ops_app_url() || '/hook-rate|Hook rate tracker in TP OPS>',
      'hook_rate_digest:' || r.client_id || ':' || ny::date)
    on conflict (dedupe_key) where dedupe_key is not null do nothing;
    if found then posted := posted + 1; end if;
  end loop;
  return jsonb_build_object('clients', posted);
end;
$$;

-- Smarter Monday client report draft (posted in the client channel for the account owner).
create or replace function private.draft_weekly_client_reports(p_force boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ny timestamp := now() at time zone 'America/New_York';
  week_end date := date_trunc('week', ny)::date - 1;      -- last Sunday
  week_start date := week_end - 6;                         -- last Monday
  c record;
  f record;
  leads int; appts int; prev_leads int; prev_appts int; spend numeric; prev_spend numeric;
  best_ad text; best_leads int;
  first_name text;
  channel text;
  client_text text;
  highlight text;
  drafted int := 0;
begin
  if not p_force and (extract(isodow from ny) <> 1 or extract(hour from ny) <> 9) then
    return jsonb_build_object('skipped', 'not Monday 9 AM New York');
  end if;
  for c in
    select cl.*, s.ok followup_ok from public.clients cl
    left join public.client_followup_sync_status s on s.client_id = cl.id
    where not cl.archived and cl.status in ('ADS LIVE', 'ADS PAUSED', 'CRUISE CONTROL') and cl.slack_channel_link ~ 'C[A-Z0-9]{8,}'
  loop
    channel := substring(c.slack_channel_link from 'C[A-Z0-9]{8,}');
    select count(*) filter (where kind = 'lead' and (posted_at at time zone 'America/New_York')::date between week_start and week_end),
           count(*) filter (where kind = 'appointment' and (posted_at at time zone 'America/New_York')::date between week_start and week_end),
           count(*) filter (where kind = 'lead' and (posted_at at time zone 'America/New_York')::date between week_start - 7 and week_end - 7),
           count(*) filter (where kind = 'appointment' and (posted_at at time zone 'America/New_York')::date between week_start - 7 and week_end - 7)
      into leads, appts, prev_leads, prev_appts
      from public.client_lead_notices where client_id = c.id;
    select sum(d.spend) filter (where d.day between week_start and week_end),
           sum(d.spend) filter (where d.day between week_start - 7 and week_end - 7)
      into spend, prev_spend
      from public.client_meta_daily d where d.client_id = c.id and d.day between week_start - 7 and week_end;
    -- Best ad of the week by leads (then by spend), from the per-ad metrics.
    select max(a.ad_name), sum(a.meta_leads) into best_ad, best_leads
      from public.client_meta_ad_daily a where a.client_id = c.id and a.day between week_start and week_end
      group by a.ad_id having sum(a.meta_leads) > 0 order by sum(a.meta_leads) desc, sum(a.spend) asc limit 1;
    select * into f from private.followup_summary(c.id, week_start, week_end);
    first_name := coalesce(nullif(split_part(trim(coalesce(c.owner_name, '')), ' ', 1), ''), 'there');

    highlight := case
      when c.status = 'ADS PAUSED' then 'Your ads are currently paused. [Add the reason and the plan to restart.]'
      when leads = 0 then 'It was a slow week for leads and we are already adjusting the campaign. [Add what changed.]'
      when prev_leads > 0 and leads >= prev_leads * 1.2 then format('Lead flow is up %s%% compared with last week.', round((leads - prev_leads) * 100.0 / prev_leads))
      when prev_leads > 0 and leads <= prev_leads * 0.8 then format('Leads were down %s%% from last week; we are testing new ads to bring volume back.', round((prev_leads - leads) * 100.0 / prev_leads))
      when appts > 0 and coalesce(spend, 0) > 0 then format('Each booked appointment cost about $%s this week.', to_char(spend / appts, 'FM999990'))
      else 'Results held steady compared with last week.'
    end;

    client_text := format('Hi %s! Here''s your weekly update for %s – %s:', first_name, to_char(week_start, 'Mon DD'), to_char(week_end, 'Mon DD'))
      || E'\n' || format('• New leads: %s (previous week: %s)', leads, prev_leads)
      || E'\n' || format('• Appointments booked: %s (previous week: %s)', appts, prev_appts)
      || case when coalesce(spend, 0) > 0 then E'\n' || format('• Ad spend: $%s', to_char(spend, 'FM999990.00'))
           || case when leads > 0 then format(' · about $%s per lead', to_char(spend / leads, 'FM999990.00')) else '' end
           || case when appts > 0 then format(' · about $%s per appointment', to_char(spend / appts, 'FM999990.00')) else '' end
         else '' end
      || case when best_ad is not null then E'\n' || format('• Best ad this week: "%s" (%s leads)', private.slack_escape(left(best_ad, 60)), best_leads) else '' end
      || case when c.followup_ok and coalesce(f.tracked, 0) > 0 then E'\n' || format('• Follow-up: %s of %s leads were called%s.', f.called, f.tracked,
             case when f.median_minutes is not null then ', usually within ' || private.format_age(make_interval(mins => f.median_minutes::int)) else '' end)
           || case when f.never_called > 0 then format(' %s still need a call; calling within the first hour makes booking much more likely.', f.never_called) else '' end
         else '' end
      || E'\n' || highlight
      || E'\n' || 'Next week: [add next steps]'
      || E'\n' || 'Any questions, just reply here!';

    insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
    values ('client_report_draft', c.id, channel,
      format(':memo: *Weekly report draft · %s %s* (%s – %s)', c.code, private.slack_escape(c.business_name), to_char(week_start, 'Mon DD'), to_char(week_end, 'Mon DD'))
      || E'\nFor the account owner: complete the [brackets], then send it to the client. The client is not in this channel.'
      || E'\n```' || replace(client_text, '```', '') || '```'
      || E'\n_Leads and appointments come from the GHL alerts in this channel; spend and best ad from Meta; follow-up from GHL conversations._',
      'report_draft:' || c.id || ':' || week_start)
    on conflict (dedupe_key) where dedupe_key is not null do nothing;
    if found then drafted := drafted + 1; end if;
  end loop;
  return jsonb_build_object('drafted', drafted, 'week_start', week_start, 'week_end', week_end);
end;
$$;

revoke all on function private.format_age(interval) from public, anon, authenticated;
revoke all on function private.followup_summary(text, date, date) from public, anon, authenticated;
revoke all on function private.alert_uncalled_leads(boolean) from public, anon, authenticated;
revoke all on function private.post_weekly_hook_rate_digest(boolean) from public, anon, authenticated;
revoke all on function private.draft_weekly_client_reports(boolean) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'client-lead-not-called') then
    perform cron.unschedule('client-lead-not-called');
  end if;
  perform cron.schedule('client-lead-not-called', '25,55 * * * *', 'select private.alert_uncalled_leads();');
end;
$$;
