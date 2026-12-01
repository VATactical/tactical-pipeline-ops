import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";

// Lead coach: helps the team talk to the client about each new lead (clients are not in Slack).
//  1. New lead (LeadConnector notice in the client channel): replies in that notice's thread with a
//     ready-to-send message for the client (WhatsApp/SMS): lead details + "call them in 5 minutes".
//  2. 2 hours later, if nothing shows the lead was handled (no appointment notice with the lead's name
//     or phone, no reply from the team in the thread), it leaves a follow-up message for the client.
//     Follow-ups only go out 8 AM–8 PM EST; leads older than 36 h are left alone. Clients whose GHL calls
//     TP OPS already reads skip it (they get the "lead not called" alert instead).
//  3. Keeps every lead with its status for Ads → Leads: appointment booked (LeadConnector notice with the
//     lead's name/phone) or contacted (a person replied in the lead's thread). { "backfill_days": 30 } loads
//     older leads without posting anything. GHL leads whose notice never reached Slack are added too
//     (channel_id "ghl", message_ts = GHL contact id).
// Both go to the lead's thread and also to the channel (reply_broadcast), mentioning the CSM team
// (onboarding/CSM department in TP OPS) so someone is notified: there is no single owner per client.
//  4. Appointment booked (LeadConnector notice): replies with a ready-to-send message for the client with the
//     appointment details and "confirm the visit the day before" (once per notice, only fresh notices).
// Language: Spanish unless the dossier's onboarding call language says English (most clients speak Spanish).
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

// Lead notices come from LeadConnector/GHL (or Make). TP OPS' and Viktor's own posts mention leads too: never count them.
let OWN_BOT = "";
const fromLeadSource = (message: Message) => Boolean(message.bot_id) && message.bot_id !== OWN_BOT && !/tp\s*ops|viktor/i.test(`${message.bot_profile?.name || ""} ${message.username || ""}`);
// The notice type comes from its title (first line): lead notices can mention "booked appointments" in the footer.
const noticeTitle = (message: Message) => decode(message.text || "").split("\n").map((line) => line.trim()).find(Boolean) || "";
const isAppointment = (message: Message) => fromLeadSource(message) && /appointment|booked|cita|agendad/i.test(noticeTitle(message));
const isLeadNotice = (message: Message) => fromLeadSource(message) && /\blead\b/i.test(message.text || "") && !isAppointment(message) && !/not called/i.test(message.text || "");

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

