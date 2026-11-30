-- Weekly hook rate digest: every Monday at 9 AM New York, one message in #client-ops with each
-- client's last 7 days in Meta (hook rate, CTR, CPM, CPL), where its funnel breaks and its best and
-- worst ad. Same benchmarks and order as the TP OPS page (src/services/hookRateService.js).
alter table public.slack_outbox drop constraint if exists slack_outbox_kind_check;
alter table public.slack_outbox add constraint slack_outbox_kind_check check (kind in (
  'ticket_status', 'ticket_update', 'client_status', 'client_stage', 'client_comment',
  'dm_ticket_assigned', 'dm_task_assigned', 'dm_eod_reminder', 'dm_eod_hours', 'dm_notice',
  'onboarding_new', 'lead_alert', 'client_report_draft', 'meta_check', 'meta_payment', 'onboarding_call',
  'hook_rate_digest'));

create or replace function private.post_weekly_hook_rate_digest(p_force boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ny timestamp := now() at time zone 'America/New_York';
  r record;
  lines text[] := '{}';
  diagnosis text;
  icon text;
  best text;
  worst text;
  fmt_pct constant text := 'FM990.0';
begin
  if not p_force and (extract(isodow from ny) <> 1 or extract(hour from ny) <> 9) then
    return jsonb_build_object('skipped', 'not Monday 9 AM New York');
  end if;

  for r in
    with ads as (
      select v.*, c.code, c.business_name
      from public.client_ad_hook_rate_7d v
      join public.clients c on c.id = v.client_id and not c.archived
    ), totals as (
      select client_id, code, business_name,
        sum(impressions) impressions,
        sum(impressions) filter (where is_video) video_impressions,
        sum(video_3s_views)::numeric / nullif(sum(impressions) filter (where is_video), 0) hook_rate,
        sum(link_clicks)::numeric / nullif(sum(impressions), 0) ctr,
        sum(spend) * 1000 / nullif(sum(impressions), 0) cpm,
        sum(spend) spend,
        sum(meta_leads) leads,
        sum(spend) / nullif(sum(meta_leads), 0) cpl
      from ads group by client_id, code, business_name
    )
    select t.*, g.leads ghl_leads, g.appointments_booked ghl_appts,
      g.appointments_booked::numeric / nullif(g.leads, 0) appt_rate
    from totals t
    left join lateral (
      select leads, appointments_booked from public.client_ghl_metrics m
      where m.client_id = t.client_id order by period_start desc limit 1
    ) g on true
    order by t.spend desc
  loop
    -- Same order as the page: ad → offer → audience → form/landing → follow-up.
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

    -- Best and worst video by hook rate, only ads with enough impressions to judge.
    select format('"%s" %s%%', private.slack_escape(left(ad_name, 60)), to_char(hook_rate * 100, fmt_pct)) into best
    from public.client_ad_hook_rate_7d where client_id = r.client_id and is_video and impressions >= 500
    order by hook_rate desc nulls last limit 1;
    select format('"%s" %s%%', private.slack_escape(left(ad_name, 60)), to_char(hook_rate * 100, fmt_pct)) into worst
    from public.client_ad_hook_rate_7d where client_id = r.client_id and is_video and impressions >= 500
      and (select count(*) from public.client_ad_hook_rate_7d x where x.client_id = r.client_id and x.is_video and x.impressions >= 500) > 1
    order by hook_rate asc nulls last limit 1;

    lines := lines || (format('%s *%s %s* · $%s · hook %s · CTR %s · CPM %s · CPL %s%s',
        icon, r.code, private.slack_escape(r.business_name), to_char(r.spend, 'FM999990'),
        coalesce(to_char(r.hook_rate * 100, fmt_pct) || '%', '—'),
        coalesce(to_char(r.ctr * 100, 'FM990.00') || '%', '—'),
        coalesce('$' || to_char(r.cpm, 'FM99990'), '—'),
        coalesce('$' || to_char(r.cpl, 'FM99990'), '—'),
        case when r.ghl_leads > 0 then format(' · %s/%s leads → appt (GHL)', r.ghl_appts, r.ghl_leads) else '' end)
      || E'\n      ' || diagnosis
      -- Follow-up is a separate leak: flag it even when an earlier step is the main problem.
      || case when coalesce(r.ghl_leads, 0) >= 3 and r.appt_rate < 0.30 and diagnosis not like 'Follow-up%'
           then format(' · also follow-up: only %s%% of GHL leads booked', to_char(r.appt_rate * 100, 'FM990')) else '' end
      || case when best is not null then E'\n      Best: ' || best || coalesce(' · Worst: ' || worst, '') else '' end);
  end loop;

  if array_length(lines, 1) is null then return jsonb_build_object('clients', 0); end if;

  insert into public.slack_outbox (kind, channel_id, body, dedupe_key)
  values ('hook_rate_digest', 'C0C0RE8LRM1',
    ':bar_chart: *Weekly hook rate* · last 7 days in Meta · ' || to_char(ny, 'Mon DD') || E'\n'
    || array_to_string(lines, E'\n')
    || E'\nHook = 3-second views ÷ impressions (green 30%+, red under 20%). '
    || '<' || private.tp_ops_app_url() || '/hook-rate|Open the tracker in TP OPS>',
    'hook_rate_digest:' || ny::date)
  on conflict (dedupe_key) where dedupe_key is not null do nothing;
  return jsonb_build_object('clients', array_length(lines, 1));
end;
$$;
revoke all on function private.post_weekly_hook_rate_digest(boolean) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'client-hook-rate-digest') then
    perform cron.unschedule('client-hook-rate-digest');
  end if;
  perform cron.schedule('client-hook-rate-digest', '57 * * * 1', 'select private.post_weekly_hook_rate_digest();');
end;
$$;
