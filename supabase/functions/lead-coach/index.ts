import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";

// Lead coach: helps the team talk to the client about each new lead (clients are not in Slack).
//  1. New lead (LeadConnector notice in the client channel): replies in that notice's thread with a
//     ready-to-send message for the client (WhatsApp/SMS): lead details + "call them in 5 minutes".
//  2. 2 hours later, if nothing shows the lead was handled (no appointment notice with the lead's name
//     or phone, no reply from the team in the thread), it leaves a follow-up message for the client.
//     Follow-ups only go out 8 AM–8 PM EST; leads older than 36 h are left alone.
// Both go to the lead's thread and also to the channel (reply_broadcast), mentioning the CSM team
// (onboarding/CSM department in TP OPS) so someone is notified: there is no single owner per client.
// Language: Spanish when the dossier's onboarding call language is Spanish, English otherwise.
// Test leads from team members are skipped. Runs every 5 minutes (x-tp-ops-key, 'slack_ticket_sync').

const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tp-ops-key" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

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

async function slack(method: string, params: Record<string, string>) {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("SLACK_BOT_TOKEN") || ""}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return await response.json().catch(() => ({ ok: false })) as Record<string, unknown>;
}

type Message = { ts: string; text?: string; bot_id?: string; user?: string; subtype?: string; thread_ts?: string; reply_count?: number; bot_profile?: { name?: string }; username?: string };
type Lead = { name: string; phone: string; email: string; service: string; budget: string; timeline: string };

const decode = (text: string) => text
  .replace(/<tel:[^|>]+\|([^>]+)>/g, "$1").replace(/<mailto:[^|>]+\|([^>]+)>/g, "$1").replace(/<(https?:\/\/[^|>]+)\|[^>]*>/g, "$1").replace(/<(https?:\/\/[^>]+)>/g, "$1")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/:[a-z0-9_+-]+:/g, "").replace(/[*_]/g, "");

const isLeadNotice = (message: Message) => Boolean(message.bot_id) && /\blead\b/i.test(message.text || "") && !/appointment|booked|cita/i.test(message.text || "");
const isAppointment = (message: Message) => Boolean(message.bot_id) && /appointment|booked|cita/i.test(message.text || "");

// LeadConnector notices come as "Key: value" lines or "Question?" followed by the answer.
export function parseLead(raw: string): Lead {
  const lines = decode(raw).split(/\n+/).map((line) => line.replace(/^\s*[>•\-–]\s*/, "").trim()).filter(Boolean);
  const pairs: [string, string][] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const keyValue = line.match(/^([^:|?]{2,60}?)\s*(?::|\||\s-\s)\s*\|?\s*(.*)$/);
    if (keyValue && keyValue[2].replace(/[|,\s]/g, "")) pairs.push([keyValue[1].trim(), keyValue[2].replace(/^\|\s*/, "").trim()]);
    else if (/\?$/.test(line) && lines[index + 1] && !/[?:]$/.test(lines[index + 1])) { pairs.push([line, lines[index + 1]]); index += 1; }
  }
  const pick = (pattern: RegExp) => pairs.find(([key]) => pattern.test(key))?.[1]?.trim() || "";
  let name = pick(/full\s*name|^name$|nombre/i) || [pick(/first\s*name/i), pick(/last\s*name/i)].filter(Boolean).join(" ");
  if (!name) name = (lines[0] || "").match(/\b[Ll][Ee][Aa][Dd]\b\W*(?:[—–-]\s*)?([A-Z][\w'.-]+(?:\s+[A-Z][\w'.-]+){0,3})\s*$/)?.[1] || "";
  const phone = pick(/phone|tel[eé]fono|cell/i) || (decode(raw).match(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/)?.[0] || "");
  return {
    name: name.trim(), phone: phone.trim(), email: pick(/e-?mail|correo/i),
    service: pick(/service|servicio|project|proyecto|interested|material|roof|type of/i),
    budget: pick(/budget|presupuesto/i),
    timeline: pick(/how soon|when|start|timeline|cu[aá]ndo/i),
  };
}

const firstName = (full: unknown) => String(full || "").replace(/\s+/g, " ").trim().split(" ")[0] || "";
const digits = (text: string) => text.replace(/\D/g, "").slice(-10);
const estClock = (ts: string) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(Number(ts) * 1000));
const estHour = () => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(new Date()));

