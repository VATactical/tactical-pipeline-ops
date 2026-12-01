import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { useLanguage } from '../i18n/LanguageContext'
import LoadingScreen from '../components/LoadingScreen'
import { loadLeadTracker, nextStatus, setLeadStatus } from '../services/leadTrackerService'

// Ads → Leads: follow-up of every lead per client.
//   ✗ not contacted · — in progress (called/texted or answered, no appointment) · ✓ done (appointment)
// The status comes from GHL calls and Slack (appointment notices, team replies); a click changes it by hand.

const STATUS = {
  new: { icon: '✗', label: 'No contactado', className: 'lead-status-new' },
  in_progress: { icon: '—', label: 'En progreso', className: 'lead-status-progress' },
  done: { icon: '✓', label: 'Hecho', className: 'lead-status-done' },
}

const estDateTime = (value) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value))

export default function LeadsTrackerPage() {
  const { t } = useLanguage()
  const { profile } = useAuth()
  const canEdit = profile?.role === 'superadmin' || Boolean(profile?.permissions?.clients_edit)
  const [leads, setLeads] = useState(null)
  const [days, setDays] = useState(30)
  const [client, setClient] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState('')

  const refresh = useCallback(async () => {
    try {
      setError('')
      setLeads(await loadLeadTracker(days))
    } catch (loadError) {
      setError(loadError.message || t('No fue posible cargar los leads.'))
      setLeads([])
    }
  }, [days, t])
  useEffect(() => { refresh() }, [refresh])

  const clients = useMemo(() => {
    const byClient = new Map()
    for (const lead of leads || []) {
      const row = byClient.get(lead.client_id) || { id: lead.client_id, code: lead.client_code, name: lead.business_name, new: 0, in_progress: 0, done: 0, total: 0 }
      row[lead.status] += 1
      row.total += 1
      byClient.set(lead.client_id, row)
    }
    return [...byClient.values()].sort((a, b) => b.new - a.new || b.total - a.total)
  }, [leads])

  const visible = (leads || []).filter((lead) => (!client || lead.client_id === client) && (!status || lead.status === status))

  const cycle = async (lead) => {
    if (!canEdit || saving) return
    const target = nextStatus(lead.status)
    setSaving(lead.message_ts)
    try {
      const manual = await setLeadStatus(lead, target)
      setLeads((current) => current.map((row) => row.message_ts === lead.message_ts && row.channel_id === lead.channel_id
        ? { ...row, status: target, manual_status: manual, status_by_name: manual ? profile.full_name : null }
        : row))
    } catch (saveError) {
      setError(saveError.message || t('No se pudo cambiar el estado.'))
    } finally {
      setSaving('')
    }
  }

  if (!leads) return <LoadingScreen />

  return <div className="page-stack leads-tracker">
    <header className="page-header">
      <div>
        <p className="eyebrow">{t('Seguimiento de leads')}</p>
        <h2>{t('Leads por cliente')}</h2>
        <p className="muted">{t('✗ No contactado · — En progreso (llamado o con respuesta, sin cita) · ✓ Hecho (cita agendada). El estado sale de GHL y Slack; haz clic en el ícono para cambiarlo.')}</p>
      </div>
      <div className="header-actions">
        <select value={days} onChange={(event) => setDays(Number(event.target.value))} aria-label={t('Periodo')}>
          <option value={7}>{t('Últimos 7 días')}</option>
          <option value={30}>{t('Últimos 30 días')}</option>
          <option value={90}>{t('Últimos 90 días')}</option>
        </select>
        <button className="secondary-button" type="button" onClick={refresh}>{t('Actualizar')}</button>
      </div>
    </header>

    {error && <p className="form-error">{error}</p>}

    <div className="lead-client-cards">
      <button type="button" className={`lead-client-card ${client ? '' : 'active'}`} onClick={() => setClient('')}>
        <strong>{t('Todos')}</strong>
        <span><b className="lead-status-new">✗ {(leads || []).filter((lead) => lead.status === 'new').length}</b> <b className="lead-status-progress">— {(leads || []).filter((lead) => lead.status === 'in_progress').length}</b> <b className="lead-status-done">✓ {(leads || []).filter((lead) => lead.status === 'done').length}</b></span>
      </button>
      {clients.map((row) => <button key={row.id} type="button" className={`lead-client-card ${client === row.id ? 'active' : ''}`} onClick={() => setClient(client === row.id ? '' : row.id)}>
        <strong data-no-translate>{row.code} · {row.name}</strong>
        <span><b className="lead-status-new">✗ {row.new}</b> <b className="lead-status-progress">— {row.in_progress}</b> <b className="lead-status-done">✓ {row.done}</b></span>
      </button>)}
    </div>

    <div className="lead-status-filter" role="group" aria-label={t('Filtrar por estado')}>
      {['', 'new', 'in_progress', 'done'].map((key) => <button key={key || 'all'} type="button" className={status === key ? 'active' : ''} onClick={() => setStatus(key)}>
        {key ? `${STATUS[key].icon} ${t(STATUS[key].label)}` : t('Todos los estados')}</button>)}
    </div>

    <div className="mb-table-wrap">
      <table className="mb-table lead-table">
        <thead><tr>
          <th>{t('Estado')}</th><th>{t('Llegó (EST)')}</th><th>{t('Cliente')}</th><th>{t('Lead')}</th><th>{t('Teléfono')}</th><th>{t('Servicio')}</th><th>{t('Seguimiento')}</th><th></th>
        </tr></thead>
        <tbody>
          {visible.length === 0 && <tr><td colSpan={8} className="muted">{t('No hay leads en este periodo.')}</td></tr>}
          {visible.map((lead) => {
            const info = STATUS[lead.status] || STATUS.new
            const trail = [
              lead.appointment_at && `${t('Cita')}: ${estDateTime(lead.appointment_at)}`,
              lead.first_call_at && `${t('1.ª llamada')}: ${estDateTime(lead.first_call_at)}${lead.calls_out ? ` (${lead.calls_out})` : ''}`,
              !lead.first_call_at && lead.first_sms_at && `${t('SMS')}: ${estDateTime(lead.first_sms_at)}`,
              lead.ghl_replied && t('El lead respondió'),
              lead.manual_status && `${t('Marcado por')} ${lead.status_by_name || t('el equipo')}`,
            ].filter(Boolean)
            return <tr key={`${lead.channel_id}-${lead.message_ts}`}>
              <td>
                <button type="button" className={`lead-status-button ${info.className}`} disabled={!canEdit || saving === lead.message_ts}
                  title={canEdit ? `${t(info.label)} · ${t('Clic para cambiar')}` : t(info.label)} onClick={() => cycle(lead)}>
                  <span aria-hidden="true">{info.icon}</span><span className="sr-only">{t(info.label)}</span>
                </button>
              </td>
              <td>{estDateTime(lead.posted_at)}</td>
              <td><Link to={`/clientes/${lead.client_id}`} data-no-translate>{lead.client_code}</Link></td>
              <td data-no-translate><strong>{lead.lead_name || '—'}</strong>{lead.email && <small className="mb-sub">{lead.email}</small>}</td>
              <td data-no-translate>{lead.lead_phone ? <a href={`tel:${lead.lead_phone.replace(/[^\d+]/g, '')}`}>{lead.lead_phone}</a> : '—'}</td>
              <td data-no-translate>{lead.service || '—'}{(lead.budget || lead.timeline) && <small className="mb-sub">{[lead.budget, lead.timeline].filter(Boolean).join(' · ')}</small>}</td>
              <td>{trail.length ? trail.map((line) => <small key={line} className="mb-sub">{line}</small>) : <span className="mb-muted">—</span>}</td>
              <td>{lead.slack_url ? <a href={lead.slack_url} target="_blank" rel="noreferrer">{t('Slack')} ↗</a> : <span className="lead-muted">GHL</span>}</td>
            </tr>
          })}
        </tbody>
      </table>
    </div>
  </div>
}
