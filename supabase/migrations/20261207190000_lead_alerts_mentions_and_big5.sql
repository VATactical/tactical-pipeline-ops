-- Lead alerts v2
-- 1) "Lead not called yet" mentions the people who call leads (Onboarding/CSM + Operations/CSM).
-- 2) One more reminder when a lead is still not called after 6 hours (and at least 5 hours after the
--    first alert, so a lead from the night does not get both at 8 AM). Nothing after that.
-- 3) New lead watcher (lead-coach, every 5 minutes): table that remembers which new GHL leads were
--    already announced and whether the Big 5 automation fired for them.

alter table public.client_lead_followups add column if not exists reminded_at timestamptz;

create table if not exists public.client_new_lead_alerts (
  client_id text not null references public.clients(id) on delete cascade,
  contact_id text not null,
  lead_name text not null default '',
  lead_created_at timestamptz not null,
  -- LeadConnector notice for this lead in the client channel (TP OPS replied in its thread), if any.
  notice_ts text,
  -- TP OPS' own message: the thread reply, or the channel alert when LeadConnector posted nothing.
  alert_ts text,
  -- true: automatic SMS/call to the lead in GHL; false: none within 10 minutes; null: could not check.
  big5_fired boolean,
  first_auto_at timestamptz,
  decided_at timestamptz not null default now(),
  primary key (client_id, contact_id)
);
create index if not exists client_new_lead_alerts_created_idx on public.client_new_lead_alerts (client_id, lead_created_at desc);
alter table public.client_new_lead_alerts enable row level security;
drop policy if exists "Staff read new lead alerts" on public.client_new_lead_alerts;
create policy "Staff read new lead alerts" on public.client_new_lead_alerts for select to authenticated using (true);
revoke all on public.client_new_lead_alerts from anon;
revoke insert, update, delete on public.client_new_lead_alerts from authenticated;
grant select, insert, update on public.client_new_lead_alerts to service_role;

-- People who call leads: Onboarding/CSM and Operations/CSM.
create or replace function public.lead_responsible_mentions()
returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.team_slack_mentions(array['onboarding_csm', 'operations_csm'])
$$;
revoke all on function public.lead_responsible_mentions() from public, anon, authenticated;
grant execute on function public.lead_responsible_mentions() to service_role;

