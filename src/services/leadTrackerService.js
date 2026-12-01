import { runWithSessionRetry, supabase } from '../lib/supabase'

// Ads → Leads: every lead that reached a client channel (LeadConnector notice), with its follow-up status.
//   new ✗ nobody has contacted the lead · in_progress — called/texted (GHL) or answered in Slack · done ✓ appointment
// The status comes from GHL and Slack; a person can override it (set_lead_status).

export const LEAD_STATUSES = ['new', 'in_progress', 'done']

export async function loadLeadTracker(days = 30) {
  const { data, error } = await runWithSessionRetry(() => supabase.rpc('lead_tracker', { p_days: days }))
  if (error) throw error
  // Skip team/test leads and empty LeadConnector notices (no name, phone or email).
  return (data || []).filter((lead) => !lead.is_test && (lead.lead_name || lead.lead_phone || lead.email))
}

// Next status when someone clicks the status icon: ✗ → — → ✓ → ✗
export const nextStatus = (status) => LEAD_STATUSES[(LEAD_STATUSES.indexOf(status) + 1) % LEAD_STATUSES.length]

export async function setLeadStatus(lead, status) {
  // Going back to what GHL/Slack say clears the manual status.
  const value = status === lead.auto_status ? '' : status
  const { error } = await runWithSessionRetry(() => supabase.rpc('set_lead_status', { p_channel: lead.channel_id, p_ts: lead.message_ts, p_status: value }))
  if (error) throw error
  return value
}