function details(lead: Lead, spanish: boolean) {
  const rows = spanish
    ? [["Nombre", lead.name], ["Teléfono", lead.phone], ["Servicio", lead.service], ["Presupuesto", lead.budget], ["Para cuándo", lead.timeline]]
    : [["Name", lead.name], ["Phone", lead.phone], ["Service", lead.service], ["Budget", lead.budget], ["Timeline", lead.timeline]];
  return rows.filter(([, value]) => value).map(([label, value]) => `• ${label}: ${value}`).join("\n");
}

function newLeadDraft(owner: string, lead: Lead, spanish: boolean) {
  return spanish
    ? `¡Hola ${owner}! 🚨 Te acaba de llegar un nuevo cliente potencial:\n${details(lead, true)}\n\nLlámalo en los próximos 5 minutos: los clientes que se llaman de inmediato agendan mucho más. Si no contesta, mándale un mensaje de texto y vuelve a intentar en un rato. Avísanos cuando hables con él 👍`
    : `Hi ${owner}! 🚨 You just got a new lead:\n${details(lead, false)}\n\nPlease call them in the next 5 minutes — leads called right away are much more likely to book. If they don't pick up, send a quick text and try again shortly. Let us know once you reach them 👍`;
}

function followUpDraft(owner: string, business: string, lead: Lead, at: string, spanish: boolean) {
  const who = lead.name || (spanish ? "el cliente" : "the lead");
  const what = lead.service ? (spanish ? ` sobre ${lead.service}` : ` about ${lead.service}`) : "";
  return spanish
    ? `Hola ${owner}, ¿pudiste comunicarte con ${who}${what}? Llegó hoy a las ${at}${lead.phone ? ` (${lead.phone})` : ""}.\nSi no contestó, mándale este texto:\n“Hola ${firstName(lead.name) || ""}, le saluda ${owner} de ${business}. Recibimos su solicitud${what}. ¿Cuándo es un buen momento para llamarle?”\nY vuelve a llamar esta tarde. Avísanos cómo te fue 🙏`
    : `Hi ${owner}, were you able to reach ${who}${what}? The lead came in at ${at}${lead.phone ? ` (${lead.phone})` : ""}.\nIf they didn't answer, send them this text:\n“Hi ${firstName(lead.name) || "there"}, this is ${owner} from ${business}. We got your request${what}. When is a good time to talk?”\nAnd try calling again this afternoon. Let us know how it goes 🙏`;
}

const draftBlock = (title: string, body: string) => `${title}\n\`\`\`${body}\`\`\``;