create or replace function private.alert_uncalled_leads(p_force boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ny timestamp := now() at time zone 'America/New_York';
  team jsonb := public.lead_responsible_mentions();
  who text := coalesce(nullif(btrim(team->>'mentions'), ''), '');
  es boolean := team->>'language' = 'es';
  c record;
  lines text[];
  posted int := 0;
  reminders int := 0;
begin
  if not p_force and (extract(hour from ny) < 8 or extract(hour from ny) >= 21) then
    return jsonb_build_object('skipped', 'outside 8 AM–9 PM New York');
  end if;

  -- First alert: 60 minutes without a call.
  for c in
    select cl.id, cl.code, cl.business_name, substring(cl.slack_channel_link from 'C[A-Z0-9]{8,}') channel
    from public.clients cl
    where not cl.archived and cl.slack_channel_link ~ 'C[A-Z0-9]{8,}'
      and exists (select 1 from public.client_lead_followups f where f.client_id = cl.id
        and f.first_call_at is null and f.alerted_at is null
        and f.lead_created_at < now() - interval '60 minutes' and f.lead_created_at > now() - interval '72 hours'
        and f.checked_at > now() - interval '2 hours')
  loop
    select array_agg(format('• *%s* — %s %s · %s%s', private.slack_escape(f.lead_name),
        case when es then 'llegó hace' else 'came in' end,
        private.format_age(now() - f.lead_created_at) || case when es then '' else ' ago' end,
        case when f.first_sms_at is not null then case when es then 'SMS automático enviado' else 'auto SMS sent' end
             else case when es then 'sin SMS' else 'no SMS sent' end end,
        case when f.replied then case when es then ' · el lead respondió, revisen la conversación' else ' · the lead replied, check the conversation' end else '' end)
        order by f.lead_created_at)
      into lines
      from public.client_lead_followups f
      where f.client_id = c.id and f.first_call_at is null and f.alerted_at is null
        and f.lead_created_at < now() - interval '60 minutes' and f.lead_created_at > now() - interval '72 hours'
        and f.checked_at > now() - interval '2 hours';

    insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
    values ('lead_not_called', c.id, c.channel,
      btrim(who || ' ' || format(case when es then ':telephone_receiver: *%s sin llamar · %s %s*' else ':telephone_receiver: *%s not called yet · %s %s*' end,
        case when array_length(lines, 1) = 1 then 'Lead' else array_length(lines, 1) || ' leads' end, c.code, private.slack_escape(c.business_name)))
      || E'\n' || array_to_string(lines, E'\n')
      || case when es
          then E'\nTodavía no hay llamada en GHL. Llámenlos ya desde LeadConnector y recuérdenle al contratista: cada hora sin llamada baja la probabilidad de agendar. '
          else E'\nNo outbound call in GHL yet. Call them now from LeadConnector and remind the contractor: every hour without a call lowers the chance of booking. ' end
      || '<' || private.tp_ops_app_url() || '/clientes/' || c.id || case when es then '|Abrir en TP OPS>' else '|Open in TP OPS>' end,
      'lead_not_called:' || c.id || ':' || to_char(now(), 'YYYYMMDDHH24MI'))
    on conflict (dedupe_key) where dedupe_key is not null do nothing;

    update public.client_lead_followups f set alerted_at = now()
    where f.client_id = c.id and f.first_call_at is null and f.alerted_at is null
      and f.lead_created_at < now() - interval '60 minutes' and f.lead_created_at > now() - interval '72 hours'
      and f.checked_at > now() - interval '2 hours';
    posted := posted + 1;
  end loop;

  -- Second and last reminder: still not called 6 hours after it came in (and 5+ hours after the first alert).
  for c in
    select cl.id, cl.code, cl.business_name, substring(cl.slack_channel_link from 'C[A-Z0-9]{8,}') channel
    from public.clients cl
    where not cl.archived and cl.slack_channel_link ~ 'C[A-Z0-9]{8,}'
      and exists (select 1 from public.client_lead_followups f where f.client_id = cl.id
        and f.first_call_at is null and f.alerted_at is not null and f.reminded_at is null
        and f.alerted_at < now() - interval '5 hours'
        and f.lead_created_at < now() - interval '6 hours' and f.lead_created_at > now() - interval '72 hours'
        and f.checked_at > now() - interval '2 hours')
  loop
    select array_agg(format('• *%s* — %s %s%s', private.slack_escape(f.lead_name),
        case when es then 'llegó hace' else 'came in' end,
        private.format_age(now() - f.lead_created_at) || case when es then '' else ' ago' end,
        case when f.replied then case when es then ' · el lead respondió' else ' · the lead replied' end else '' end)
        order by f.lead_created_at)
      into lines
      from public.client_lead_followups f
      where f.client_id = c.id and f.first_call_at is null and f.alerted_at is not null and f.reminded_at is null
        and f.alerted_at < now() - interval '5 hours'
        and f.lead_created_at < now() - interval '6 hours' and f.lead_created_at > now() - interval '72 hours'
        and f.checked_at > now() - interval '2 hours';

    insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
    values ('lead_not_called', c.id, c.channel,
      btrim(who || ' ' || format(case when es then ':rotating_light: *Último recordatorio · %s sin llamar después de 6 horas · %s %s*' else ':rotating_light: *Last reminder · %s still not called after 6 hours · %s %s*' end,
        case when array_length(lines, 1) = 1 then 'lead' else array_length(lines, 1) || ' leads' end, c.code, private.slack_escape(c.business_name)))
      || E'\n' || array_to_string(lines, E'\n')
      || case when es
          then E'\nLlámenlos hoy o avísenle al contratista. TP OPS no volverá a recordar estos leads. '
          else E'\nCall them today or hand them to the contractor. TP OPS will not remind about these leads again. ' end
      || '<' || private.tp_ops_app_url() || '/clientes/' || c.id || case when es then '|Abrir en TP OPS>' else '|Open in TP OPS>' end,
      'lead_not_called_6h:' || c.id || ':' || to_char(now(), 'YYYYMMDDHH24MI'))
    on conflict (dedupe_key) where dedupe_key is not null do nothing;

    update public.client_lead_followups f set reminded_at = now()
    where f.client_id = c.id and f.first_call_at is null and f.alerted_at is not null and f.reminded_at is null
      and f.alerted_at < now() - interval '5 hours'
      and f.lead_created_at < now() - interval '6 hours' and f.lead_created_at > now() - interval '72 hours'
      and f.checked_at > now() - interval '2 hours';
    reminders := reminders + 1;
  end loop;

  return jsonb_build_object('clients_alerted', posted, 'clients_reminded', reminders);
end;
$$;
revoke all on function private.alert_uncalled_leads(boolean) from public, anon, authenticated;

-- Leads that were already alerted before this change do not get a late 6-hour reminder.
update public.client_lead_followups set reminded_at = now()
where reminded_at is null and alerted_at is not null and lead_created_at < now() - interval '6 hours';
