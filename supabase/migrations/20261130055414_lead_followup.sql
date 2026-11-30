-- Speed to lead: who was called and who wasn't. Filled by the ghl-lead-followup Edge Function
-- every 30 minutes from each client's GHL conversations (last 72 hours of leads).
create table if not exists public.client_lead_followups (
  client_id text not null references public.clients(id) on delete cascade,
  contact_id text not null,
  lead_name text not null default '',
  lead_created_at timestamptz not null,
  first_call_at timestamptz,
  first_sms_at timestamptz,
  calls_out integer not null default 0,
  calls_answered integer not null default 0,
  replied boolean not null default false,
  alerted_at timestamptz,
  checked_at timestamptz not null default now(),
  primary key (client_id, contact_id)
);
create index if not exists client_lead_followups_created_idx on public.client_lead_followups (client_id, lead_created_at desc);
alter table public.client_lead_followups enable row level security;
drop policy if exists "Staff read lead follow-ups" on public.client_lead_followups;
create policy "Staff read lead follow-ups" on public.client_lead_followups for select to authenticated using (true);
revoke all on public.client_lead_followups from anon;
revoke insert, update, delete on public.client_lead_followups from authenticated;

-- Last result per client (e.g. the GHL token is missing the conversations scope).
create table if not exists public.client_followup_sync_status (
  client_id text primary key references public.clients(id) on delete cascade,
  ok boolean not null default false,
  error text not null default '',
  leads integer not null default 0,
  checked_at timestamptz not null default now()
);
alter table public.client_followup_sync_status enable row level security;
drop policy if exists "Staff read follow-up status" on public.client_followup_sync_status;
create policy "Staff read follow-up status" on public.client_followup_sync_status for select to authenticated using (true);
revoke all on public.client_followup_sync_status from anon;
revoke insert, update, delete on public.client_followup_sync_status from authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'ghl-lead-followup-sync') then
    perform cron.unschedule('ghl-lead-followup-sync');
  end if;
  perform cron.schedule('ghl-lead-followup-sync', '20,50 * * * *',
    $cmd$select private.run_tp_ops_function('ghl-lead-followup', '{"task":"sync"}'::jsonb);$cmd$);
end;
$$;
