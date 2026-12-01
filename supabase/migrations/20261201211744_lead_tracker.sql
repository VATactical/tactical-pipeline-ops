-- Lead tracker (Ads → Leads): every lead from the client channels with a status the team can see and change.
--   new          ✗  nobody has contacted the lead yet
--   in_progress  —  called or texted (GHL) or someone replied in the lead's Slack thread, no appointment yet
--   done         ✓  appointment booked (LeadConnector notice with the lead's name/phone) or marked done
-- The status is worked out from GHL and Slack; anyone who can edit clients can set it by hand.

alter table public.lead_coach
  add column if not exists email text not null default '',
  add column if not exists contacted_at timestamptz,
  add column if not exists appointment_at timestamptz,
  add column if not exists manual_status text not null default '',
  add column if not exists status_by uuid references public.profiles(id) on delete set null,
  add column if not exists status_at timestamptz;
alter table public.lead_coach drop constraint if exists lead_coach_manual_status_check;
alter table public.lead_coach add constraint lead_coach_manual_status_check check (manual_status in ('', 'new', 'in_progress', 'done'));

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
      where f.client_id = l.client_id and l.lead_name <> ''
        and lower(regexp_replace(f.lead_name, '\s+', ' ', 'g')) = lower(regexp_replace(l.lead_name, '\s+', ' ', 'g'))
        and f.lead_created_at between l.posted_at - interval '2 hours' and l.posted_at + interval '2 hours'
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
    'https://tacticalpipel-cck5989.slack.com/archives/' || b.channel_id || '/p' || replace(b.message_ts, '.', ''),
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

create or replace function public.set_lead_status(p_channel text, p_ts text, p_status text)
returns text
language plpgsql security definer set search_path = '' as $$
begin
  if not (select private.has_permission('clients_edit')) then
    raise exception 'No tienes permiso para editar clientes.';
  end if;
  if coalesce(p_status, '') not in ('', 'new', 'in_progress', 'done') then
    raise exception 'Estado no válido.';
  end if;
  update public.lead_coach set manual_status = coalesce(p_status, ''), status_by = auth.uid(), status_at = now()
  where channel_id = p_channel and message_ts = p_ts;
  if not found then raise exception 'El lead no existe.'; end if;
  return coalesce(p_status, '');
end;
$$;
revoke all on function public.set_lead_status(text, text, text) from public, anon;
grant execute on function public.set_lead_status(text, text, text) to authenticated;
