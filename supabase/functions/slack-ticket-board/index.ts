import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";

// Tickets <-> Viktor's Slack List ("Live board" of #blocked-accounts-and-pending-tasks), both ways.
//
// task "pull": reads every item of the List into public.tickets (public.board_apply_item): number and
//   title from "Blocker" ("TKT-048: …"), clients, owner, status, waiting on, due date and notes.
// task "push": writes what people changed in TP OPS (public.ticket_board_outbox) to the List: status,
//   owner and title, plus a dated line in "Next step / notes" for each change or update. A ticket
//   created in TP OPS becomes a new List item.
// task "sync" (default; scheduler and the "Sincronizar con Slack" button): push, then pull.
//
// Needs the SLACK_BOT_TOKEN secret with lists:read and lists:write. Without them it falls back to the
// old sweep reader (slack-ticket-sync) so tickets keep updating.
// Callers: the scheduler / DB triggers (header x-tp-ops-key, integration 'slack_ticket_sync') or an
// active team member (session).

const LIST_ID = Deno.env.get("SLACK_TICKET_LIST_ID") || "F0C8REYDGP7";
const WORKSPACE_URL = Deno.env.get("SLACK_WORKSPACE_URL") || "https://tacticalpipel-cck5989.slack.com";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tp-ops-key",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function adminClient() {
  const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY") || secretKeys.default;
  if (!key) throw new Error("Supabase server credential is unavailable.");
  return createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
type Admin = ReturnType<typeof adminClient>;

async function sha256(input: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function slack(method: string, body: Record<string, unknown>) {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("SLACK_BOT_TOKEN") || ""}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  return await response.json().catch(() => ({ ok: false, error: `http_${response.status}` })) as Record<string, unknown>;
}

// ---------- List columns ----------
type Column = { id: string; key: string; name: string; type: string };
type Field = { key?: string; column_id?: string; value?: unknown; text?: string; user?: string[]; date?: string[]; rich_text?: unknown[] };
type Item = { id: string; fields?: Field[] };

const KEYS = { ticket: "ticket", client: "client", owner: "owner", waiting: "waiting_on", status: "status", opened: "opened", due: "due", notes: "notes" };

async function columns(): Promise<Record<string, Column>> {
  const response = await fetch("https://slack.com/api/files.info", {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("SLACK_BOT_TOKEN") || ""}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ file: LIST_ID }),
  });
  const body = await response.json().catch(() => ({}));
  const schema = ((body.file?.list_metadata?.schema || []) as Column[]);
  return Object.fromEntries(schema.map((column) => [column.key, column]));
}

const plain = (node: unknown): string => {
  if (!node || typeof node !== "object") return typeof node === "string" ? node : "";
  const value = node as { text?: string; elements?: unknown[]; type?: string; url?: string };
  if (value.type === "link") return value.text || value.url || "";
  if (typeof value.text === "string" && !value.elements) return value.text;
  return (value.elements || []).map(plain).join(value.type === "rich_text" ? "\n" : "");
};
const fieldText = (field?: Field) => {
  if (!field) return "";
  if (typeof field.text === "string" && field.text) return field.text;
  if (Array.isArray(field.rich_text) && field.rich_text.length) return field.rich_text.map(plain).join("\n");
  return typeof field.value === "string" ? field.value : "";
};
const unescape = (text: string) => text.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1").replace(/&#126;/g, "~").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const richText = (text: string) => [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] }];

// "C26–C29", "C26, C27", "C23 MNJ" -> ["C26", ...]
function clientCodes(text: string) {
  const codes = new Set<string>();
  for (const match of text.matchAll(/\bC(\d{1,3})\s*[–—-]\s*C?(\d{1,3})\b/gi)) {
    const from = Number(match[1]), to = Number(match[2]);
    if (to >= from && to - from < 20) for (let n = from; n <= to; n += 1) codes.add(`C${n}`);
  }
  for (const match of text.matchAll(/\bC(\d{1,3})\b/gi)) codes.add(`C${Number(match[1])}`);
  return [...codes];
}

function statusFrom(text: string) {
  if (/resolv|done|closed|✅/i.test(text)) return "Resolved";
  if (/wait|⏳/i.test(text)) return "Waiting";
  if (/progress|🟡/i.test(text)) return "In progress";
  return "Open";
}
const STATUS_LABEL: Record<string, string> = { Open: "🔴 Open", "In progress": "🟡 In progress", Waiting: "⏳ Waiting", Resolved: "✅ Resolved", Closed: "✅ Resolved" };

