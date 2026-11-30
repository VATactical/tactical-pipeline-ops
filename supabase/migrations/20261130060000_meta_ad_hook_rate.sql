-- Hook rate tracker: Meta delivery metrics per ad and per day, filled by client-pulse (task "meta")
-- with the same portfolio token as client_meta_daily. The view summarizes the last 7 days per ad.
--   hook rate = 3-second video views / impressions   (does the first 3 seconds stop the scroll?)
--   hold rate = ThruPlays / impressions              (do people keep watching?)
--   CTR       = link clicks / impressions
create table if not exists public.client_meta_ad_daily (
  client_id text not null references public.clients(id) on delete cascade,
  ad_id text not null,
  day date not null,
  ad_name text not null default '',
  adset_name text not null default '',
  campaign_name text not null default '',
  effective_status text not null default '',
  impressions integer not null default 0,
  video_3s_views integer not null default 0,
  thruplays integer not null default 0,
  link_clicks integer not null default 0,
  spend numeric not null default 0,
  meta_leads integer not null default 0,
  synced_at timestamptz not null default now(),
  primary key (ad_id, day)
);
create index if not exists client_meta_ad_daily_client_day_idx on public.client_meta_ad_daily (client_id, day desc);
alter table public.client_meta_ad_daily enable row level security;
drop policy if exists "Staff read Meta ad daily" on public.client_meta_ad_daily;
create policy "Staff read Meta ad daily" on public.client_meta_ad_daily for select to authenticated using (true);
revoke all on public.client_meta_ad_daily from anon;
revoke insert, update, delete on public.client_meta_ad_daily from authenticated;

-- Last 7 days (New York calendar) per ad. security_invoker keeps the table's RLS.
create or replace view public.client_ad_hook_rate_7d with (security_invoker = true) as
select
  d.client_id,
  d.ad_id,
  (array_agg(d.ad_name order by d.day desc))[1] as ad_name,
  (array_agg(d.adset_name order by d.day desc))[1] as adset_name,
  (array_agg(d.campaign_name order by d.day desc))[1] as campaign_name,
  (array_agg(d.effective_status order by d.day desc))[1] as effective_status,
  min(d.day) as first_day,
  max(d.day) as last_day,
  sum(d.impressions)::bigint as impressions,
  sum(d.video_3s_views)::bigint as video_3s_views,
  sum(d.thruplays)::bigint as thruplays,
  sum(d.link_clicks)::bigint as link_clicks,
  sum(d.spend) as spend,
  sum(d.meta_leads)::bigint as meta_leads,
  (sum(d.video_3s_views) > 0 or sum(d.thruplays) > 0) as is_video,
  case when sum(d.video_3s_views) > 0 then round(sum(d.video_3s_views)::numeric / nullif(sum(d.impressions), 0), 4) end as hook_rate,
  case when sum(d.thruplays) > 0 then round(sum(d.thruplays)::numeric / nullif(sum(d.impressions), 0), 4) end as hold_rate,
  round(sum(d.link_clicks)::numeric / nullif(sum(d.impressions), 0), 4) as ctr,
  round(sum(d.spend) * 1000 / nullif(sum(d.impressions), 0), 2) as cpm,
  round(sum(d.spend) / nullif(sum(d.meta_leads), 0), 2) as cpl,
  max(d.synced_at) as synced_at
from public.client_meta_ad_daily d
where d.day >= (now() at time zone 'America/New_York')::date - 6
group by d.client_id, d.ad_id
having sum(d.impressions) > 0;

revoke all on public.client_ad_hook_rate_7d from anon;
grant select on public.client_ad_hook_rate_7d to authenticated;