async function run(admin: Admin) {
  const [{ data: clients }, { data: profiles }, { data: states }] = await Promise.all([
    admin.from("clients").select("id, code, business_name, owner_name, onboarding_call_language, slack_channel_link").eq("archived", false),
    admin.from("profiles").select("full_name").eq("active", true),
    admin.from("lead_coach").select("channel_id, message_ts, followed_up_at, handled_at, skipped, lead_name, lead_phone, service, budget, timeline, client_id").gte("posted_at", new Date(Date.now() - 36 * 3600000).toISOString()),
  ]);
  const team = new Set((profiles || []).map((profile) => String(profile.full_name || "").toLowerCase().split(/\s+/)[0]).filter((name) => name.length > 2));
  const known = new Map((states || []).map((row) => [`${row.channel_id}|${row.message_ts}`, row]));
  const result = { drafts: 0, followUps: 0, handled: 0, skipped: 0, errors: [] as string[] };
  const oldest = String(Math.floor(Date.now() / 1000) - 36 * 3600);
  const hour = estHour();
  const { data: csm } = await admin.rpc("onboarding_team_slack_mentions");
  const mention = String(csm || "").trim();

  for (const client of clients || []) {
    const channel = String(client.slack_channel_link || "").match(/C[A-Z0-9]{8,}/)?.[0];
    if (!channel) continue;
    const history = await slack("conversations.history", { channel, oldest, limit: "200" });
    if (!history.ok) { if (history.error !== "not_in_channel") result.errors.push(`${client.code}: ${history.error}`); continue; }
    const messages = ((history.messages || []) as Message[]).sort((a, b) => Number(a.ts) - Number(b.ts));
    const spanish = /spanish|espa/i.test(String(client.onboarding_call_language || ""));
    const owner = firstName(client.owner_name) || (spanish ? "" : "there");

    for (const message of messages.filter(isLeadNotice)) {
      const key = `${channel}|${message.ts}`;
      const state = known.get(key);
      const ageMinutes = (Date.now() / 1000 - Number(message.ts)) / 60;

      if (!state) {
        if (ageMinutes > 120) continue; // only fresh leads get the first draft
        const lead = parseLead(message.text || "");
        const isTeam = /\btest\b/i.test(message.text || "") || (lead.name && team.has(lead.name.toLowerCase().split(/\s+/)[0]));
        await admin.from("lead_coach").insert({
          channel_id: channel, message_ts: message.ts, client_id: client.id, posted_at: new Date(Number(message.ts) * 1000).toISOString(),
          lead_name: lead.name, lead_phone: lead.phone, service: lead.service, budget: lead.budget, timeline: lead.timeline,
          skipped: isTeam ? "team or test lead" : "", drafted_at: isTeam ? null : new Date().toISOString(),
        });
        if (isTeam) { result.skipped += 1; continue; }
        const title = spanish ? ":speech_balloon: *Mensaje sugerido para el cliente* (cópialo y envíalo por WhatsApp o texto):" : ":speech_balloon: *Suggested message for the client* (copy and send by WhatsApp or text):";
        await slack("chat.postMessage", { channel, thread_ts: message.ts, reply_broadcast: "true", text: draftBlock(`${mention} ${title}`.trim(), newLeadDraft(owner, lead, spanish)), unfurl_links: "false" });
        result.drafts += 1;
        continue;
      }

      if (state.skipped || state.followed_up_at || state.handled_at || ageMinutes < 120) continue;
      // Handled? An appointment notice with the lead's name or phone, or a person replying in the lead's thread.
      const lead: Lead = { name: state.lead_name || "", phone: state.lead_phone || "", email: "", service: state.service || "", budget: state.budget || "", timeline: state.timeline || "" };
      const phone = digits(lead.phone);
      const nameRe = lead.name ? new RegExp(lead.name.split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
      const booked = messages.some((other) => Number(other.ts) > Number(message.ts) && isAppointment(other)
        && ((phone && digits(decode(other.text || "")).includes(phone)) || (phone && decode(other.text || "").replace(/\D/g, "").includes(phone)) || (nameRe && nameRe.test(other.text || ""))));
      let replied = false;
      if (!booked && (message.reply_count || 0) > 0) {
        const replies = await slack("conversations.replies", { channel, ts: message.ts, limit: "50" });
        replied = ((replies.messages || []) as Message[]).some((reply) => reply.ts !== message.ts && !reply.bot_id && reply.user);
      }
      if (booked || replied) {
        await admin.from("lead_coach").update({ handled_at: new Date().toISOString() }).eq("channel_id", channel).eq("message_ts", message.ts);
        result.handled += 1;
        continue;
      }
      if (hour < 8 || hour >= 20) continue; // follow-ups wait for 8 AM–8 PM EST
      const title = spanish ? ":hourglass: *Sin cita después de 2 horas* · mensaje sugerido para el cliente:" : ":hourglass: *No appointment after 2 hours* · suggested follow-up for the client:";
      await slack("chat.postMessage", { channel, thread_ts: message.ts, reply_broadcast: "true", text: draftBlock(`${mention} ${title}`.trim(), followUpDraft(owner || "", String(client.business_name || ""), lead, estClock(message.ts), spanish)), unfurl_links: "false" });
      await admin.from("lead_coach").update({ followed_up_at: new Date().toISOString() }).eq("channel_id", channel).eq("message_ts", message.ts);
      result.followUps += 1;
    }
  }
  return result;
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const admin = adminClient();
    const { data: valid } = await admin.rpc("verify_integration_webhook_token", { p_integration_name: "slack_ticket_sync", p_token_sha256: await sha256(request.headers.get("x-tp-ops-key")?.trim() || "") });
    if (valid !== true) return json({ error: "Invalid key" }, 401);
    if (!Deno.env.get("SLACK_BOT_TOKEN")) return json({ error: "SLACK_BOT_TOKEN is not configured" }, 400);
    return json(await run(admin));
  } catch (error) {
    console.error("Lead coach failed", error);
    return json({ error: String((error as Error).message || error).slice(0, 300) }, 500);
  }
});
