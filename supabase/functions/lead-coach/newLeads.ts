// New lead watcher (runs inside lead-coach every 5 minutes, any hour).
// For each contact that just entered a client's GHL sub-account:
//  - LeadConnector already posted the lead in the client channel → TP OPS only replies in that
//    notice's thread whether the Big 5 fired (automatic SMS or call to the lead in GHL).
//  - LeadConnector posted nothing → TP OPS posts the lead in the channel itself, mentioning the people
//    who call leads, with the Big 5 result.
// Big 5 "fired" = an outbound SMS or call to the lead in GHL after it came in. The decision waits
// 5 minutes when it fired (gives LeadConnector time to post) and 10 minutes when it did not.
// Each lead is announced once (client_new_lead_alerts). Contacts older than 60 minutes are ignored, so
// turning this on never posts about old leads.

type Row = Record<string, unknown>;
type Target = { token: string; location: string };
type Message = { ts: string; text?: string; bot_id?: string; user?: string; subtype?: string };
type Mentions = { mention: string; es: boolean };

export type NewLeadDeps = {
  // deno-lint-ignore no-explicit-any
  admin: any;
  slack: (method: string, params: Record<string, string>) => Promise<Record<string, unknown>>;
  ghl: (target: Target, path: string, version: string, init?: RequestInit) => Promise<Row | null>;
  appUrl: string;
  responsible: Mentions; // Onboarding/CSM + Operations/CSM
  automation: Mentions; // Direction (GHL automations), added when the Big 5 did not fire
  teamFirstNames: Set<string>;
  isLeadNotice: (message: Message) => boolean;
  decode: (text: string) => string;
};

const WINDOW_MINUTES = 60;
const WAIT_FIRED_MINUTES = 5;
const WAIT_NOT_FIRED_MINUTES = 10;

const str = (value: unknown) => String(value ?? "").trim();
const digits = (value: unknown) => str(value).replace(/\D/g, "").slice(-10);
const estClock = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(iso)) + " EST";
const shortName = (contact: Row) => {
  const first = str(contact.firstName ?? contact.contactName).split(/\s+/)[0] || "";
  const last = str(contact.lastName);
  return first ? (last ? `${first} ${last[0].toUpperCase()}.` : first) : "";
};
const fullName = (contact: Row) => [str(contact.firstName), str(contact.lastName)].filter(Boolean).join(" ") || str(contact.contactName);
const isTest = (contact: Row) => /\btest\b/i.test(fullName(contact)) || /^test/i.test(str(contact.email).split("@")[0]);

// Same idea as the lead counters: a lead entered a pipeline, or came from a form/ad.
const looksLikeLead = (contact: Row) => {
  if (Array.isArray(contact.opportunities) && contact.opportunities.length > 0) return true;
  const origin = JSON.stringify([contact.source, contact.attributionSource, contact.lastAttributionSource, contact.attributions ?? null]);
  return /form|facebook|instagram|meta|lead|\bads?\b|adset|landing|funnel|survey|calendar/i.test(origin);
};

// First automatic touch (SMS or call out) to the lead after it came in; null = none; undefined = cannot read.
async function firstAutomaticTouch(deps: NewLeadDeps, target: Target, contactId: string, since: number): Promise<string | null | undefined> {
  const search = await deps.ghl(target, `/conversations/search?${new URLSearchParams({ locationId: target.location, contactId, limit: "10" })}`, "2021-04-15");
  if (!search) return undefined; // token without conversations scope, or GHL down
  let first: string | null = null;
  for (const conversation of (search.conversations as Row[] | undefined) || []) {
    const body = await deps.ghl(target, `/conversations/${encodeURIComponent(str(conversation.id))}/messages?limit=50`, "2021-04-15");
    const box = body?.messages as Row | Row[] | undefined;
    const messages = Array.isArray(box) ? box : ((box?.messages as Row[] | undefined) || []);
    for (const message of messages) {
      if (str(message.direction).toLowerCase() !== "outbound") continue;
      if (!/SMS|CALL/i.test(str(message.messageType ?? message.type))) continue;
      const at = Date.parse(str(message.dateAdded));
      if (Number.isNaN(at) || at < since - 60000) continue;
      const iso = new Date(at).toISOString();
      if (!first || iso < first) first = iso;
    }
  }
  return first;
}

