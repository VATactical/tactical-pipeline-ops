import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { useLanguage } from '../i18n/LanguageContext'
import LoadingScreen from '../components/LoadingScreen'
import { LEAD_STATUSES, loadLeadTracker, setLeadStatus } from '../services/leadTrackerService'

// Ads → Leads: follow-up of every lead, grouped by client.
//   ✗ not contacted · — in progress (called/texted or answered, no appointment) · ✓ done (appointment)
// Each lead shows its path (came in → contacted → replied → appointment) and three buttons to change the status.
// Within a client, leads still waiting come first.

const STATUS = {
  new: { icon: '✗', label: 'No contactado', key: 'new' },
  in_progress: { icon: '—', label: 'En progreso', key: 'progress' },
  done: { icon: '✓', label: 'Hecho', key: 'done' },
}
const PRIORITY = { new: 0, in_progress: 1, done: 2 }

const estDateTime = (value) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value))
const codeNumber = (code) => Number(String(code || '').replace(/\D/g, '')) || 9999
const sinceText = (value, t) => {
  const hours = (Date.now() - new Date(value).getTime()) / 3600000
  if (hours < 1) return t('hace menos de 1 h')
  if (hours < 48) return t('hace {n} h').replace('{n}', Math.round(hours))
  return t('hace {n} días').replace('{n}', Math.round(hours / 24))
}

function StatusIcon({ status }) {
  const info = STATUS[status] || STATUS.new
  return <span className={`lead-dot lead-dot-${info.key}`} aria-hidden="true">{status === 'in_progress' ? <i /> : info.icon}</span>
}

function Counts({ row, t }) {
  return <span className="lead-counts">
    {LEAD_STATUSES.map((key) => <span key={key} className={`lead-count lead-count-${STATUS[key].key} ${row[key] ? '' : 'zero'}`} title={t(STATUS[key].label)}>
      <StatusIcon status={key} /> {row[key]}
    </span>)}
  </span>
}

// The lead's path: came in → contacted (call/SMS/thread reply) → lead replied → appointment.
function LeadPath({ lead, t }) {
  const contacted = lead.first_call_at || lead.first_sms_at
  const steps = [
    { key: 'in', label: t('Llegó'), done: true, title: `${t('Llegó')} ${estDateTime(lead.posted_at)} EST` },
    {
      key: 'contact', label: lead.first_call_at ? `📞 ${t('Llamada')}` : lead.first_sms_at ? '💬 SMS' : t('Contacto'),
      done: Boolean(contacted) || lead.status !== 'new',
      title: [lead.first_call_at && `${t('1.ª llamada')} ${estDateTime(lead.first_call_at)} EST${lead.calls_out > 1 ? ` · ${lead.calls_out} ${t('llamadas')}` : ''}`,
        lead.first_sms_at && `${t('SMS')} ${estDateTime(lead.first_sms_at)} EST`].filter(Boolean).join(' · ') || t('Sin llamadas ni mensajes registrados'),
    },
    { key: 'reply', label: t('Respondió'), done: Boolean(lead.ghl_replied), title: lead.ghl_replied ? t('El lead respondió') : t('Sin respuesta del lead') },
    { key: 'appt', label: t('Cita'), done: Boolean(lead.appointment_at) || lead.status === 'done', title: lead.appointment_at ? `${t('Cita')} ${estDateTime(lead.appointment_at)} EST` : t('Sin cita') },
  ]
  return <ol className="lead-path" aria-label={t('Seguimiento')}>
    {steps.map((step) => <li key={step.key} className={step.done ? 'done' : ''} title={step.title}>
      <span className="lead-path-node" aria-hidden="true" /><span className="lead-path-label">{step.label}</span>
    </li>)}
  </ol>
}

