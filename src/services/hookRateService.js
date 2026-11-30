import { runWithSessionRetry, supabase } from '../lib/supabase'

// Hook rate tracker: last 7 days of Meta metrics per ad (view client_ad_hook_rate_7d, filled by
// client-pulse every ~2 hours) plus the client's current GHL cycle, so we can tell where the funnel
// breaks: the ad (hook), the offer (CTR), the form/landing (CPL) or the follow-up (lead → appointment).

// Benchmarks in one place so they are easy to tune. Rates are fractions (0.30 = 30%).
export const THRESHOLDS = {
  hookGood: 0.30, hookOk: 0.20,         // 3-second views / impressions
  holdGood: 0.10, holdOk: 0.05,         // ThruPlays / impressions
  ctrGood: 0.02, ctrOk: 0.01,           // link clicks / impressions (agency rule: under 2% is weak)
  cpmMax: 60,                           // agency rule: CPM over $60 is too expensive to scale
  cplTarget: 30, cplMax: 60,            // target $20–30; over $60 → rethink the form or landing
  apptRateOk: 0.30,                     // share of GHL leads that become appointments
  minImpressions: 500,                  // below this a rate is too noisy to judge
}

export const tone = (value, good, ok, higherIsBetter = true) => {
  if (value == null || Number.isNaN(value)) return ''
  if (higherIsBetter) return value >= good ? 'good' : value >= ok ? 'warn' : 'bad'
  return value <= good ? 'good' : value <= ok ? 'warn' : 'bad'
}

const sum = (rows, key) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0)
const ratio = (top, bottom) => (bottom > 0 ? top / bottom : null)

// Where the funnel breaks for one client, in the order a lead travels.
export function diagnose(summary) {
  const t = THRESHOLDS
  if (!summary.impressions) return { key: 'no_data', tone: '' }
  if (summary.impressions < t.minImpressions) return { key: 'few_data', tone: '' }
  if (summary.videoImpressions >= t.minImpressions && summary.hookRate != null && summary.hookRate < t.hookOk) return { key: 'hook', tone: 'bad' }
  if (summary.ctr != null && summary.ctr < t.ctrOk) return { key: 'offer', tone: 'bad' }
  // A very expensive audience inflates every cost below it, so it is named before the form.
  if (summary.cpm != null && summary.cpm > t.cpmMax * 1.5) return { key: 'cpm', tone: 'bad' }
  if (summary.leads === 0 && summary.spend >= t.cplMax) return { key: 'form', tone: 'bad' }
  if (summary.cpl != null && summary.cpl > t.cplMax) return { key: 'form', tone: 'warn' }
  if (summary.ghlLeads >= 3 && summary.apptRate != null && summary.apptRate < t.apptRateOk) return { key: 'sales', tone: 'warn' }
  if (summary.cpm != null && summary.cpm > t.cpmMax) return { key: 'cpm', tone: 'warn' }
  return { key: 'healthy', tone: 'good' }
}

