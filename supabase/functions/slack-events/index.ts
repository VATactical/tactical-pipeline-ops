import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";

// Slack Events API endpoint for the TP OPS app (Event Subscriptions → Request URL).
// Answers Slack's URL check and handles @TP OPS mentions, replying in the message's thread:
//   @TP OPS status [C28]          client summary (status, Meta, leads, budget/targeting, open tickets)
//   @TP OPS dossier [C28]         targeting info for the media buyer
//   @TP OPS budget [C28] 30       sets the daily budget
//   @TP OPS radius [C28] 20       sets the targeting radius (miles)
//   @TP OPS address [C28] <text>  sets the ads targeting address
//   @TP OPS help
// In a client channel the client is that channel's; elsewhere write the code (C28).
// Anything else is saved in the client's log (bitácora) as a request for the team, and the bot says so.
// Slack signs every request: checked with SLACK_SIGNING_SECRET. Replies use SLACK_BOT_TOKEN.

const APP_URL = Deno.env.get("TP_OPS_APP_URL") || "https://ops.tacticalpipeline.com";
const encoder = new TextEncoder();

function adminClient() {
  const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY") || secretKeys.default;
  if (!key) throw new Error("Supabase server credential is unavailable.");
  return createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
type Admin = ReturnType<typeof adminClient>;

async function validSignature(request: Request, body: string) {
  const secret = Deno.env.get("SLACK_SIGNING_SECRET") || "";
  const timestamp = request.headers.get("x-slack-request-timestamp") || "";
  const signature = request.headers.get("x-slack-signature") || "";
  if (!secret || !timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`)));
  const expected = `v0=${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let index = 0; index < expected.length; index += 1) diff |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  return diff === 0;
}

async function post(channel: string, threadTs: string, text: string) {
  await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("SLACK_BOT_TOKEN") || ""}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false }),
  });
}

type Mention = { channel: string; ts: string; thread_ts?: string; user: string; text: string };
type Client = Record<string, unknown> & { id: string; code: string; business_name: string };

const money = (value: unknown) => Number(value) > 0 ? `$${Number(value)}/day` : "not set";
const clean = (text: string) => text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, " ").replace(/<(https?:\/\/[^|>]+)\|[^>]*>/g, "$1").replace(/<(https?:\/\/[^>]+)>/g, "$1")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();

async function findClient(admin: Admin, channel: string, text: string): Promise<Client | null> {
  const code = text.match(/\bC(\d{1,3})\b/i);
  if (code) {
    const { data } = await admin.from("clients").select("*").ilike("code", `C${Number(code[1])}`).limit(1);
    if (data?.[0]) return data[0] as Client;
  }
  const { data } = await admin.from("clients").select("*").ilike("slack_channel_link", `%${channel}%`).order("archived").limit(1);
  return (data?.[0] as Client) || null;
}

async function summary(admin: Admin, client: Client) {
  const [{ data: meta }, { data: tickets }, { data: leads }] = await Promise.all([
    admin.from("client_meta_status").select("account_status_label, active_ads, error").eq("client_id", client.id).maybeSingle(),
    admin.from("ticket_clients").select("tickets(ticket_number, title, status)").eq("client_id", client.id),
    admin.from("client_lead_notices").select("posted_at").eq("client_id", client.id).eq("kind", "lead").gte("posted_at", new Date(Date.now() - 7 * 86400000).toISOString()),
  ]);
  const open = ((tickets || []) as { tickets: { ticket_number: string; title: string; status: string } | null }[])
    .map((row) => row.tickets).filter((ticket) => ticket && !["Resolved", "Closed"].includes(ticket.status)) as { ticket_number: string; title: string }[];
  const metaLine = meta?.error ? "Meta: can't read the ad account (not assigned to TpOps)"
    : meta ? `Meta: ${meta.account_status_label || "?"} · ${meta.active_ads ?? 0} active ads` : "Meta: no ad account checked yet";
  return [
    `*${client.code} ${client.business_name}* · ${client.status}${client.archived ? " (archived)" : ""}`,
    `• ${metaLine}`,
    `• Leads in Slack (7 days): ${(leads || []).length}`,
    `• Budget: ${money(client.daily_budget)} · Conversion: ${client.conversion_location || "not set"}`,
    `• Targeting: ${client.ads_targeting_address || "address missing"} · ${client.targeting_radius_miles ? `${client.targeting_radius_miles} mi` : "radius missing"}`,
    open.length ? `• Open tickets: ${open.map((ticket) => `${ticket.ticket_number} ${ticket.title}`).join(" | ")}` : "• Open tickets: none",
    `<${APP_URL}/clientes/${client.id}|Open in TP OPS>`,
  ].join("\n");
}