export default function LeadsTrackerPage() {
  const { t } = useLanguage()
  const { profile } = useAuth()
  const canEdit = profile?.role === 'superadmin' || Boolean(profile?.permissions?.clients_edit)
  const [leads, setLeads] = useState(null)
  const [days, setDays] = useState(30)
  const [status, setStatus] = useState('')
  const [pendingOnly, setPendingOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [collapsed, setCollapsed] = useState({})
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

  const totals = useMemo(() => {
    const row = { new: 0, in_progress: 0, done: 0, total: 0 }
    for (const lead of leads || []) { row[lead.status] += 1; row.total += 1 }
    return row
  }, [leads])

  const groups = useMemo(() => {
    const term = search.trim().toLowerCase()
    const byClient = new Map()
    for (const lead of leads || []) {
      const group = byClient.get(lead.client_id) || { id: lead.client_id, code: lead.client_code, name: lead.business_name, new: 0, in_progress: 0, done: 0, total: 0, leads: [] }
      group[lead.status] += 1
      group.total += 1
      const matches = (!status || lead.status === status) && (!pendingOnly || lead.status !== 'done')
        && (!term || [lead.lead_name, lead.lead_phone, lead.email, lead.service, lead.client_code, lead.business_name].some((value) => String(value || '').toLowerCase().includes(term)))
      if (matches) group.leads.push(lead)
      byClient.set(lead.client_id, group)
    }
    return [...byClient.values()]
      .filter((group) => group.leads.length)
      .sort((a, b) => codeNumber(a.code) - codeNumber(b.code))
      .map((group) => ({ ...group, leads: group.leads.sort((a, b) => PRIORITY[a.status] - PRIORITY[b.status] || new Date(b.posted_at) - new Date(a.posted_at)) }))
  }, [leads, status, pendingOnly, search])

  const change = async (lead, target) => {
    if (!canEdit || saving || target === lead.status) return
    const id = `${lead.channel_id}-${lead.message_ts}`
    setSaving(id)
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

  const allCollapsed = groups.length > 0 && groups.every((group) => collapsed[group.id])
  const shown = groups.reduce((sum, group) => sum + group.leads.length, 0)

  return <div className="page-stack leads-tracker">
    <header className="lead-header">
      <div>
        <p className="eyebrow">{t('Seguimiento de leads')}</p>
        <h2>{t('Leads por cliente')}</h2>
        <p className="muted">{t('El estado sale de GHL y Slack; cámbialo con los botones de cada lead.')}</p>
      </div>
      <div className="lead-header-actions">
        <select value={days} onChange={(event) => setDays(Number(event.target.value))} aria-label={t('Periodo')}>
          <option value={7}>{t('Últimos 7 días')}</option>
          <option value={30}>{t('Últimos 30 días')}</option>
          <option value={90}>{t('Últimos 90 días')}</option>
        </select>
        <button className="secondary-button" type="button" onClick={refresh}>↻ {t('Actualizar')}</button>
      </div>
    </header>

    {error && <p className="form-error">{error}</p>}

    <div className="lead-kpis" role="group" aria-label={t('Filtrar por estado')}>
      <button type="button" className={`lead-kpi lead-kpi-all ${status ? '' : 'active'}`} onClick={() => setStatus('')}>
        <span className="lead-kpi-label">{t('Todos los leads')}</span>
        <strong>{totals.total}</strong>
        <span className="lead-kpi-bar" aria-hidden="true">
          {LEAD_STATUSES.map((key) => <i key={key} className={`lead-bar-${STATUS[key].key}`} style={{ flexGrow: totals[key] }} />)}
        </span>
      </button>
      {LEAD_STATUSES.map((key) => <button key={key} type="button" className={`lead-kpi lead-kpi-${STATUS[key].key} ${status === key ? 'active' : ''}`} onClick={() => setStatus(status === key ? '' : key)}>
        <span className="lead-kpi-label"><StatusIcon status={key} /> {t(STATUS[key].label)}</span>
        <strong>{totals[key]}</strong>
        <span className="lead-kpi-share">{totals.total ? Math.round((totals[key] / totals.total) * 100) : 0}% {t('del total')}</span>
      </button>)}
    </div>

    <div className="lead-toolbar">
      <label className="lead-search">
        <span aria-hidden="true">⌕</span>
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t('Buscar lead, teléfono o cliente')} aria-label={t('Buscar lead, teléfono o cliente')} />
      </label>
      <label className="lead-switch">
        <input type="checkbox" checked={pendingOnly} onChange={(event) => setPendingOnly(event.target.checked)} />
        <span>{t('Solo pendientes')}</span>
      </label>
      <span className="lead-shown">{shown} {t(shown === 1 ? 'lead' : 'leads')}</span>
      {groups.length > 0 && <button type="button" className="text-button lead-collapse" onClick={() => setCollapsed(allCollapsed ? {} : Object.fromEntries(groups.map((group) => [group.id, true])))}>
        {allCollapsed ? t('Expandir todo') : t('Contraer todo')}
      </button>}
    </div>

    {groups.length === 0 && <div className="lead-empty">{t('No hay leads con estos filtros.')}</div>}

    {groups.map((group) => {
      const open = !collapsed[group.id]
      return <section key={group.id} className={`lead-group ${open ? 'open' : ''}`}>
        <header className="lead-group-head">
          <button type="button" className="lead-group-toggle" aria-expanded={open} onClick={() => setCollapsed((current) => ({ ...current, [group.id]: open }))}>
            <span className="lead-chevron" aria-hidden="true">›</span>
            <span className="lead-group-code" data-no-translate>{group.code}</span>
            <span className="lead-group-name" data-no-translate>{group.name}</span>
            <span className="lead-group-total">{group.total} {t(group.total === 1 ? 'lead' : 'leads')}</span>
          </button>
          <Counts row={group} t={t} />
          <span className="lead-group-bar" aria-hidden="true">
            {LEAD_STATUSES.map((key) => <i key={key} className={`lead-bar-${STATUS[key].key}`} style={{ flexGrow: group[key] }} />)}
          </span>
          <Link className="lead-group-link" to={`/clientes/${group.id}`}>{t('Ver cliente')} →</Link>
        </header>

        {open && <ul className="lead-list">
          {group.leads.map((lead) => {
            const id = `${lead.channel_id}-${lead.message_ts}`
            const info = STATUS[lead.status] || STATUS.new
            return <li key={id} className={`lead-row lead-row-${info.key}`}>
              <div className="lead-main">
                <div className="lead-name-line">
                  <strong data-no-translate>{lead.lead_name || t('Sin nombre')}</strong>
                  {lead.slack_url ? <a className="lead-source" href={lead.slack_url} target="_blank" rel="noreferrer">Slack ↗</a> : <span className="lead-source">GHL</span>}
                </div>
                <div className="lead-meta">
                  <span title={`${estDateTime(lead.posted_at)} EST`}>{sinceText(lead.posted_at, t)}</span>
                  {lead.lead_phone && <a href={`tel:${lead.lead_phone.replace(/[^\d+]/g, '')}`} data-no-translate>{lead.lead_phone}</a>}
                  {lead.email && <a href={`mailto:${lead.email}`} data-no-translate>{lead.email}</a>}
                </div>
                {(lead.service || lead.budget || lead.timeline) && <div className="lead-tags" data-no-translate>
                  {lead.service && <span>{lead.service}</span>}
                  {lead.budget && <span>{lead.budget}</span>}
                  {lead.timeline && <span>{lead.timeline}</span>}
                </div>}
              </div>

              <div className="lead-follow">
                <LeadPath lead={lead} t={t} />
                {lead.manual_status && <small className="lead-manual">✎ {t('Marcado por')} {lead.status_by_name || t('el equipo')}</small>}
              </div>

              <div className="lead-actions" role="group" aria-label={t('Cambiar estado')}>
                {LEAD_STATUSES.map((key) => <button key={key} type="button"
                  className={`lead-action lead-action-${STATUS[key].key} ${lead.status === key ? 'active' : ''}`}
                  aria-pressed={lead.status === key} aria-label={t(STATUS[key].label)} disabled={!canEdit || saving === id}
                  title={canEdit ? t(STATUS[key].label) : t('Solo quien puede editar clientes cambia el estado')}
                  onClick={() => change(lead, key)}>
                  <StatusIcon status={key} />
                </button>)}
                <span className={`lead-action-label lead-action-label-${info.key}`}>{t(info.label)}</span>
              </div>
            </li>
          })}
        </ul>}
      </section>
    })}
  </div>
}
