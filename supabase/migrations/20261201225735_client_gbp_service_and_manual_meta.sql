-- Google Business Profile is a service some clients don't have (often not in the first month), and some
-- ad accounts can't be shared with TP OPS (personal accounts), so their Meta numbers are entered by hand.
--   gbp_enabled = false: the GBP checklist steps count as done with the note "No aplica" (so progress and
--     phases are right everywhere) and the GBP fields are not required; turning it back on reopens those steps.
--   meta_manual = true: the Ads tab shows the numbers from the manual ADS reports instead of Meta.
alter table public.clients
  add column if not exists gbp_enabled boolean not null default true,
  add column if not exists meta_manual boolean not null default false;

create or replace function private.sync_gbp_checklist_steps()
returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.gbp_enabled is not distinct from old.gbp_enabled then return new; end if;
  if not new.gbp_enabled then
    update public.client_workflow_steps
      set completed = true, completed_at = now(), notes = 'No aplica: el cliente no tiene Google Business Profile', updated_at = now()
      where client_id = new.id and step_key in ('gbp_access', 'gbp_optimize') and not completed;
  elsif tg_op = 'UPDATE' then
    update public.client_workflow_steps
      set completed = false, completed_at = null, notes = '', updated_at = now()
      where client_id = new.id and step_key in ('gbp_access', 'gbp_optimize') and notes like 'No aplica:%';
  end if;
  return new;
end;
$$;

-- After seed_client_onboarding_checklist (triggers fire in name order), so a client created without GBP gets it too.
drop trigger if exists sync_gbp_checklist_steps on public.clients;
create trigger sync_gbp_checklist_steps
  after insert or update of gbp_enabled on public.clients
  for each row execute function private.sync_gbp_checklist_steps();
