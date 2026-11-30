-- The client report draft moves to Fridays at 9 AM New York and covers the last 7 full days
-- (Friday to Thursday), compared with the 7 days before. The internal ad check stays on Mondays.
create or replace function private.draft_weekly_client_reports(p_force boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ny timestamp := now() at time zone 'America/New_York';
  week_end date := ny::date - 1;                           -- yesterday (Thursday)
  week_start date := week_end - 6;                         -- the Friday before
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
  if not p_force and (extract(isodow from ny) <> 5 or extract(hour from ny) <> 9) then
    return jsonb_build_object('skipped', 'not Friday 9 AM New York');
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
      when prev_leads > 0 and leads >= prev_leads * 1.2 then format('Lead flow is up %s%% compared with the week before.', round((leads - prev_leads) * 100.0 / prev_leads))
      when prev_leads > 0 and leads <= prev_leads * 0.8 then format('Leads were down %s%% from the week before; we are testing new ads to bring volume back.', round((prev_leads - leads) * 100.0 / prev_leads))
      when appts > 0 and coalesce(spend, 0) > 0 then format('Each booked appointment cost about $%s this week.', to_char(spend / appts, 'FM999990'))
      else 'Results held steady compared with the week before.'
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
revoke all on function private.draft_weekly_client_reports(boolean) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'client-weekly-report-drafts') then
    perform cron.unschedule('client-weekly-report-drafts');
  end if;
  perform cron.schedule('client-weekly-report-drafts', '53 * * * 5', 'select private.draft_weekly_client_reports();');
end;
$$;