// Loads the performance rows for every active client, or only for one (the dossier's Campaign tab).
export async function loadHookRateData(clientId = null) {
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString()
  const scoped = (query) => (clientId ? query.eq('client_id', clientId) : query)
  const [clientsResult, adsResult, ghlResult, followupsResult, followupStatusResult] = await runWithSessionRetry(() => Promise.all([
    clientId
      ? supabase.from('clients').select('id, code, business_name, status, meta_ad_account_id').eq('id', clientId)
      : supabase.from('clients').select('id, code, business_name, status, meta_ad_account_id').eq('archived', false).order('code'),
    scoped(supabase.from('client_ad_hook_rate_7d').select('*')).order('spend', { ascending: false }),
    scoped(supabase.from('client_ghl_metrics').select('client_id, period_start, period_end, leads, appointments_booked'))
      .order('period_start', { ascending: false }).limit(400),
    scoped(supabase.from('client_lead_followups').select('client_id, lead_name, lead_created_at, first_call_at, replied'))
      .gte('lead_created_at', weekAgo).order('lead_created_at', { ascending: false }),
    scoped(supabase.from('client_followup_sync_status').select('client_id, ok, error, checked_at')),
  ]))
  const error = clientsResult.error || adsResult.error || ghlResult.error
  if (error) throw error

  // Speed to lead (last 7 days): who was called and who is still waiting. Missing tables or a
  // failed read never block the page; the column just shows no data.
  const followupStatus = new Map((followupStatusResult.data || []).map((row) => [row.client_id, row]))
  const followupsByClient = new Map()
  for (const lead of followupsResult.data || []) {
    const list = followupsByClient.get(lead.client_id) || []
    list.push(lead)
    followupsByClient.set(lead.client_id, list)
  }
  const followupFor = (clientId) => {
    const status = followupStatus.get(clientId) || null
    const leads = followupsByClient.get(clientId) || []
    const called = leads.filter((lead) => lead.first_call_at)
    const minutes = called.map((lead) => (new Date(lead.first_call_at) - new Date(lead.lead_created_at)) / 60000).filter((value) => value >= 0).sort((a, b) => a - b)
    const waiting = leads.filter((lead) => !lead.first_call_at && Date.now() - new Date(lead.lead_created_at).getTime() > 3600000)
    return {
      connected: status?.ok === true, error: status?.ok === false ? status.error : '',
      tracked: leads.length, called: called.length, waiting,
      medianMinutes: minutes.length ? minutes[Math.floor(minutes.length / 2)] : null,
    }
  }

  const latestGhl = new Map()
  for (const row of ghlResult.data || []) if (!latestGhl.has(row.client_id)) latestGhl.set(row.client_id, row)

  const adsByClient = new Map()
  for (const ad of adsResult.data || []) {
    const list = adsByClient.get(ad.client_id) || []
    list.push({
      ...ad,
      hook_rate: ad.hook_rate == null ? null : Number(ad.hook_rate),
      hold_rate: ad.hold_rate == null ? null : Number(ad.hold_rate),
      ctr: ad.ctr == null ? null : Number(ad.ctr),
      cpm: ad.cpm == null ? null : Number(ad.cpm),
      cpl: ad.cpl == null ? null : Number(ad.cpl),
      spend: Number(ad.spend) || 0,
    })
    adsByClient.set(ad.client_id, list)
  }

  let lastSync = null
  const clients = (clientsResult.data || []).map((client) => {
    const ads = adsByClient.get(client.id) || []
    const videos = ads.filter((ad) => ad.is_video)
    const ghl = latestGhl.get(client.id) || null
    const impressions = sum(ads, 'impressions')
    const videoImpressions = sum(videos, 'impressions')
    const leads = sum(ads, 'meta_leads')
    const spend = sum(ads, 'spend')
    const ghlLeads = Number(ghl?.leads) || 0
    for (const ad of ads) if (ad.synced_at && (!lastSync || ad.synced_at > lastSync)) lastSync = ad.synced_at
    const summary = {
      impressions, videoImpressions, spend, leads, ghlLeads,
      ghlAppointments: Number(ghl?.appointments_booked) || 0,
      ghlPeriod: ghl ? { start: ghl.period_start, end: ghl.period_end } : null,
      hookRate: ratio(sum(videos, 'video_3s_views'), videoImpressions),
      holdRate: ratio(sum(videos, 'thruplays'), videoImpressions),
      ctr: ratio(sum(ads, 'link_clicks'), impressions),
      cpm: impressions > 0 ? (spend * 1000) / impressions : null,
      cpl: leads > 0 ? spend / leads : null,
      apptRate: ratio(Number(ghl?.appointments_booked) || 0, ghlLeads),
      activeAds: ads.filter((ad) => ad.effective_status === 'ACTIVE').length,
    }
    const diagnosis = diagnose(summary)
    // Follow-up is a separate leak: flag it even when an earlier step is the main problem.
    const followUpLeak = diagnosis.key !== 'sales' && summary.ghlLeads >= 3 && summary.apptRate != null && summary.apptRate < THRESHOLDS.apptRateOk
    return { ...client, ads, summary, diagnosis, followUpLeak, followup: followupFor(client.id) }
  })
  return { clients, lastSync }
}
