import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";

// Speed to lead: for every lead of the last 72 hours in each client's GHL sub-account, checks the
// contact's conversations for outbound calls (dialer, LeadConnector app, AI caller when it logs in
// GHL), outbound SMS and replies. Stored in client_lead_followups; private.alert_uncalled_leads
// posts "lead not called" alerts in the client channel and the Monday reports use the totals.
//
// Callers: the scheduler (x-tp-ops-key, integration 'slack_ticket_sync'). Body { task: "sync" } or
// { task: "sync", clientId }. The work runs in the background and the request answers right away.
// The client's Private Integration Token needs conversations.readonly and
// conversations/message.readonly besides the contacts scope; a missing scope is stored per client
// in client_followup_sync_status so TP OPS can show it.

const GHL_BASE = "https://services.leadconnectorhq.com";
const WINDOW_HOURS = 72;
const MAX_LEADS_PER_CLIENT = 60;
const ACTIVE_STATUSES = ["ADS LIVE", "ADS PAUSED", "CRUISE CONTROL"];
type Row = Record<string, unknown>;

function adminClient() {
  const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY") || secretKeys.default;
  if (!key) throw new Error("Supabase server credential is unavailable.");
  return createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
async function sha256(input: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

class GhlError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}
async function ghl(token: string, path: string, version: string, init: RequestInit = {}) {
  const response = await fetch(`${GHL_BASE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Version: version, Accept: "application/json", "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const body = await response.json().catch(() => ({})) as Row;
  if (!response.ok) {
    const message = body.message as string | string[] | undefined;
    throw new GhlError(`GHL ${response.status} on ${path.split("?")[0]}: ${Array.isArray(message) ? message.join(", ") : message || response.statusText}`, response.status);
  }
  return body;
}

// Same rules as ghl-metrics-sync: a lead is a contact that entered a pipeline; test contacts are skipped.
const isTestContact = (contact: Row) => {
  const name = `${contact.firstNameLowerCase ?? contact.firstName ?? ""} ${contact.lastNameLowerCase ?? contact.lastName ?? ""}`;
  return /\btest\b/i.test(name) || /^test/i.test(String(contact.email ?? "").split("@")[0]);
};
// First name + last initial: enough for the team to find the lead in GHL without copying personal data.
const shortName = (contact: Row) => {
  const first = String(contact.firstName ?? contact.contactName ?? "").trim().split(/\s+/)[0] || "Lead";
  const last = String(contact.lastName ?? "").trim();
  return last ? `${first} ${last[0].toUpperCase()}.` : first;
};

async function recentLeads(token: string, locationId: string) {
  const since = new Date(Date.now() - WINDOW_HOURS * 3600000).toISOString();
  const contacts: Row[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const body = await ghl(token, "/contacts/search", "2021-07-28", {
      method: "POST",
      body: JSON.stringify({ locationId, page, pageLimit: 100, filters: [{ field: "dateAdded", operator: "range", value: { gte: since, lte: new Date().toISOString() } }] }),
    });
    const rows = (body.contacts as Row[] | undefined) || [];
    contacts.push(...rows);
    if (rows.length < 100) break;
  }
  const withField = contacts.some((contact) => Array.isArray(contact.opportunities));
  return contacts
    .filter((contact) => !withField || (Array.isArray(contact.opportunities) && (contact.opportunities as unknown[]).length > 0))
    .filter((contact) => !isTestContact(contact))
    .slice(0, MAX_LEADS_PER_CLIENT);
}

const isCall = (message: Row) => /CALL/i.test(String(message.messageType ?? message.type ?? ""));
const isSms = (message: Row) => /SMS/i.test(String(message.messageType ?? ""));
const time = (value: unknown) => { const date = new Date(String(value ?? "")); return Number.isNaN(date.getTime()) ? null : date.toISOString(); };

async function contactActivity(token: string, locationId: string, contactId: string) {
  const search = await ghl(token, `/conversations/search?${new URLSearchParams({ locationId, contactId, limit: "20" })}`, "2021-04-15");
  const messages: Row[] = [];
  for (const conversation of (search.conversations as Row[] | undefined) || []) {
    const body = await ghl(token, `/conversations/${encodeURIComponent(String(conversation.id))}/messages?limit=100`, "2021-04-15");
    const box = body.messages as Row | Row[] | undefined;
    messages.push(...(Array.isArray(box) ? box : ((box?.messages as Row[] | undefined) || [])));
  }
  let firstCall: string | null = null, firstSms: string | null = null, callsOut = 0, callsAnswered = 0, replied = false;
  for (const message of messages) {
    const at = time(message.dateAdded);
    const outbound = String(message.direction ?? "").toLowerCase() === "outbound";
    // A reply is any inbound message or call from the lead (activity entries are not replies).
    if (!outbound) { if (/SMS|CALL|EMAIL|FACEBOOK|INSTAGRAM|WHATSAPP|CHAT|GMB/i.test(String(message.messageType ?? ""))) replied = true; continue; }
    if (isCall(message)) {
      callsOut += 1;
      const call = ((message.meta as Row | undefined)?.call as Row | undefined) || {};
      if (Number(call.duration) > 0 || /completed|answered/i.test(String(call.status ?? message.status ?? ""))) callsAnswered += 1;
      if (at && (!firstCall || at < firstCall)) firstCall = at;
    } else if (isSms(message) && at && (!firstSms || at < firstSms)) firstSms = at;
  }
  return { first_call_at: firstCall, first_sms_at: firstSms, calls_out: callsOut, calls_answered: callsAnswered, replied };
}

async function syncClient(admin: ReturnType<typeof adminClient>, target: Row) {
  const clientId = String(target.client_id), token = String(target.token), locationId = String(target.location_id);
  const now = new Date().toISOString();
  let leads = 0, checked = 0;
  try {
    const contacts = await recentLeads(token, locationId);
    leads = contacts.length;
    const { data: known } = await admin.from("client_lead_followups").select("contact_id, first_call_at, checked_at").eq("client_id", clientId);
    const knownById = new Map((known || []).map((row) => [String(row.contact_id), row]));
    for (const contact of contacts) {
      const contactId = String(contact.id);
      const previous = knownById.get(contactId);
      // Already called and checked in the last 6 hours: nothing new to learn yet.
      if (previous?.first_call_at && previous.checked_at && Date.now() - new Date(previous.checked_at).getTime() < 6 * 3600000) continue;
      const activity = await contactActivity(token, locationId, contactId);
      checked += 1;
      const { error } = await admin.from("client_lead_followups").upsert({
        client_id: clientId, contact_id: contactId, lead_name: shortName(contact),
        lead_created_at: time(contact.dateAdded) || now, ...activity, checked_at: now,
      }, { onConflict: "client_id,contact_id" });
      if (error) throw error;
    }
    await admin.from("client_followup_sync_status").upsert({ client_id: clientId, ok: true, error: "", leads, checked_at: now });
  } catch (failure) {
    const status = failure instanceof GhlError ? failure.status : 0;
    const message = status === 401 || status === 403
      ? "The GHL token is missing the conversations.readonly and conversations/message.readonly scopes."
      : String((failure as Error).message || failure).slice(0, 300);
    await admin.from("client_followup_sync_status").upsert({ client_id: clientId, ok: false, error: message, leads, checked_at: now });
    return { client_id: clientId, error: message };
  }
  return { client_id: clientId, leads, checked };
}

async function syncAll(admin: ReturnType<typeof adminClient>, onlyClient?: string) {
  const { data: targets, error } = await admin.rpc("get_ghl_sync_targets", { p_client_id: onlyClient || null });
  if (error) throw error;
  const { data: active } = await admin.from("clients").select("id").eq("archived", false).in("status", ACTIVE_STATUSES);
  const activeIds = new Set((active || []).map((row) => String(row.id)));
  const results = [];
  for (const target of (targets as Row[]) || []) {
    if (!target.token || !target.location_id) continue;
    if (!onlyClient && !activeIds.has(String(target.client_id))) continue;
    results.push(await syncClient(admin, target));
  }
  return results;
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const admin = adminClient();
    const key = request.headers.get("x-tp-ops-key")?.trim() || "";
    if (!key) return json({ error: "Key required" }, 401);
    const { data: valid } = await admin.rpc("verify_integration_webhook_token", { p_integration_name: "slack_ticket_sync", p_token_sha256: await sha256(key) });
    if (valid !== true) return json({ error: "Invalid key" }, 401);
    const body = await request.json().catch(() => ({})) as { task?: string; clientId?: string; wait?: boolean };
    if (body.task !== "sync") return json({ error: "Unknown task" }, 400);
    const work = syncAll(admin, body.clientId).catch((error) => { console.error("Lead follow-up sync failed", error); return [{ error: String(error) }]; });
    if (body.wait) return json({ results: await work });
    // The scheduler's HTTP call times out at 60 s; the sync keeps running in the background.
    (globalThis as { EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil(work);
    return json({ started: true }, 202);
  } catch (error) {
    console.error("Lead follow-up failed", error);
    return json({ error: String((error as Error).message || error).slice(0, 300) }, 500);
  }
});
