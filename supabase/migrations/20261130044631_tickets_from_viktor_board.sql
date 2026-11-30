-- Tickets: Viktor's Slack List ("Live board", #blocked-accounts-and-pending-tasks) is the source of truth.
-- slack-ticket-board pulls every item into public.tickets and pushes back what people change in TP OPS
-- (status, owner, title, new tickets and updates written in TP OPS, appended to the item's notes).
-- TP OPS no longer opens tickets by itself: "no leads in 48h" is an alert in that channel for Viktor.

alter table public.tickets
  add column if not exists slack_list_record_id text unique,
  add column if not exists slack_waiting_on text not null default '',
  add column if not exists slack_due date;

-- What TP OPS still has to write to the board.
create table if not exists public.ticket_board_outbox (
  ticket_id uuid primary key references public.tickets(id) on delete cascade,
  notes text[] not null default '{}',
  queued_at timestamptz not null default now(),
  attempts int not null default 0,
  last_error text not null default ''
);
alter table public.ticket_board_outbox enable row level security;
revoke all on public.ticket_board_outbox from anon, authenticated;

create or replace function private.queue_ticket_board_push(p_ticket uuid, p_note text default null)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  line text;
begin
  line := case when nullif(btrim(coalesce(p_note, '')), '') is null then null
    else to_char(now() at time zone 'America/New_York', 'Mon DD') || ' (TP OPS, '
      || coalesce(nullif(btrim(private.slack_actor_name()), ''), 'team') || '): ' || btrim(p_note) end;
  insert into public.ticket_board_outbox (ticket_id, notes)
  values (p_ticket, case when line is null then '{}'::text[] else array[line] end)
  on conflict (ticket_id) do update
    set notes = public.ticket_board_outbox.notes || case when line is null then '{}'::text[] else array[line] end,
        queued_at = now(), attempts = 0, last_error = '';
  perform private.run_tp_ops_function('slack-ticket-board', '{"task":"push"}'::jsonb);
end;
$$;
revoke all on function private.queue_ticket_board_push(uuid, text) from public, anon, authenticated;

-- A person changed a ticket in TP OPS: write it to the board.
create or replace function private.ticket_board_on_change()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  changes text[] := '{}';
  owner_name text;
begin
  if coalesce(current_setting('tp_ops.from_board', true), '') = '1' or auth.uid() is null then return new; end if;
  if tg_op = 'INSERT' then
    perform private.queue_ticket_board_push(new.id, null);
    return new;
  end if;
  if new.status is distinct from old.status then changes := changes || ('status → ' || new.status); end if;
  if new.assigned_to is distinct from old.assigned_to then
    select full_name into owner_name from public.profiles where id = new.assigned_to;
    changes := changes || ('owner → ' || coalesce(owner_name, 'unassigned'));
  end if;
  if new.title is distinct from old.title then changes := changes || 'title edited'::text; end if;
  if array_length(changes, 1) is null then return new; end if;
  perform private.queue_ticket_board_push(new.id, array_to_string(changes, ' · '));
  return new;
end;
$$;

drop trigger if exists tickets_board_push on public.tickets;
create trigger tickets_board_push
after insert or update of status, assigned_to, title on public.tickets
for each row execute function private.ticket_board_on_change();

-- An update written in TP OPS goes to the item's notes.
create or replace function private.ticket_update_board_note()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if coalesce(current_setting('tp_ops.from_board', true), '') = '1' or auth.uid() is null or new.author_id is null then return new; end if;
  perform private.queue_ticket_board_push(new.ticket_id, new.body);
  return new;
end;
$$;

drop trigger if exists ticket_updates_board_note on public.ticket_updates;
create trigger ticket_updates_board_note
after insert on public.ticket_updates
for each row execute function private.ticket_update_board_note();

-- One board item into TP OPS (called by slack-ticket-board with the service role).
create or replace function public.board_apply_item(p jsonb)
returns text
language plpgsql
security definer
set search_path to ''
as $$
declare
  t public.tickets;
  pending boolean := false;
  owner_id uuid;
  wanted text[] := coalesce(array(select jsonb_array_elements_text(coalesce(p -> 'client_codes', '[]'::jsonb))), '{}');
  result text := 'unchanged';
  new_status text := coalesce(nullif(p ->> 'status', ''), 'Open');
  new_title text := left(btrim(coalesce(nullif(p ->> 'title', ''), p ->> 'number')), 240);
  notes text := coalesce(p ->> 'notes', '');
  v_ticket uuid;
begin
  perform set_config('tp_ops.from_board', '1', true);
  if nullif(p ->> 'owner_slack', '') is not null then
    select pr.id into owner_id from public.profiles pr
    where pr.active and private.slack_user_of(pr.id) = p ->> 'owner_slack' limit 1;
  end if;

  select * into t from public.tickets where slack_list_record_id = p ->> 'record_id';
  if not found then select * into t from public.tickets where ticket_number = p ->> 'number'; end if;

  if t.id is null then
    insert into public.tickets (ticket_number, title, description, status, priority, assigned_to, source, slack_summary,
      slack_owner_id, slack_owner_name, source_url, slack_synced_at, slack_list_record_id, slack_waiting_on, slack_due,
      next_follow_up, needs_confirmation, created_at, updated_at)
    values (p ->> 'number', new_title, left(notes, 8000), new_status, 'Medium', owner_id, 'slack', notes,
      coalesce(p ->> 'owner_slack', ''), coalesce(p ->> 'owner_name', ''), coalesce(p ->> 'url', ''), now(), p ->> 'record_id',
      coalesce(p ->> 'waiting_on', ''), nullif(p ->> 'due', '')::date, nullif(p ->> 'due', '')::date, false,
      coalesce(nullif(p ->> 'opened', '')::date::timestamptz, now()), now())
    returning id into v_ticket;
    result := 'created';
  else
    v_ticket := t.id;
    pending := exists (select 1 from public.ticket_board_outbox o where o.ticket_id = t.id);
    if not pending and (t.status is distinct from new_status or t.title is distinct from new_title
        or (owner_id is not null and t.assigned_to is distinct from owner_id)) then
      if t.status is distinct from new_status then
        insert into public.ticket_updates (ticket_id, author_name, body, status_after)
        values (t.id, 'Viktor (Slack)', 'Status in Viktor''s board: ' || new_status, new_status);
      end if;
      update public.tickets set status = new_status, title = new_title,
        assigned_to = coalesce(owner_id, assigned_to), updated_at = now() where id = t.id;
      result := 'updated';
    end if;
    update public.tickets set source = 'slack', slack_list_record_id = p ->> 'record_id', slack_summary = notes,
      slack_owner_id = coalesce(p ->> 'owner_slack', ''), slack_owner_name = coalesce(p ->> 'owner_name', ''),
      source_url = coalesce(p ->> 'url', ''), slack_waiting_on = coalesce(p ->> 'waiting_on', ''),
      slack_due = nullif(p ->> 'due', '')::date, next_follow_up = coalesce(nullif(p ->> 'due', '')::date, next_follow_up),
      slack_synced_at = now()
    where id = t.id;
  end if;

  -- Clients: exactly the ones on the board item.
  insert into public.ticket_clients (ticket_id, client_id, client_code_snapshot, business_name_snapshot)
  select v_ticket, c.id, c.code, c.business_name from public.clients c where c.code = any(wanted)
  on conflict do nothing;
  delete from public.ticket_clients tc where tc.ticket_id = v_ticket
    and not (tc.client_code_snapshot = any(wanted));

  perform set_config('tp_ops.from_board', '', true);
  return result;
end;
$$;
revoke all on function public.board_apply_item(jsonb) from public, anon, authenticated;
grant execute on function public.board_apply_item(jsonb) to service_role;

-- After a push: remember the board item and the notes TP OPS wrote, and clear the queue.
create or replace function public.board_pushed(p_ticket uuid, p_record_id text, p_notes text, p_sent int)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform set_config('tp_ops.from_board', '1', true);
  update public.tickets set slack_list_record_id = coalesce(p_record_id, slack_list_record_id), source = 'slack',
    slack_summary = coalesce(p_notes, slack_summary), slack_synced_at = now() where id = p_ticket;
  update public.ticket_board_outbox set notes = coalesce(notes[(p_sent + 1):], '{}') where ticket_id = p_ticket;
  delete from public.ticket_board_outbox where ticket_id = p_ticket and cardinality(notes) = 0;
  perform set_config('tp_ops.from_board', '', true);
end;
$$;
revoke all on function public.board_pushed(uuid, text, text, int) from public, anon, authenticated;
grant execute on function public.board_pushed(uuid, text, text, int) to service_role;

-- ---------- No leads in 48h: an alert for Viktor, not a TP OPS ticket ----------
create table if not exists public.client_no_lead_alerts (
  client_id text primary key references public.clients(id) on delete cascade,
  started_at timestamptz not null default now(),
  last_notice_on date not null default current_date,
  resolved_at timestamptz
);
alter table public.client_no_lead_alerts enable row level security;
drop policy if exists "team reads no lead alerts" on public.client_no_lead_alerts;
create policy "team reads no lead alerts" on public.client_no_lead_alerts for select to authenticated using (true);

create or replace function private.check_no_lead_clients(p_force boolean default false)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  ny timestamp := now() at time zone 'America/New_York';
  owner uuid := private.lead_alert_owner();
  board constant text := 'C0C8FC8S10F';
  c record;
  a public.client_no_lead_alerts;
  leads_48h int;
  last_lead timestamptz;
  diag text;
  signals text;
  metrics record;
  still text[] := '{}';
  opened int := 0;
  resolved int := 0;
begin
  if not p_force and extract(hour from ny) <> 10 then return jsonb_build_object('skipped', 'not 10 AM New York'); end if;

  for c in
    select * from public.clients
    where not archived and status in ('ADS LIVE', 'CRUISE CONTROL')
      and slack_channel_link ~ 'C[A-Z0-9]{8,}'
      and (ads_launched_on is null or ads_launched_on <= (ny::date - 2))
  loop
    select count(*) filter (where posted_at > now() - interval '48 hours'), max(posted_at)
      into leads_48h, last_lead
      from public.client_lead_notices where client_id = c.id and kind = 'lead';
    select * into a from public.client_no_lead_alerts where client_id = c.id and resolved_at is null;

    if leads_48h > 0 then
      if a.client_id is not null then
        update public.client_no_lead_alerts set resolved_at = now() where client_id = c.id;
        insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
        values ('lead_alert', c.id, board,
          format(':white_check_mark: *%s %s* has leads again (%s in the last 48h).', c.code, private.slack_escape(c.business_name), leads_48h),
          'no_leads_back:' || c.id || ':' || ny::date)
        on conflict (dedupe_key) where dedupe_key is not null do nothing;
        resolved := resolved + 1;
      end if;
      continue;
    end if;

    if a.client_id is not null then
      if a.last_notice_on < ny::date then
        update public.client_no_lead_alerts set last_notice_on = ny::date where client_id = c.id;
        still := still || format('%s %s (day %s)', c.code, c.business_name, ny::date - (a.started_at at time zone 'America/New_York')::date + 1);
      end if;
      continue;
    end if;

    select string_agg(distinct s.signal, ', ') into signals
      from public.client_status_signals s where s.client_id = c.id and s.created_at > now() - interval '7 days';
    select m.leads, m.slack_leads, m.meta_spend into metrics
      from public.client_ghl_metrics m where m.client_id = c.id and m.sync_status = 'ok' order by m.synced_at desc limit 1;
    diag := concat_ws(E'\n',
      '• Last GHL lead alert in Slack: ' || coalesce(to_char(last_lead at time zone 'America/New_York', 'Mon DD, HH12:MI AM') || ' EST', 'none in the last 5 weeks'),
      case when c.ads_launched_on is not null then '• Ads launched on ' || to_char(c.ads_launched_on, 'Mon DD') end,
      case when coalesce(signals, '') <> '' then '• Slack signals this week: ' || signals end,
      case when metrics.leads is not null and coalesce(metrics.slack_leads, 0) < metrics.leads
        then format('• GHL counted %s leads this cycle but only %s reached Slack: check the GHL → Slack notification workflow.', metrics.leads, coalesce(metrics.slack_leads, 0)) end,
      private.meta_summary(c.id),
      case when metrics.meta_spend is not null then format('• Meta spend this cycle: $%s', metrics.meta_spend) end);

    insert into public.client_no_lead_alerts (client_id, started_at, last_notice_on) values (c.id, now(), ny::date)
    on conflict (client_id) do update set started_at = now(), last_notice_on = ny::date, resolved_at = null;
    insert into public.slack_outbox (kind, client_id, channel_id, body, dedupe_key)
    values ('lead_alert', c.id, board,
      format(':rotating_light: *No leads in 48h · %s %s* (%s)', c.code, private.slack_escape(c.business_name), c.status)
      || E'\n' || private.slack_escape(diag)
      || coalesce(E'\nSuggested owner: ' || (select private.slack_escape(full_name) from public.profiles where id = owner), '')
      || format(E'\nTP OPS alert for the blocker board (no TP OPS ticket was opened) · <%s/clientes/%s|Open client in TP OPS>', private.tp_ops_app_url(), c.id),
      'no_leads_alert:' || c.id || ':' || ny::date)
    on conflict (dedupe_key) where dedupe_key is not null do nothing;
    if owner is not null then
      perform private.enqueue_slack_dm('dm_notice', owner,
        format(':rotating_light: No leads in 48h for *%s %s*. Details in #blocked-accounts-and-pending-tasks.', c.code, private.slack_escape(c.business_name))
        || format(E'\n<%s/clientes/%s|Open in TP OPS>', private.tp_ops_app_url(), c.id),
        null, c.id, 'no_leads_dm:' || c.id || ':' || ny::date);
    end if;
    opened := opened + 1;
  end loop;

  if array_length(still, 1) is not null then
    insert into public.slack_outbox (kind, channel_id, body, dedupe_key)
    values ('lead_alert', board, ':hourglass: *Still no leads:* ' || private.slack_escape(array_to_string(still, ' · ')), 'no_leads_still:' || ny::date)
    on conflict (dedupe_key) where dedupe_key is not null do nothing;
  end if;
  return jsonb_build_object('alerts', opened, 'still', coalesce(array_length(still, 1), 0), 'resolved', resolved);
end;
$function$;

-- Close TP OPS' own open "No leads" tickets; their clients keep an open alert (no new post today).
do $$
declare
  r record;
begin
  perform set_config('tp_ops.from_board', '1', true);
  for r in
    select t.id, tc.client_id, t.created_at from public.tickets t join public.ticket_clients tc on tc.ticket_id = t.id
    where t.source = 'tops' and t.title like 'No leads in 48h%' and t.status not in ('Resolved', 'Closed')
  loop
    insert into public.ticket_updates (ticket_id, author_name, body, status_after)
    values (r.id, 'TP OPS', 'Closed: tickets now live in Viktor''s board. TP OPS posts "no leads" as an alert in #blocked-accounts-and-pending-tasks.', 'Closed');
    update public.tickets set status = 'Closed', updated_at = now() where id = r.id;
    insert into public.client_no_lead_alerts (client_id, started_at, last_notice_on)
    select r.client_id, r.created_at, (now() at time zone 'America/New_York')::date
    from public.clients c where c.id = r.client_id and not c.archived
    on conflict (client_id) do nothing;
  end loop;
  perform set_config('tp_ops.from_board', '', true);
end $$;

-- The hourly ticket job now syncs the board (push, then pull).
select cron.schedule('slack-ticket-sync', '2,17,32,47 * * * *', $c$select private.run_tp_ops_function('slack-ticket-board', '{"task":"sync"}'::jsonb);$c$);
