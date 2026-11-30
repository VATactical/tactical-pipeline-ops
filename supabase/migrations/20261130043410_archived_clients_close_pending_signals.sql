-- An archived client has nothing left to confirm: its pending Slack alerts are closed.
create or replace function private.close_signals_of_archived_client()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if new.archived and not coalesce(old.archived, false) then
    update public.client_status_signals set status = 'dismissed', decided_at = now()
    where client_id = new.id and status = 'pending';
  end if;
  return new;
end;
$$;

drop trigger if exists clients_close_signals_on_archive on public.clients;
create trigger clients_close_signals_on_archive
after update of archived on public.clients
for each row execute function private.close_signals_of_archived_client();

-- Already archived clients.
update public.client_status_signals s set status = 'dismissed', decided_at = now()
from public.clients c where c.id = s.client_id and c.archived and s.status = 'pending';
