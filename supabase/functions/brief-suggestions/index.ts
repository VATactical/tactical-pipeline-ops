import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";

// Media buyer brief suggestions that need an outside system (the dossier ones are SQL:
// private.suggest_brief_from_dossier). For every active client with the column still empty:
//   booking_calendar_link <- the client's GHL calendars (calendars.readonly on its Private Integration Token)
//   ad_creatives_link     <- the "Ad Creatives" folder inside the client's Drive folder
// Suggestions go to client_dossier_suggestions (status pending); nothing is applied automatically.
// Caller: the scheduler (x-tp-ops-key, integration 'slack_ticket_sync'). Body { task: "sync" }.

const GHL_BASE = "https://services.leadconnectorhq.com";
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

// ---------- Google Drive (same service account as client-onboarding-setup) ----------
const base64url = (input: ArrayBuffer | string) => {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
async function googleToken() {
  const raw = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON");
  if (!raw) return null;
  const account = JSON.parse(raw) as { client_email: string; private_key: string; token_uri?: string };
  const tokenUri = account.token_uri || "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({
    iss: account.client_email, scope: "https://www.googleapis.com/auth/drive.readonly", aud: tokenUri, iat: now, exp: now + 3600,
  }))}`;
  const pem = account.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (character) => character.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const response = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${base64url(signature)}` }),
  });
  const body = await response.json();
  if (!body.access_token) throw new Error(`Google: ${body.error_description || body.error || response.status}`);
  return String(body.access_token);
}
async function driveChildren(token: string, parent: string) {
  const query = encodeURIComponent(`'${parent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const response = await fetch(`https://www.googleapis.com/drive/v3/files?q=${query}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,webViewLink)`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`Drive: ${body.error?.message || response.status}`);
  return (body.files || []) as { id: string; name: string; webViewLink: string }[];
}

// ---------- GHL ----------
async function ghlCalendars(token: string, locationId: string) {
  const response = await fetch(`${GHL_BASE}/calendars/?locationId=${encodeURIComponent(locationId)}`, {
    headers: { Authorization: `Bearer ${token}`, Version: "2021-04-15", Accept: "application/json" },
  });
  const body = await response.json().catch(() => ({})) as Row;
  if (!response.ok) throw new Error(`GHL ${response.status}: ${String(body.message || response.statusText)}`);
  return ((body.calendars as Row[] | undefined) || []).filter((calendar) => calendar.isActive !== false);
}
// The calendar leads book estimates on: named like an estimate/consultation/inspection, else the first one.
const bestCalendar = (calendars: Row[]) =>
  calendars.find((calendar) => /estimate|consult|inspection|appointment|booking|cita|free/i.test(String(calendar.name || ""))) || calendars[0];

async function suggest(admin: ReturnType<typeof adminClient>, clientId: string, field: string, value: string, excerpt: string, source: string, url = "") {
  const { count } = await admin.from("client_dossier_suggestions").select("id", { count: "exact", head: true })
    .eq("client_id", clientId).eq("field", field).eq("status", "pending");
  if (count) return false;
  const { data, error } = await admin.from("client_dossier_suggestions").upsert({
    client_id: clientId, field, suggested_value: value.slice(0, 1000), excerpt: excerpt.slice(0, 600),
    slack_user_name: "TP OPS", source, source_url: url,
  }, { onConflict: "client_id,field,suggested_value", ignoreDuplicates: true }).select("id");
  if (error) throw error;
  return Boolean(data?.length);
}

async function sync(admin: ReturnType<typeof adminClient>) {
  const { data: clients, error } = await admin.from("clients")
    .select("id, code, drive_folder_link, ad_creatives_link, booking_calendar_link").eq("archived", false);
  if (error) throw error;
  const { data: targets } = await admin.rpc("get_ghl_sync_targets", { p_client_id: null });
  const ghlByClient = new Map(((targets as Row[]) || []).map((target) => [String(target.client_id), target]));
  let driveToken: string | null = null;
  let driveError = "";
  try { driveToken = await googleToken(); } catch (failure) { driveError = String((failure as Error).message || failure); }

  let added = 0;
  const errors: string[] = [];
  for (const client of clients || []) {
    if (!String(client.booking_calendar_link || "").trim()) {
      const target = ghlByClient.get(String(client.id));
      if (target?.token && target.location_id) {
        try {
          const calendars = await ghlCalendars(String(target.token), String(target.location_id));
          const calendar = bestCalendar(calendars);
          if (calendar?.id) {
            const link = `https://api.leadconnectorhq.com/widget/booking/${calendar.id}`;
            const others = calendars.length > 1 ? ` (${calendars.length} calendarios activos en GHL)` : "";
            if (await suggest(admin, String(client.id), "booking_calendar_link", link, `Calendario "${String(calendar.name || "")}" de GHL${others}`, "ghl")) added += 1;
          }
        } catch (failure) { errors.push(`${client.code} calendar: ${String((failure as Error).message || failure).slice(0, 150)}`); }
      }
    }
    const folderId = String(client.drive_folder_link || "").match(/folders\/([A-Za-z0-9_-]{10,})/)?.[1];
    if (!String(client.ad_creatives_link || "").trim() && folderId && driveToken) {
      try {
        const folder = (await driveChildren(driveToken, folderId)).find((item) => /ad\s*creatives?/i.test(item.name));
        if (folder && await suggest(admin, String(client.id), "ad_creatives_link", folder.webViewLink, `Carpeta "${folder.name}" del Drive del cliente`, "drive")) added += 1;
      } catch (failure) { errors.push(`${client.code} drive: ${String((failure as Error).message || failure).slice(0, 150)}`); }
    }
  }
  return { added, errors, drive: driveToken ? "ok" : driveError || "not configured" };
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const admin = adminClient();
    const key = request.headers.get("x-tp-ops-key")?.trim() || "";
    if (!key) return json({ error: "Key required" }, 401);
    const { data: valid } = await admin.rpc("verify_integration_webhook_token", { p_integration_name: "slack_ticket_sync", p_token_sha256: await sha256(key) });
    if (valid !== true) return json({ error: "Invalid key" }, 401);
    const body = await request.json().catch(() => ({})) as { task?: string };
    if (body.task !== "sync") return json({ error: "Unknown task" }, 400);
    return json(await sync(admin));
  } catch (error) {
    console.error("Brief suggestions failed", error);
    return json({ error: String((error as Error).message || error).slice(0, 300) }, 500);
  }
});
