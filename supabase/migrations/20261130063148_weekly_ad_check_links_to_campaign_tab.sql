-- The Monday "Weekly ad check" in each client channel now links to that client's Campaign tab
-- (/clientes/<id>?tab=ads) instead of the agency-wide hook rate page.
do $do$
declare def text;
begin
  def := pg_get_functiondef('private.post_weekly_hook_rate_digest(boolean)'::regprocedure);
  def := replace(def, $$'/hook-rate|Hook rate tracker in TP OPS>'$$, $$'/clientes/' || r.client_id || '?tab=ads|Open the campaign in TP OPS>'$$);
  if position('?tab=ads|Open the campaign' in def) = 0 then raise exception 'link not replaced'; end if;
  execute def;
end
$do$;
