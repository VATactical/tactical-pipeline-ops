-- Appointment notices (LeadConnector "appointment booked") the lead coach already answered with a
-- suggested message for the client, so each one gets a single message.
create table if not exists public.lead_coach_appointments (
  channel_id text not null,
  message_ts text not null,
  client_id text references public.clients(id) on delete cascade,
  posted_at timestamptz not null,
  lead_name text not null default '',
  lead_phone text not null default '',
  appointment_when text not null default '',
  drafted_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (channel_id, message_ts)
);
alter table public.lead_coach_appointments enable row level security;
revoke all on public.lead_coach_appointments from anon, authenticated;