function dossier(client: Client) {
  return [
    `*${client.code} ${client.business_name}* · targeting from the TP OPS dossier`,
    `• Address: ${client.ads_targeting_address || "missing"} · Radius: ${client.targeting_radius_miles ? `${client.targeting_radius_miles} mi` : "missing"}`,
    `• Daily budget: ${money(client.daily_budget)} · Conversion: ${client.conversion_location || "not set"}`,
    `• Services: ${String(client.services || "—").replace(/\s*\n\s*/g, ", ")}`,
    `• Offer: ${client.offer || "—"}`,
    client.ad_strategy ? `• Strategy: ${String(client.ad_strategy).replace(/\n/g, " ")}` : "",
    client.kpi ? `• KPI: ${client.kpi}` : "",
    missingLine(client),
    `<${APP_URL}/clientes/${client.id}|Open in TP OPS>`,
  ].filter(Boolean).join("\n");
}

// What a media buyer still needs before building the campaign.
function missingLine(client: Client) {
  const missing: string[] = [];
  const address = String(client.ads_targeting_address || "");
  if (!address) missing.push("targeting address");
  else if (!/\b[A-Z]{2}\s+\d{5}\b/i.test(address)) missing.push("full targeting address (city, state, ZIP)");
  if (!client.targeting_radius_miles) missing.push("radius");
  if (!(Number(client.daily_budget) > 0)) missing.push("daily budget");
  if (!client.conversion_location) missing.push("Instant Form or landing page");
  if (!String(client.meta_ad_account_id || "").trim()) missing.push("Meta ad account ID");
  return missing.length ? `:warning: Missing in the dossier: ${missing.join(", ")}.` : ":white_check_mark: Dossier has everything needed to build the campaign.";
}