// ---------- pull ----------
async function readItems() {
  const items: Item[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page += 1) {
    const body = await slack("slackLists.items.list", { list_id: LIST_ID, limit: 100, ...(cursor ? { cursor } : {}) });
    if (!body.ok) return { error: String(body.error || "list_error"), items };
    items.push(...((body.items as Item[]) || []));
    cursor = String((body.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || body.next_cursor || "");
    if (!cursor) break;
  }
  return { error: "", items };
}

async function pull(admin: Admin, cols: Record<string, Column>, teamId: string) {
  const { error, items } = await readItems();
  if (error) return { error };
  const byColumn = (item: Item, key: string) => (item.fields || []).find((field) => field.key === key || field.column_id === cols[key]?.id);
  const names = new Map<string, string>();
  const { data: profiles } = await admin.from("profiles").select("full_name, slack_contact").eq("active", true);
  for (const profile of profiles || []) {
    const id = String(profile.slack_contact || "").match(/[UW][A-Z0-9]{8,}/)?.[0];
    if (id) names.set(id, String(profile.full_name || "").trim());
  }
  const counts: Record<string, number> = { created: 0, updated: 0, unchanged: 0, open: 0, skipped: 0 };
  const errors: string[] = [];
  for (const item of items) {
    const blocker = unescape(fieldText(byColumn(item, KEYS.ticket))).trim();
    const match = blocker.match(/^(TKT-\d{1,4})\s*[:·–-]?\s*(.*)$/is);
    if (!match) { counts.skipped += 1; continue; }
    const ownerField = byColumn(item, KEYS.owner);
    const owner = ownerField?.user?.[0] || (typeof ownerField?.value === "string" ? ownerField.value : "") || fieldText(ownerField).match(/[UW][A-Z0-9]{8,}/)?.[0] || "";
    const dateOf = (key: string) => { const field = byColumn(item, key); return field?.date?.[0] || (typeof field?.value === "string" ? field.value.slice(0, 10) : "") || fieldText(field).slice(0, 10); };
    const status = statusFrom(fieldText(byColumn(item, KEYS.status)));
    if (status !== "Resolved") counts.open += 1;
    const payload = {
      record_id: item.id, number: match[1].toUpperCase(), title: match[2].trim() || match[1],
      status, owner_slack: owner, owner_name: names.get(owner) || "",
      client_codes: clientCodes(fieldText(byColumn(item, KEYS.client))),
      waiting_on: unescape(fieldText(byColumn(item, KEYS.waiting))).trim(),
      opened: /^\d{4}-\d{2}-\d{2}$/.test(dateOf(KEYS.opened)) ? dateOf(KEYS.opened) : "",
      due: /^\d{4}-\d{2}-\d{2}$/.test(dateOf(KEYS.due)) ? dateOf(KEYS.due) : "",
      notes: unescape(fieldText(byColumn(item, KEYS.notes))).trim(),
      url: teamId ? `${WORKSPACE_URL}/lists/${teamId}/${LIST_ID}?record_id=${item.id}` : `${WORKSPACE_URL}/lists/${LIST_ID}`,
    };
    const { data, error: applyError } = await admin.rpc("board_apply_item", { p: payload });
    if (applyError) errors.push(`${payload.number}: ${applyError.message}`);
    else counts[String(data)] = (counts[String(data)] || 0) + 1;
  }
  return { items: items.length, ...counts, errors };
}

// ---------- push ----------
const estDay = (date = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

async function push(admin: Admin, cols: Record<string, Column>) {
  const { data: queue, error } = await admin.from("ticket_board_outbox").select("ticket_id, notes, attempts").lt("attempts", 8).order("queued_at").limit(25);
  if (error) throw error;
  let pushed = 0;
  const errors: string[] = [];
  for (const row of queue || []) {
    const { data: ticket } = await admin.from("tickets").select("*").eq("id", row.ticket_id).single();
    if (!ticket) continue;
    const [{ data: owner }, { data: links }] = await Promise.all([
      ticket.assigned_to ? admin.from("profiles").select("slack_contact").eq("id", ticket.assigned_to).single() : Promise.resolve({ data: null }),
      admin.from("ticket_clients").select("client_code_snapshot").eq("ticket_id", ticket.id),
    ]);
    const ownerSlack = String(owner?.slack_contact || "").match(/[UW][A-Z0-9]{8,}/)?.[0] || "";
    const lines = (row.notes || []) as string[];
    const notes = [String(ticket.slack_summary || (ticket.source === "tops" ? ticket.description || "" : "")).trim(), ...lines].filter(Boolean).join("\n");
    const cells: Record<string, unknown>[] = [
      { column_id: cols[KEYS.ticket]?.id, rich_text: richText(`${ticket.ticket_number}: ${ticket.title}`) },
      { column_id: cols[KEYS.status]?.id, rich_text: richText(STATUS_LABEL[ticket.status] || ticket.status) },
      ...(ownerSlack && cols[KEYS.owner] ? [{ column_id: cols[KEYS.owner].id, user: [ownerSlack] }] : []),
      ...(notes && cols[KEYS.notes] ? [{ column_id: cols[KEYS.notes].id, rich_text: richText(notes.slice(0, 9000)) }] : []),
    ].filter((cell) => cell.column_id);

    let result: Record<string, unknown>;
    let recordId = ticket.slack_list_record_id as string | null;
    if (recordId) {
      result = await slack("slackLists.items.update", { list_id: LIST_ID, cells: cells.map((cell) => ({ ...cell, row_id: recordId })) });
    } else {
      const codes = ((links || []) as { client_code_snapshot: string }[]).map((link) => link.client_code_snapshot).filter(Boolean);
      const due = ticket.next_follow_up || estDay(new Date(Date.now() + 2 * 86400000));
      const extra = [
        cols[KEYS.client] && { column_id: cols[KEYS.client].id, rich_text: richText(codes.join(", ") || "AGENCY") },
        cols[KEYS.opened] && { column_id: cols[KEYS.opened].id, date: [estDay(new Date(ticket.created_at))] },
        cols[KEYS.due] && { column_id: cols[KEYS.due].id, date: [String(due).slice(0, 10)] },
      ].filter(Boolean) as Record<string, unknown>[];
      result = await slack("slackLists.items.create", { list_id: LIST_ID, initial_fields: [...cells, ...extra] });
      recordId = String((result.item as { id?: string } | undefined)?.id || "") || null;
    }
    if (result.ok) {
      pushed += 1;
      await admin.rpc("board_pushed", { p_ticket: ticket.id, p_record_id: recordId, p_notes: notes, p_sent: lines.length });
    } else {
      errors.push(`${ticket.ticket_number}: ${result.error}`);
      // Missing scopes are not the item's fault: keep it queued without spending attempts.
      const scope = result.error === "missing_scope";
      await admin.from("ticket_board_outbox").update({ attempts: (row.attempts || 0) + (scope ? 0 : 1), last_error: String(result.error || "error") }).eq("ticket_id", ticket.id);
      if (scope) break;
    }
  }
  return { queued: (queue || []).length, pushed, errors };
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const admin = adminClient();
    const scheduleKey = request.headers.get("x-tp-ops-key")?.trim() || "";
    if (scheduleKey) {
      const { data: valid } = await admin.rpc("verify_integration_webhook_token", { p_integration_name: "slack_ticket_sync", p_token_sha256: await sha256(scheduleKey) });
      if (valid !== true) return json({ error: "Invalid key" }, 401);
    } else {
      const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: userData, error: userError } = await admin.auth.getUser(token);
      if (!token || userError || !userData.user) return json({ error: "Session required" }, 401);
      const { data: profile } = await admin.from("profiles").select("active").eq("id", userData.user.id).single();
      if (!profile?.active) return json({ error: "Inactive user" }, 403);
    }
    if (!Deno.env.get("SLACK_BOT_TOKEN")) return json({ error: "SLACK_BOT_TOKEN is not configured" }, 400);
    const body = await request.json().catch(() => ({})) as { task?: string };
    const task = body.task || "sync";

    const auth = await slack("auth.test", {});
    const cols = await columns();
    const result: Record<string, unknown> = { task };
    if (task === "push" || task === "sync") result.push = await push(admin, cols);
    if (task === "pull" || task === "sync") {
      const pulled = await pull(admin, cols, String(auth.team_id || ""));
      if ((pulled as { error?: string }).error === "missing_scope") {
        // The app still lacks lists:read: keep the old sweep reader running meanwhile.
        const fallback = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/slack-ticket-sync`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(scheduleKey ? { "x-tp-ops-key": scheduleKey } : { Authorization: request.headers.get("Authorization") || "" }) },
          body: "{}",
        }).then((response) => response.json()).catch((error) => ({ error: String(error) }));
        return json({ ...result, board: "missing_scope: add lists:read and lists:write to the TP OPS Slack app", ...fallback });
      }
      Object.assign(result, pulled);
    }
    return json(result);
  } catch (error) {
    console.error("Ticket board sync failed", error);
    return json({ error: String((error as Error).message || error).slice(0, 300) }, 500);
  }
});
