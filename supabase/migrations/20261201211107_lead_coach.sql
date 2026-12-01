-- Lead coach: a suggested message for the client on every new lead, and a follow-up when the lead
-- has no appointment after 2 hours (edge function lead-coach, every 5 minutes).
create table if not exists public.lead_coach (
  channel_id text not null,
  message_ts text not null,
  client_id text references public.clients(id) on delete cascade,
  posted_at timestamptz not null,
  lead_name text not null default '',
  lead_phone text not null default '',
  service text not null default '',
  budget text not null default '',
  timeline text not null default '',
  skipped text not null default '',
  drafted_at timestamptz,
  followed_up_at timestamptz,
  handled_at timestamptz,
  primary key (channel_id, message_ts)
);
create index if not exists lead_coach_posted_at on public.lead_coach (posted_at desc);
alter table public.lead_coach enable row level security;
drop policy if exists "team reads lead coach" on public.lead_coach;
create policy "team reads lead coach" on public.lead_coach for select to authenticated using (true);

select cron.schedule('lead-coach', '*/5 * * * *', $c$select private.run_tp_ops_function('lead-coach', '{}'::jsonb);$c$);
