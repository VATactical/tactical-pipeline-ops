-- Media buyer brief: suggest the empty columns from what TP OPS already knows, using the same
-- "Apply / Dismiss" suggestions that Slack fills. Nothing is written to the dossier until someone
-- applies it. Sources:
--   dossier: radius from "Markets" ("+ 30 miles"), targeting address from the business address,
--            conversion location from the agency rule (roofing -> Landing page, others -> Instant Form)
--   ghl:     booking calendar from the client's GHL calendars   (Edge Function brief-suggestions)
--   drive:   ad creatives from the "Ad Creatives" Drive folder    (Edge Function brief-suggestions)
alter table public.client_dossier_suggestions add column if not exists source text not null default 'slack';
alter table public.client_dossier_suggestions drop constraint if exists client_dossier_suggestions_source_check;
alter table public.client_dossier_suggestions add constraint client_dossier_suggestions_source_check
  check (source in ('slack', 'dossier', 'ghl', 'drive'));

-- The log comment says where the applied value came from.
create or replace function public.resolve_dossier_suggestion(p_id uuid, p_apply boolean)
returns text language plpgsql security definer set search_path = '' as $function$
declare
  s public.client_dossier_suggestions;
  labels constant jsonb := '{
    "meta_pixel_id": "Meta Pixel ID", "meta_ad_account_id": "Ad account ID", "meta_business_portfolio_id": "Business Portfolio ID",
    "landing_page_url": "Landing page", "website_url": "Website", "facebook_page_url": "Facebook page", "instagram_url": "Instagram",
    "gbp_link": "Google Business Profile", "drive_folder_link": "Drive folder", "google_docs_url": "Google Doc",
    "make_scenario_link": "Make scenario", "retell_agent_id": "Retell agent ID", "daily_budget": "Daily budget",
    "targeting_radius_miles": "Targeting radius (miles)", "ads_targeting_address": "Ads targeting address",
    "ad_account_name": "Ad account name", "conversion_location": "Conversion location", "instant_form_name": "Instant Form",
    "ad_creatives_link": "Ad creatives", "booking_calendar_link": "Booking calendar"}';
  sources constant jsonb := '{"slack": "Slack", "dossier": "el dossier", "ghl": "GHL", "drive": "Google Drive"}';
begin
  if not (select private.has_permission('clients_edit')) then
    raise exception 'No tienes permiso para editar el dossier.';
  end if;
  select * into s from public.client_dossier_suggestions where id = p_id for update;
  if not found then raise exception 'La sugerencia no existe.'; end if;
  if s.status <> 'pending' then raise exception 'Esta sugerencia ya fue revisada.'; end if;
  if p_apply then
    if s.field = 'daily_budget' then
      update public.clients set daily_budget = s.suggested_value::numeric, updated_at = now() where id = s.client_id;
    elsif s.field = 'targeting_radius_miles' then
      update public.clients set targeting_radius_miles = s.suggested_value::integer, updated_at = now() where id = s.client_id;
    else
      execute format('update public.clients set %I = $1, updated_at = now() where id = $2', s.field) using s.suggested_value, s.client_id;
    end if;
    insert into public.client_comments (client_id, author_id, kind, body)
    values (s.client_id, auth.uid(), 'update',
      format('Dossier actualizado desde %s: %s = %s', coalesce(sources ->> s.source, 'Slack'), labels ->> s.field, s.suggested_value)
      || case when s.source_url <> '' then E'\n' || s.source_url else '' end);
  end if;
  update public.client_dossier_suggestions
  set status = case when p_apply then 'applied' else 'dismissed' end, decided_by = auth.uid(), decided_at = now()
  where id = p_id;
  return case when p_apply then 'applied' else 'dismissed' end;
end;
$function$;

-- One pending suggestion per empty field. A dismissed value is never suggested again (unique key).
create or replace function private.add_brief_suggestion(p_client_id text, p_field text, p_value text, p_excerpt text, p_source text, p_url text default '')
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if nullif(btrim(coalesce(p_value, '')), '') is null then return false; end if;
  if exists (select 1 from public.client_dossier_suggestions where client_id = p_client_id and field = p_field and status = 'pending') then
    return false;
  end if;
  insert into public.client_dossier_suggestions (client_id, field, suggested_value, excerpt, slack_user_name, source, source_url)
  values (p_client_id, p_field, left(btrim(p_value), 1000), left(coalesce(p_excerpt, ''), 600), 'TP OPS', p_source, coalesce(p_url, ''))
  on conflict (client_id, field, suggested_value) do nothing;
  return found;
end;
$$;

create or replace function private.suggest_brief_from_dossier()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c record;
  radius text;
  added int := 0;
begin
  for c in select * from public.clients where not archived loop
    -- Radius: the first "<number> mi/miles/millas" written in Markets (e.g. "Brockton + 30 Miles").
    if c.targeting_radius_miles is null then
      radius := substring(coalesce(c.markets, '') from '(?i)(\d{1,3})\s*-?\s*(?:mi\b|miles?\b|millas?\b)');
      if radius is not null and radius::int between 1 and 500
        and private.add_brief_suggestion(c.id, 'targeting_radius_miles', radius,
          'Del dossier (Mercados): ' || left(c.markets, 200), 'dossier') then added := added + 1; end if;
    end if;
    -- Targeting address: the business address, only when it looks like a street address.
    if coalesce(btrim(c.ads_targeting_address), '') = '' and coalesce(c.address, '') ~ '\d' and length(btrim(c.address)) >= 10
      and private.add_brief_suggestion(c.id, 'ads_targeting_address', btrim(c.address),
        'Del dossier: dirección del negocio', 'dossier') then added := added + 1; end if;
    -- Conversion location: agency rule (Nov 23): roofing runs on a landing page, every other niche on an Instant Form.
    if coalesce(btrim(c.conversion_location), '') = '' and coalesce(btrim(c.services), '') <> ''
      and private.add_brief_suggestion(c.id, 'conversion_location',
        case when c.services ~* 'roof' then 'Landing page' else 'Instant Form' end,
        'Regla de la agencia: roofing → landing page; los demás nichos → Instant Form. Servicios: ' || left(c.services, 150), 'dossier')
      then added := added + 1; end if;
  end loop;
  return jsonb_build_object('added', added);
end;
$$;

revoke all on function private.add_brief_suggestion(text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function private.suggest_brief_from_dossier() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'brief-suggestions') then perform cron.unschedule('brief-suggestions'); end if;
  perform cron.schedule('brief-suggestions', '9 * * * *',
    $cmd$select private.suggest_brief_from_dossier(); select private.run_tp_ops_function('brief-suggestions', '{"task":"sync"}'::jsonb);$cmd$);
end;
$$;