// Appointment notices use emoji rows (":bust_in_silhouette: Joe", ":spiral_calendar_pad: Dec 3 at 10:00 AM") or "Key: value" lines.
type Appointment = { name: string; phone: string; address: string; when: string };
export function parseAppointment(raw: string): Appointment {
  const result: Appointment = { name: "", phone: "", address: "", when: "" };
  const fields: [RegExp, keyof Appointment][] = [
    [/^:(bust_in_silhouette|adult|person[a-z_]*):/, "name"], [/^:(telephone_receiver|telephone|phone|iphone):/, "phone"],
    [/^:(house|house_with_garden|round_pushpin):/, "address"], [/^:(spiral_calendar_pad|spiral_calendar|clock\d*|alarm_clock):/, "when"],
  ];
  for (const rawLine of (raw || "").split(/\n+/).slice(1)) { // the first line is the title
    const line = rawLine.replace(/^\s*(&gt;|>)\s*/, "").trim();
    const field = fields.find(([pattern]) => pattern.test(line))?.[1];
    if (!field) continue;
    const value = decode(line).replace(/^[^:]{1,20}:\s*/, (key) => /\d/.test(key) ? key : "").trim();
    if (value.replace(/\bat\b/gi, "").trim() && !result[field]) result[field] = value;
  }
  const keyed = parseLead(raw);
  result.name ||= keyed.name;
  result.phone ||= keyed.phone;
  if (!result.when) result.when = decode(raw).split(/\n+/).map((line) => line.replace(/^\s*>\s*/, "").trim()).find((line) => /^(date|fecha|when|time|hora|appointment time)\s*:/i.test(line))?.replace(/^[^:]+:\s*/, "") || "";
  return result;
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

function appointmentDraft(owner: string, appointment: Appointment, spanish: boolean) {
  const rows = (spanish
    ? [["Cliente", appointment.name], ["Teléfono", appointment.phone], ["Fecha y hora", appointment.when], ["Dirección", appointment.address]]
    : [["Customer", appointment.name], ["Phone", appointment.phone], ["Date & time", appointment.when], ["Address", appointment.address]])
    .filter(([, value]) => value).map(([label, value]) => `• ${label}: ${value}`).join("\n");
  if (spanish) {
    return `¡Hola ${owner}! 📅 Tienes una nueva cita agendada${rows ? `:\n${rows}` : ". Revisa los detalles en tu calendario de LeadConnector."}\n\nConfírmale la visita al cliente un día antes (llamada o texto) y llega puntual: las citas confirmadas se cierran mucho más. Si necesitas cambiar la hora, avísanos y la reagendamos. ¡Mucho éxito! 💪`;
  }
  return `Hi ${owner}! 📅 You have a new appointment booked${rows ? `:\n${rows}` : ". Check the details in your LeadConnector calendar."}\n\nPlease confirm the visit with the homeowner the day before (call or text) and be on time — confirmed appointments close much better. If you need a different time, let us know and we'll reschedule. Good luck! 💪`;
}

const draftBlock = (title: string, body: string) => `${title}\n\`\`\`${body}\`\`\``;

async function run(admin: Admin, backfillDays = 0) {
  const lookbackHours = backfillDays > 0 ? Math.min(backfillDays, 90) * 24 : 36;
  const since = new Date(Date.now() - lookbackHours * 3600000).toISOString();
  const [{ data: clients }, { data: profiles }, { data: states }, { data: ghl }, { data: answered }] = await Promise.all([
    admin.from("clients").select("id, code, business_name, owner_name, onboarding_call_language, slack_channel_link").eq("archived", false),
    admin.from("profiles").select("full_name").eq("active", true),
    admin.from("lead_coach").select("channel_id, message_ts, followed_up_at, contacted_at, appointment_at, skipped, lead_name, lead_phone, service, budget, timeline, client_id").gte("posted_at", since),
    admin.from("client_lead_followups").select("client_id").gte("checked_at", new Date(Date.now() - 86400000).toISOString()),
    admin.from("lead_coach_appointments").select("channel_id, message_ts").gte("posted_at", since),
  ]);
  const answeredAppointments = new Set((answered || []).map((row) => `${row.channel_id}|${row.message_ts}`));
  const team = new Set((profiles || []).map((profile) => String(profile.full_name || "").toLowerCase().split(/\s+/)[0]).filter((name) => name.length > 2));
  const known = new Map((states || []).map((row) => [`${row.channel_id}|${row.message_ts}`, row]));
  // Clients whose GHL calls TP OPS already reads get the "lead not called" alert from that; no second follow-up here.
  const ghlTracked = new Set((ghl || []).map((row) => row.client_id));
  const result = { recorded: 0, drafts: 0, appointmentDrafts: 0, followUps: 0, booked: 0, contacted: 0, skipped: 0, errors: [] as string[] };
  const oldest = String(Math.floor(Date.now() / 1000) - lookbackHours * 3600);
  const hour = estHour();
  const me = await slack("auth.test", {});
  OWN_BOT = String(me.bot_id || "");
  const { data: csm } = await admin.rpc("onboarding_team_slack_mentions");
  const mention = String(csm || "").trim();

  for (const client of clients || []) {
    const channel = String(client.slack_channel_link || "").match(/C[A-Z0-9]{8,}/)?.[0];
    if (!channel) continue;
    const messages: Message[] = [];
    let cursor = "";
    for (let page = 0; page < 10; page += 1) {
      const history = await slack("conversations.history", { channel, oldest, limit: "200", ...(cursor ? { cursor } : {}) });
      if (!history.ok) { if (history.error !== "not_in_channel") result.errors.push(`${client.code}: ${history.error}`); break; }
      messages.push(...((history.messages || []) as Message[]));
      cursor = String((history.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || "");
      if (!history.has_more || !cursor) break;
    }
    messages.sort((a, b) => Number(a.ts) - Number(b.ts));
    const spanish = !/english|ingl[eé]s/i.test(String(client.onboarding_call_language || ""));
    const owner = firstName(client.owner_name) || (spanish ? "" : "there");

    // Appointment booked: one suggested message for the client per fresh notice.
    for (const notice of backfillDays ? [] : messages.filter(isAppointment)) {
      if (answeredAppointments.has(`${channel}|${notice.ts}`)) continue;
      if ((Date.now() / 1000 - Number(notice.ts)) / 60 > 120) continue;
      const appointment = parseAppointment(notice.text || "");
      const { error } = await admin.from("lead_coach_appointments").insert({
        channel_id: channel, message_ts: notice.ts, client_id: client.id, posted_at: new Date(Number(notice.ts) * 1000).toISOString(),
        lead_name: appointment.name, lead_phone: appointment.phone, appointment_when: appointment.when, drafted_at: new Date().toISOString(),
      });
      if (error) { result.errors.push(`${client.code}: ${error.message}`); continue; }
      const title = spanish ? ":calendar: *Cita agendada* · mensaje sugerido para el cliente (cópialo y envíalo por WhatsApp o texto):" : ":calendar: *Appointment booked* · suggested message for the client (copy and send by WhatsApp or text):";
      await slack("chat.postMessage", { channel, thread_ts: notice.ts, reply_broadcast: "true", text: draftBlock(`${mention} ${title}`.trim(), appointmentDraft(owner, appointment, spanish)), unfurl_links: "false" });
      result.appointmentDrafts += 1;
    }

    const leadNotices = messages.filter(isLeadNotice);
    if (backfillDays) {
      // Rows recorded from messages that are not lead notices (e.g. TP OPS' own alerts) are removed.
      const valid = new Set(leadNotices.map((message) => message.ts));
      const stale = (states || []).filter((row) => row.channel_id === channel && !valid.has(row.message_ts)).map((row) => row.message_ts);
      if (stale.length) await admin.from("lead_coach").delete().eq("channel_id", channel).in("message_ts", stale);
    }

    for (const message of leadNotices) {
      const key = `${channel}|${message.ts}`;
      let state = known.get(key);
      const ageMinutes = (Date.now() / 1000 - Number(message.ts)) / 60;

      if (!state) {
        const lead = parseLead(message.text || "");
        const isTeam = /\btest\b/i.test(message.text || "") || (lead.name && team.has(lead.name.toLowerCase().split(/\s+/)[0]));
        const draft = !isTeam && !backfillDays && ageMinutes <= 120; // only fresh leads get the first draft
        const row = {
          channel_id: channel, message_ts: message.ts, client_id: client.id, posted_at: new Date(Number(message.ts) * 1000).toISOString(),
          lead_name: lead.name, lead_phone: lead.phone, email: lead.email, service: lead.service, budget: lead.budget, timeline: lead.timeline,
          skipped: isTeam ? "team or test lead" : "", drafted_at: draft ? new Date().toISOString() : null,
          followed_up_at: draft ? null : (isTeam || ageMinutes > 120 ? new Date().toISOString() : null),
        };
        const { error } = await admin.from("lead_coach").insert(row);
        if (error) { result.errors.push(`${client.code}: ${error.message}`); continue; }
        result.recorded += 1;
        state = { ...row, contacted_at: null, appointment_at: null } as typeof state;
        if (isTeam) { result.skipped += 1; continue; }
        if (draft) {
          const title = spanish ? ":speech_balloon: *Mensaje sugerido para el cliente* (cópialo y envíalo por WhatsApp o texto):" : ":speech_balloon: *Suggested message for the client* (copy and send by WhatsApp or text):";
          await slack("chat.postMessage", { channel, thread_ts: message.ts, reply_broadcast: "true", text: draftBlock(`${mention} ${title}`.trim(), newLeadDraft(owner, lead, spanish)), unfurl_links: "false" });
          result.drafts += 1;
        }
      }
      if (!state || state.skipped || state.appointment_at) continue;

      // Status: an appointment notice with the lead's name or phone → booked; a person replying in the lead's thread → contacted.
      const lead: Lead = { name: state.lead_name || "", phone: state.lead_phone || "", email: "", service: state.service || "", budget: state.budget || "", timeline: state.timeline || "" };
      const phone = digits(lead.phone);
      const nameRe = lead.name ? new RegExp(lead.name.split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
      const appointment = messages.find((other) => Number(other.ts) > Number(message.ts) && isAppointment(other)
        && ((phone && decode(other.text || "").replace(/\D/g, "").includes(phone)) || (nameRe && nameRe.test(other.text || ""))));
      if (appointment) {
        await admin.from("lead_coach").update({ appointment_at: new Date(Number(appointment.ts) * 1000).toISOString(), handled_at: new Date().toISOString() }).eq("channel_id", channel).eq("message_ts", message.ts);
        result.booked += 1;
        continue;
      }
      if (!state.contacted_at && (message.reply_count || 0) > 0) {
        const replies = await slack("conversations.replies", { channel, ts: message.ts, limit: "50" });
        const human = ((replies.messages || []) as Message[]).find((reply) => reply.ts !== message.ts && !reply.bot_id && reply.user);
        if (human) {
          await admin.from("lead_coach").update({ contacted_at: new Date(Number(human.ts) * 1000).toISOString(), handled_at: new Date().toISOString() }).eq("channel_id", channel).eq("message_ts", message.ts);
          (state as Record<string, unknown>).contacted_at = human.ts;
          result.contacted += 1;
        }
      }

      if (backfillDays || state.followed_up_at || state.contacted_at || ageMinutes < 120 || ageMinutes > 36 * 60) continue;
      if (ghlTracked.has(client.id)) continue;
      if (hour < 8 || hour >= 20) continue; // follow-ups wait for 8 AM–8 PM EST
      const title = spanish ? ":hourglass: *Sin cita después de 2 horas* · mensaje sugerido para el cliente:" : ":hourglass: *No appointment after 2 hours* · suggested follow-up for the client:";
      await slack("chat.postMessage", { channel, thread_ts: message.ts, reply_broadcast: "true", text: draftBlock(`${mention} ${title}`.trim(), followUpDraft(owner || "", String(client.business_name || ""), lead, estClock(message.ts), spanish)), unfurl_links: "false" });
      await admin.from("lead_coach").update({ followed_up_at: new Date().toISOString() }).eq("channel_id", channel).eq("message_ts", message.ts);
      result.followUps += 1;
    }
  }
  // Leads GHL has but no LeadConnector notice reached Slack (notification gap): add them so nothing is missed.
  const { data: ghlLeads } = await admin.from("client_lead_followups").select("client_id, contact_id, lead_name, lead_created_at").gte("lead_created_at", since);
  const { data: recorded } = await admin.from("lead_coach").select("client_id, lead_name, posted_at, channel_id, message_ts").gte("posted_at", new Date(Date.now() - (lookbackHours + 3) * 3600000).toISOString());
  const norm = (text: unknown) => String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  for (const row of ghlLeads || []) {
    const at = Date.parse(row.lead_created_at);
    const seen = (recorded || []).some((lead) => (lead.channel_id === "ghl" && lead.message_ts === row.contact_id)
      || (lead.client_id === row.client_id && norm(lead.lead_name) && norm(lead.lead_name) === norm(row.lead_name) && Math.abs(Date.parse(lead.posted_at) - at) < 2 * 3600000));
    if (seen) continue;
    const isTeam = team.has(norm(row.lead_name).split(" ")[0]);
    const { error } = await admin.from("lead_coach").insert({
      channel_id: "ghl", message_ts: row.contact_id, client_id: row.client_id, posted_at: row.lead_created_at,
      lead_name: row.lead_name || "", skipped: isTeam ? "team or test lead" : "", followed_up_at: new Date().toISOString(),
    });
    if (!error) result.recorded += 1;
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
    const body = await request.json().catch(() => ({})) as { backfill_days?: number };
    return json(await run(admin, Number(body.backfill_days) || 0));
  } catch (error) {
    console.error("Lead coach failed", error);
    return json({ error: String((error as Error).message || error).slice(0, 300) }, 500);
  }
});