// Questions answered from the dossier, in English or Spanish.
const ASK_DOSSIER = /\b(data|datos|info|information|informaci[oó]n|details|detalles|targeting|segmentaci[oó]n|budget|presupuesto|address|direcci[oó]n|radius|radio|location|ubicaci[oó]n|zip|kpi|cpl|strategy|estrategia|offer|oferta|services|servicios)\b/i;
const ASK_STATUS = /\b(status|estado|how\s*(?:is|'s)|c[oó]mo\s+va|update\s+on|leads?|tickets?|meta)\b/i;


// ---------- Free text: dossier values written the way the team writes them (no AI) ----------
// "Daily Budget - we are starting with $30 a day", "Target monthly KPI - 25 leads, 12-15 appointments",
// "NO CPL higher than $20-25", "Advertising strategy - instant form for …", "20 mile radius", a US address.
const ADDRESS = /\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s){0,5}(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Ct|Court|Pl|Place|Hwy|Highway|Pkwy|Parkway|Ter|Terrace|Cir|Circle|Trl|Trail)\.?(?:,?\s*(?:Suite|Ste|Unit|Apt|#)\s*[\w-]+)?,?\s+[A-Za-z .'-]{2,40},\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/i;

export function extractDossier(raw: string) {
  const text = clean(raw);
  const lines = raw.split(/\n+/).map((line) => clean(line)).filter(Boolean);
  const found: Record<string, unknown> = {};
  const budget = text.match(/\$\s?(\d{1,5}(?:\.\d{1,2})?)\s*(?:usd\s*)?(?:\/\s*day|a\s*day|per\s*day|daily|al\s*d[ií]a|diarios?)/i)
    || text.match(/daily\s*(?:ad\s*)?(?:budget|spend|ad\s*spend)\D{0,30}\$?\s?(\d{1,5}(?:\.\d{1,2})?)/i)
    || text.match(/presupuesto\s*diario\D{0,30}\$?\s?(\d{1,5}(?:\.\d{1,2})?)/i);
  if (budget && Number(budget[1]) >= 5 && Number(budget[1]) <= 5000) found.daily_budget = Number(budget[1]);
  const radius = text.match(/\b(\d{1,3})\s*-?\s*(?:mi|miles?|millas?)\b/i);
  if (radius && /radi|mile|milla/i.test(text) && Number(radius[1]) >= 1 && Number(radius[1]) <= 500) found.targeting_radius_miles = Number(radius[1]);
  const address = text.match(ADDRESS);
  if (address) found.ads_targeting_address = address[0].replace(/\s+/g, " ");
  if (/instant\s*form|formulario instant/i.test(text)) found.conversion_location = "Instant Form";
  else if (/landing\s*page/i.test(text)) found.conversion_location = "Landing page";
  const kpi = lines.filter((line) => /\bkpi\b|leads?\s*(?:per|a|\/)\s*month|monthly|appointments?|citas|\bcpl\b/i.test(line) && !/\$\s?\d+\s*(?:a|per|\/)\s*day/i.test(line));
  if (kpi.length) found.kpi = kpi.map((line) => line.replace(/^[-•*\s]+/, "")).join(" · ").slice(0, 500);
  const strategy = lines.filter((line) => /strateg|estrategia/i.test(line));
  if (strategy.length) found.ad_strategy = strategy.map((line) => line.replace(/^(?:advertising\s+)?strateg\w*\s*[-:–]?\s*/i, "").replace(/^estrategia\s*[-:–]?\s*/i, "")).join(" · ").slice(0, 1000);
  const offer = lines.find((line) => /^\W*(?:offer|oferta)\b/i.test(line));
  if (offer) found.offer = offer.replace(/^\W*(?:offer|oferta)\s*[-:–]?\s*/i, "").slice(0, 300);
  return found;
}

const LABELS: Record<string, string> = {
  daily_budget: "Daily budget", targeting_radius_miles: "Radius", ads_targeting_address: "Address",
  conversion_location: "Conversion", kpi: "KPI", ad_strategy: "Strategy", offer: "Offer",
};
const shown = (key: string, value: unknown) => key === "daily_budget" ? `$${value}/day` : key === "targeting_radius_miles" ? `${value} mi` : String(value || "—");

// The message the person points at ("update this info"): the thread's parent, or their previous message.
async function previousText(channel: string, event: Mention) {
  const token = Deno.env.get("SLACK_BOT_TOKEN") || "";
  const call = (method: string, params: Record<string, string>) => fetch(`https://slack.com/api/${method}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params),
  }).then((response) => response.json()).catch(() => ({}));
  if (event.thread_ts && event.thread_ts !== event.ts) {
    const replies = await call("conversations.replies", { channel, ts: event.thread_ts, latest: event.ts, inclusive: "false", limit: "20" });
    return ((replies.messages || []) as { text?: string; user?: string }[]).map((message) => message.text || "").join("\n");
  }
  const history = await call("conversations.history", { channel, latest: event.ts, inclusive: "false", limit: "5" });
  const messages = ((history.messages || []) as { text?: string; user?: string; ts: string }[]);
  const mine = messages.filter((message) => message.user === event.user).slice(0, 2);
  return (mine.length ? mine : messages.slice(0, 1)).map((message) => message.text || "").reverse().join("\n");
}

const HELP = [
  "*TP OPS commands* (in a client channel the client is that channel; elsewhere add the code, e.g. C28):",
  "• `@TP OPS status` – status, Meta, leads, targeting and open tickets",
  "• `@TP OPS dossier` – targeting info for the media buyer",
  "• `@TP OPS budget 30` – daily budget",
  "• `@TP OPS radius 20` – targeting radius in miles",
  "• `@TP OPS address 41 Mulberry St, Asheville, NC 28801` – targeting address",
  "• Ask in your words: `@TP OPS give me the data for this campaign`, `@TP OPS what's the budget?`, `@TP OPS dame los datos` – I answer from the dossier",
  "• `@TP OPS update the dossier` under (or in) a message with budget, KPI, CPL, strategy, radius or address – I fill it in",
  "Anything else is saved in the client's log for the team.",
].join("\n");

async function handleMention(admin: Admin, event: Mention) {
  const thread = event.thread_ts || event.ts;
  const text = clean(event.text);
  const { data: author } = await admin.from("profiles").select("id, full_name, role, permissions, active").ilike("slack_contact", `%${event.user}%`).limit(1).maybeSingle();
  const canEdit = Boolean(author?.active && (author.role === "superadmin" || (author.permissions as Record<string, boolean> | null)?.clients_edit));
  const command = text.replace(/^\W+/, "").match(/^(help|status|dossier|budget|radius|address)\b\s*(.*)$/i);
  if (command?.[1].toLowerCase() === "help") return post(event.channel, thread, HELP);

  const client = await findClient(admin, event.channel, text);
  if (!client) return post(event.channel, thread, "I couldn't tell which client this is. Write the code, e.g. `@TP OPS status C28`.\n" + HELP);
  const name = command?.[1].toLowerCase();
  const rest = (command?.[2] || "").replace(new RegExp(`\\b${client.code}\\b`, "i"), "").trim();

  if (name === "status") return post(event.channel, thread, await summary(admin, client));
  if (name === "dossier") return post(event.channel, thread, dossier(client));
  if (name === "budget" || name === "radius" || name === "address") {
    if (!canEdit) return post(event.channel, thread, ":lock: Only TP OPS users who can edit clients can change the dossier from Slack.");
    let change: Record<string, unknown> = {};
    if (name === "budget") { const value = Number(rest.match(/\d+(?:\.\d+)?/)?.[0]); if (!(value >= 1 && value <= 5000)) return post(event.channel, thread, "Write the daily budget in dollars, e.g. `@TP OPS budget 30`."); change = { daily_budget: value }; }
    if (name === "radius") { const value = Number(rest.match(/\d+/)?.[0]); if (!(value >= 1 && value <= 500)) return post(event.channel, thread, "Write the radius in miles, e.g. `@TP OPS radius 20`."); change = { targeting_radius_miles: value }; }
    if (name === "address") { if (rest.length < 5) return post(event.channel, thread, "Write the full address, e.g. `@TP OPS address 41 Mulberry St, Asheville, NC 28801`."); change = { ads_targeting_address: rest.slice(0, 300) }; }
    const { error } = await admin.from("clients").update({ ...change, updated_at: new Date().toISOString() }).eq("id", client.id);
    if (error) return post(event.channel, thread, `:x: Couldn't update the dossier: ${error.message}`);
    await admin.from("client_comments").insert({ client_id: client.id, author_id: author?.id || null, kind: "update", body: `Dossier updated from Slack by ${author?.full_name || "Slack"}: ${Object.entries(change).map(([key, value]) => `${key} = ${value}`).join(", ")}` });
    const { data: fresh } = await admin.from("clients").select("*").eq("id", client.id).single();
    return post(event.channel, thread, `:white_check_mark: Updated.\n${dossier((fresh || client) as Client)}`);
  }

  // Free text: dossier values in this message or the one it points at.
  // The message the mention points at is only read when the person asks to update/save something.
  // A question ("is the budget $30 a day?", "dame los datos") never changes the dossier; "can you update this?" does.
  const wantsUpdate = /\b(update|actualiz\w*|save|guarda\w*|add|agrega\w*|fill|llena\w*)\b(?!\s+on\b).*\b(dossier|info|information|this|that|data|datos|esto|esta|eso)\b/i.test(text);
  const asking = !wantsUpdate && /\?|^(what|which|how|where|is|are|do|does|can|could|cu[aá]l|qu[eé]|c[oó]mo|d[oó]nde|dame|give|show|send|tell)\b/i.test(text);
  let found: Record<string, unknown> = asking ? {} : extractDossier(event.text);
  if (wantsUpdate) found = { ...extractDossier(await previousText(event.channel, event)), ...found };
  if (Object.keys(found).length) {
    if (!canEdit) return post(event.channel, thread, ":lock: Only TP OPS users who can edit clients can change the dossier from Slack.");
    const before = Object.fromEntries(Object.keys(found).map((key) => [key, client[key]]));
    const { error } = await admin.from("clients").update({ ...found, updated_at: new Date().toISOString() }).eq("id", client.id);
    if (error) return post(event.channel, thread, `:x: Couldn't update the dossier: ${error.message}`);
    const lines = Object.entries(found).map(([key, value]) => `• ${LABELS[key] || key}: ${shown(key, value)}`);
    await admin.from("client_comments").insert({ client_id: client.id, author_id: author?.id || null, kind: "update",
      body: `Dossier updated from Slack by ${author?.full_name || "Slack"}:\n${lines.join("\n")}\nBefore: ${Object.entries(before).map(([key, value]) => `${LABELS[key] || key} = ${shown(key, value)}`).join(" · ")}` });
    return post(event.channel, thread, `:white_check_mark: Dossier updated for *${client.code} ${client.business_name}*:\n${lines.join("\n")}\nAnything wrong? Fix it in TP OPS (previous values are in the client log). <${APP_URL}/clientes/${client.id}|Open in TP OPS>`);
  }

  // Questions: "give me the data for this campaign", "what's the budget?", "dame los datos", "cómo va C28?".
  if (ASK_DOSSIER.test(text)) return post(event.channel, thread, dossier(client));
  if (ASK_STATUS.test(text) || /\?\s*$/.test(text)) return post(event.channel, thread, await summary(admin, client));

  // Nothing recognised: keep it in the client's log so the team sees it in TP OPS.
  const link = `${Deno.env.get("SLACK_WORKSPACE_URL") || "https://tacticalpipel-cck5989.slack.com"}/archives/${event.channel}/p${event.ts.replace(".", "")}`;
  await admin.from("client_comments").insert({ client_id: client.id, author_id: author?.id || null, kind: "update", body: `Request in Slack from ${author?.full_name || "Slack"}: ${text}\n${link}` });
  return post(event.channel, thread, `:memo: Saved in ${client.code}'s log in TP OPS so the team can act on it.\nTip: I can do these myself — \`budget 30\`, \`radius 20\`, \`address …\`, \`status\`, \`dossier\`.`);
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const body = await request.text();
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(body); } catch { return new Response("Bad payload", { status: 400 }); }
  if (!(await validSignature(request, body))) return new Response("Invalid signature", { status: 401 });
  if (payload.type === "url_verification") return new Response(String(payload.challenge || ""), { headers: { "Content-Type": "text/plain" } });
  // Slack retries if we are slow; the first delivery already did the work.
  if (request.headers.get("x-slack-retry-num")) return new Response("", { status: 200 });

  const event = payload.event as (Mention & { type?: string; bot_id?: string }) | undefined;
  if (payload.type === "event_callback" && event?.type === "app_mention" && !event.bot_id) {
    const admin = adminClient();
    const { error } = await admin.from("slack_outbox").insert({ kind: "client_comment", channel_id: event.channel, body: "mention", status: "sent", dedupe_key: `mention:${event.channel}:${event.ts}` });
    if (!error) {
      const work = handleMention(admin, event).catch((failure) => console.error("Mention failed", failure));
      // deno-lint-ignore no-explicit-any
      const runtime = (globalThis as any).EdgeRuntime;
      if (runtime?.waitUntil) runtime.waitUntil(work); else await work;
    }
  }
  return new Response("", { status: 200 });
});