// LeadConnector notice in the channel for this contact: posted around the time it came in, matching phone,
// email or first name.
function findNotice(deps: NewLeadDeps, notices: Message[], contact: Row, createdAt: number) {
  const phone = digits(contact.phone), email = str(contact.email).toLowerCase(), first = str(contact.firstName).toLowerCase();
  const near = notices.filter((message) => {
    const at = Number(message.ts) * 1000;
    return at > createdAt - 15 * 60000 && at < createdAt + 45 * 60000;
  });
  return near.find((message) => {
    const text = deps.decode(message.text || "");
    return (phone && text.replace(/\D/g, "").includes(phone)) || (email && text.toLowerCase().includes(email))
      || (first.length > 2 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
  });
}

export async function announceNewLeads(
  deps: NewLeadDeps,
  client: { id: string; code: string; business_name: string },
  channel: string,
  target: Target,
  messages: Message[],
) {
  const result = { threadReplies: 0, channelAlerts: 0, waiting: 0 };
  const now = Date.now();
  const search = await deps.ghl(target, "/contacts/search", "2021-07-28", {
    method: "POST",
    body: JSON.stringify({ locationId: target.location, page: 1, pageLimit: 50, filters: [{ field: "dateAdded", operator: "range", value: { gte: new Date(now - WINDOW_MINUTES * 60000).toISOString(), lte: new Date(now).toISOString() } }] }),
  });
  const contacts = ((search?.contacts as Row[]) || [])
    .filter((contact) => !isTest(contact) && looksLikeLead(contact))
    .filter((contact) => !deps.teamFirstNames.has(str(contact.firstName).toLowerCase()));
  if (!contacts.length) return result;

  const { data: done } = await deps.admin.from("client_new_lead_alerts").select("contact_id").eq("client_id", client.id).in("contact_id", contacts.map((contact) => str(contact.id)));
  const announced = new Set(((done || []) as Row[]).map((row) => str(row.contact_id)));
  const notices = messages.filter(deps.isLeadNotice);
  const es = deps.responsible.es;

  for (const contact of contacts) {
    const contactId = str(contact.id);
    if (announced.has(contactId)) continue;
    const createdAt = Date.parse(str(contact.dateAdded));
    if (Number.isNaN(createdAt)) continue;
    const ageMinutes = (now - createdAt) / 60000;
    if (ageMinutes < WAIT_FIRED_MINUTES) { result.waiting += 1; continue; }

    const touch = await firstAutomaticTouch(deps, target, contactId, createdAt);
    const fired = touch === undefined ? null : Boolean(touch);
    if (fired === false && ageMinutes < WAIT_NOT_FIRED_MINUTES) { result.waiting += 1; continue; }

    const notice = findNotice(deps, notices, contact, createdAt);
    const name = shortName(contact) || (es ? "Lead sin nombre" : "Lead with no name");
    const big5 = fired === true
      ? (es ? `:white_check_mark: *Big 5 se disparó* · primer SMS/llamada automática al lead a las ${estClock(touch as string)}.` : `:white_check_mark: *Big 5 fired* · first automatic SMS/call to the lead at ${estClock(touch as string)}.`)
      : fired === false
        ? (es ? `:warning: *Big 5 no se disparó* · ${Math.round(ageMinutes)} min después no hay SMS ni llamada automática al lead en GHL. Revisen el workflow de nuevos leads de este cliente.` : `:warning: *Big 5 did not fire* · ${Math.round(ageMinutes)} min later there is no automatic SMS or call to the lead in GHL. Check this client's new-lead workflow.`)
        : (es ? `:grey_question: No pude revisar si el Big 5 se disparó (al token de GHL le falta permiso de conversaciones).` : `:grey_question: Could not check whether the Big 5 fired (the GHL token is missing the conversations scope).`);
    const failMentions = fired === false ? `${deps.automation.mention} ` : "";

    let alertTs = "";
    if (notice) {
      // LeadConnector already told the team about the lead: only the Big 5 result, in its thread.
      const text = fired === false ? `${deps.responsible.mention} ${failMentions}${big5}`.replace(/\s+/g, " ").trim() : big5;
      const posted = await deps.slack("chat.postMessage", { channel, thread_ts: notice.ts, text, unfurl_links: "false" });
      alertTs = str(posted.ts);
      result.threadReplies += 1;
    } else {
      const phone = str(contact.phone);
      const lines = [
        `${deps.responsible.mention} ${failMentions}${es ? `:rotating_light: *Nuevo lead · ${client.code} ${client.business_name}*` : `:rotating_light: *New lead · ${client.code} ${client.business_name}*`}`.replace(/\s+/g, " ").trim(),
        `• *${name}*${phone ? ` · ${phone}` : ""} · ${es ? "llegó a las" : "came in at"} ${estClock(new Date(createdAt).toISOString())}`,
        es ? "LeadConnector no lo publicó en este canal." : "LeadConnector did not post it in this channel.",
        big5,
        `${es ? "Llámenlo ya desde LeadConnector y avísenle al contratista." : "Call them now from LeadConnector and tell the contractor."} <${deps.appUrl}/clientes/${client.id}|${es ? "Abrir en TP OPS" : "Open in TP OPS"}>`,
      ];
      const posted = await deps.slack("chat.postMessage", { channel, text: lines.join("\n"), unfurl_links: "false" });
      alertTs = str(posted.ts);
      result.channelAlerts += 1;
    }

    await deps.admin.from("client_new_lead_alerts").insert({
      client_id: client.id, contact_id: contactId, lead_name: name, lead_created_at: new Date(createdAt).toISOString(),
      notice_ts: notice?.ts ?? null, alert_ts: alertTs || null, big5_fired: fired, first_auto_at: touch || null,
    });
  }
  return result;
}
