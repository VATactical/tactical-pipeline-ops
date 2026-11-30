import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { useLanguage } from '../i18n/LanguageContext'
import LoadingScreen from '../components/LoadingScreen'
import { addClientComment, resolveDossierSuggestion, updateTaskStatus } from '../services/opsService'
import { SIGNALS } from '../components/StatusSignals'
import { AD_STATUSES, changeAdStatus, downloadPmsCsv, loadMediaBuyerData, updateBuyerField } from '../services/mediaBuyerService'

const SOURCE_LABEL = { slack: 'Sugerido desde Slack', dossier: 'Sugerido del dossier', ghl: 'Sugerido desde GHL', drive: 'Sugerido desde Drive' }
const isEmpty = (value) => value == null || value === '' || (typeof value === 'number' && !(value > 0)) || (typeof value === 'string' && /^0+(\.0+)?$/.test(value))
// Pending suggestions that would fill an empty column (never overwrite what someone already wrote).
const fillableSuggestions = (client) => Object.values(client.suggestions || {}).filter((item) => isEmpty(client[item.field]))

const RESULTS = ['Bad', 'Good', 'Excellent']
const CONVERSIONS = ['Instant Form', 'Landing page']
const TASK_STATUSES = ['Pendiente', 'En progreso', 'Bloqueada', 'Completada']
const STATUS_CLASS = { Active: 'active', Paused: 'paused', 'Payment Error': 'payment', Draft: 'draft' }
const RESULT_CLASS = { Bad: 'bad', Good: 'good', Excellent: 'excellent' }

const shortUrl = (url) => {
  try { const { hostname } = new URL(url); return hostname.replace(/^www\./, '') } catch { return url }
}

// One editable cell. Saves on blur / Enter (text, url, number) or on change (select).
function Cell({ value, type = 'text', options, canEdit, onSave, display, placeholder, suggestion, onSuggestion, fallback }) {
  const { t } = useLanguage()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value ?? '')
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (!editing) setDraft(value ?? '') }, [value, editing])
  const empty = value == null || value === '' || (type === 'number' && !(Number(value) > 0))

  const commit = async (next = draft) => {
    const clean = type === 'number' ? (next === '' ? 0 : Number(next)) : String(next).trim()
    setEditing(false)
    if (clean === (type === 'number' ? Number(value || 0) : String(value ?? ''))) return
    setSaving(true)
    try { await onSave(clean) } catch { setDraft(value ?? '') } finally { setSaving(false) }
  }

  if (type === 'select' && empty && suggestion) return <Cell value="" suggestion={suggestion} onSuggestion={onSuggestion} canEdit={canEdit} onSave={onSave} />
  if (type === 'select') {
    if (!canEdit) return empty ? <span className="mb-missing">{t('Falta')}</span> : display || value
    return <select className={`mb-select ${empty ? 'is-missing' : ''}`} value={value || ''} disabled={saving} onChange={(event) => commit(event.target.value)}>
      <option value="">{t('Falta')}</option>
      {options.map((option) => <option key={option} value={option}>{option}</option>)}
    </select>
  }
  if (editing) {
    return <input className="mb-input" autoFocus type={type === 'number' ? 'number' : 'text'} min={type === 'number' ? 0 : undefined}
      value={draft} placeholder={placeholder} onChange={(event) => setDraft(event.target.value)}
      onBlur={() => commit()} onKeyDown={(event) => { if (event.key === 'Enter') commit(); if (event.key === 'Escape') { setDraft(value ?? ''); setEditing(false) } }} />
  }
  if (empty && suggestion) {
    const label = /^https?:\/\//i.test(suggestion.suggested_value) ? shortUrl(suggestion.suggested_value) : suggestion.suggested_value
    return <div className="mb-suggestion" title={`${suggestion.slack_user_name ? `${suggestion.slack_user_name}: ` : ''}${suggestion.excerpt}`}>
      <span className={`mb-suggestion-label source-${suggestion.source || 'slack'}`}>{t(SOURCE_LABEL[suggestion.source] || SOURCE_LABEL.slack)}</span>
      <span className="mb-suggestion-value" data-no-translate>{label}</span>
      {canEdit && <span className="mb-suggestion-actions">
        <button type="button" className="text-button" disabled={saving} onClick={async () => { setSaving(true); try { await onSuggestion(suggestion, true) } catch { /* shown above */ } finally { setSaving(false) } }}>{t('Aplicar')}</button>
        <button type="button" className="text-button muted" disabled={saving} onClick={async () => { setSaving(true); try { await onSuggestion(suggestion, false) } catch { /* shown above */ } finally { setSaving(false) } }}>{t('Descartar')}</button>
      </span>}
    </div>
  }
  const shown = empty ? (fallback ? <span className="mb-fallback" title={t('Del dossier (áreas de servicio). Agrega la dirección exacta para segmentar.')}>{fallback}</span> : <span className="mb-missing">{t('Falta')}</span>)
    : display || (type === 'url' && /^https?:\/\//i.test(value) ? <a href={value} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>{shortUrl(value)} ↗</a>
      : type === 'number' ? `$${value}` : value)
  return <div className={`mb-cell ${canEdit ? 'editable' : ''} ${saving ? 'saving' : ''}`}>
    <span data-no-translate>{shown}</span>
    {canEdit && <button type="button" className="mb-edit" aria-label={t('Editar')} onClick={() => setEditing(true)}>✎</button>}
  </div>
}

// "Brief 6/9": how much of the media buyer's brief is filled, what is missing, and a one-click apply
// for the suggestions that fill the empty columns.
function BriefProgress({ client, canEdit, applying, onApply }) {
  const { t } = useLanguage()
  const { done, total, missing } = client.brief
  const suggestions = fillableSuggestions(client)
  const tone = done === total ? 'complete' : done >= total - 2 ? 'almost' : 'low'
  return <div className="mb-brief">
    <span className={`mb-brief-pill ${tone}`} title={missing.length ? `${t('Falta')}: ${missing.map((field) => t(field.label)).join(', ')}` : t('Brief completo')}>
      <span className="mb-brief-bar"><span style={{ width: `${(done / total) * 100}%` }} /></span>
      {t('Brief')} <span data-no-translate>{done}/{total}</span>
    </span>
    {canEdit && suggestions.length > 0 && <button type="button" className="text-button mb-brief-apply" disabled={applying} onClick={() => onApply(suggestions)}>
      {t('Aplicar')} <span data-no-translate>{suggestions.length}</span> {t(suggestions.length === 1 ? 'sugerencia' : 'sugerencias')}</button>}
  </div>
}

function StatusCell({ client, canEdit, onChange }) {
  const { t } = useLanguage()
  const [next, setNext] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const status = client.adStatus
  const options = status === 'Draft' ? [] : client.status === 'CRUISE CONTROL' ? ['Active'] : ['Active', 'Paused', 'Payment Error']
  const pick = (value) => {
    setError('')
    if (value === status) return
    if (value === 'Active') { save(value, ''); return }
    setNext(value)
    setReason(status === 'Active' ? '' : client.ads_pause_reason || '')
  }
  const save = async (value, why) => {
    setSaving(true)
    try { await onChange(client, value, why); setNext(''); setReason('') } catch (saveError) { setError(t(saveError.message)) } finally { setSaving(false) }
  }
  return <div className="mb-status">
    {canEdit && options.length > 1
      ? <select className={`mb-select mb-pill ${STATUS_CLASS[status]}`} value={status} disabled={saving} onChange={(event) => pick(event.target.value)}>
        {options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
      : <span className={`mb-pill ${STATUS_CLASS[status]}`} title={status === 'Draft' ? t(client.status) : undefined}>{status}</span>}
    {next && <form className="mb-reason" onSubmit={(event) => { event.preventDefault(); save(next, reason) }}>
      <input autoFocus value={reason} maxLength="2000" onChange={(event) => setReason(event.target.value)} placeholder={next === 'Payment Error' ? t('Ej. tarjeta rechazada') : t('Motivo de la pausa')} />
      <button className="primary-button compact-button" disabled={saving}>{t('Guardar')}</button>
      <button className="secondary-button compact-button" type="button" onClick={() => setNext('')}>{t('Cancelar')}</button>
    </form>}
    {error && <small className="danger-text">{error}</small>}
    {(client.signals || []).slice(0, 2).map((item) => <Link key={item.id} className={`mb-signal ${SIGNALS[item.signal]?.tone || ''}`} to={`/clientes/${client.id}`} title={`${item.slack_user_name}: ${item.excerpt}`}>
      {SIGNALS[item.signal]?.icon} {t('Slack')}: {t(SIGNALS[item.signal]?.label || item.signal)}</Link>)}
  </div>
}

function NoteCell({ client, canEdit, onAdd }) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const submit = async (event) => {
    event.preventDefault()
    if (!body.trim()) return
    setSaving(true)
    try { await onAdd(client, body); setBody(''); setOpen(false) } catch { /* shown above */ } finally { setSaving(false) }
  }
  return <div className="mb-note">
    {client.lastComment ? <span className="mb-note-text" title={client.lastComment.body} data-no-translate>{client.lastComment.body}</span> : <span className="mb-muted">—</span>}
    {canEdit && !open && <button type="button" className="mb-edit" aria-label={t('Agregar nota')} onClick={() => setOpen(true)}>+</button>}
    {open && <form className="mb-reason" onSubmit={submit}>
      <input autoFocus value={body} maxLength="4000" onChange={(event) => setBody(event.target.value)} placeholder={t('Nota para la bitácora del cliente')} />
      <button className="primary-button compact-button" disabled={saving}>{t('Guardar')}</button>
      <button className="secondary-button compact-button" type="button" onClick={() => setOpen(false)}>{t('Cancelar')}</button>
    </form>}
  </div>
}

export default function MediaBuyerPage() {
  const { profile } = useAuth()
  const { t } = useLanguage()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [resultFilter, setResultFilter] = useState('')
  const [conversionFilter, setConversionFilter] = useState('')
  const [search, setSearch] = useState('')
  const [briefFilter, setBriefFilter] = useState('')
  const [applying, setApplying] = useState(false)
  const canEdit = profile?.role === 'superadmin' || Boolean(profile?.permissions?.clients_edit)

  const load = useCallback(async () => {
    try { setData(await loadMediaBuyerData(profile.id)); setError('') } catch (loadError) { setError(t(loadError.message || 'No se pudo cargar la vista.')) }
  }, [profile?.id, t])
  useEffect(() => { load() }, [load])

  const replaceClient = (updated) => setData((current) => ({ ...current, clients: current.clients.map((client) => client.id === updated.id ? { ...client, ...updated } : client) }))
  const run = async (action, message) => {
    setError(''); setNotice('')
    try { await action(); if (message) setNotice(t(message)) } catch (actionError) { setError(t(actionError.message)); throw actionError }
  }
  const saveField = (client, changes) => run(async () => replaceClient(await updateBuyerField(client.id, changes)))
  const saveStatus = async (client, next, reason) => {
    const updated = await changeAdStatus(client, next, reason)
    replaceClient(updated)
    setNotice(t('Estado de anuncios actualizado. Se avisa en el canal del cliente.'))
  }
  const decideSuggestion = (client, suggestion, apply) => run(async () => {
    await resolveDossierSuggestion(suggestion.id, apply)
    const fresh = await loadMediaBuyerData(profile.id)
    setData(fresh)
  }, apply ? 'Sugerencia aplicada al dossier.' : 'Sugerencia descartada.')
  // Apply every suggestion that fills an empty column, for one client or for all visible clients.
  const applySuggestions = (list) => run(async () => {
    setApplying(true)
    try {
      for (const item of list) await resolveDossierSuggestion(item.id, true)
      setData(await loadMediaBuyerData(profile.id))
    } finally { setApplying(false) }
  }, list.length === 1 ? 'Sugerencia aplicada al dossier.' : 'Sugerencias aplicadas al dossier.')
  const addNote = (client, body) => run(async () => {
    await addClientComment({ clientId: client.id, profileId: profile.id, kind: 'update', body })
    replaceClient({ id: client.id, lastComment: { body: body.trim(), created_at: new Date().toISOString() } })
  }, 'Nota guardada en la bitácora del cliente.')
  const setTaskStatus = (task, status) => run(async () => {
    await updateTaskStatus(task.id, status)
    setData((current) => ({ ...current, tasks: status === 'Completada' ? current.tasks.filter((item) => item.id !== task.id) : current.tasks.map((item) => item.id === task.id ? { ...item, status } : item) }))
  })

  const clients = data?.clients || []
  const counts = useMemo(() => Object.fromEntries(AD_STATUSES.map((status) => [status, clients.filter((client) => client.adStatus === status).length])), [clients])
  const visible = useMemo(() => {
    const term = search.trim().toLowerCase()
    return clients.filter((client) => (statusFilter === 'all' || (statusFilter === 'launched' ? client.adStatus !== 'Draft' : client.adStatus === statusFilter))
      && (!resultFilter || (resultFilter === 'none' ? !client.ad_result_status : client.ad_result_status === resultFilter))
      && (!conversionFilter || (conversionFilter === 'none' ? !client.conversion_location : client.conversion_location === conversionFilter))
      && (!briefFilter || (briefFilter === 'complete' ? client.brief.done === client.brief.total : client.brief.done < client.brief.total))
      && (!term || `${client.code} ${client.business_name}`.toLowerCase().includes(term)))
  }, [clients, statusFilter, resultFilter, conversionFilter, briefFilter, search])
  const missingCount = visible.filter((client) => client.brief.done < client.brief.total).length
  const pendingSuggestions = visible.flatMap(fillableSuggestions)

  if (!data && !error) return <LoadingScreen label={t('Cargando vista Media Buyer…')} />

  return <section className="media-buyer-page">
    <header className="page-header">
      <div><p className="eyebrow">Ads · {t('Campañas')}</p><h2>{t('Campañas por cliente')}</h2>
        <p className="muted">{t('Los mismos datos del dossier: lo que cambies aquí se guarda en la ficha del cliente.')}</p></div>
      <div className="header-actions">
        {canEdit && pendingSuggestions.length > 0 && <button className="primary-button" type="button" disabled={applying}
          onClick={() => applySuggestions(pendingSuggestions).catch(() => {})}>
          {applying ? t('Aplicando…') : <>{t('Aplicar sugerencias')} (<span data-no-translate>{pendingSuggestions.length}</span>)</>}</button>}
        <button className="secondary-button" type="button" onClick={() => downloadPmsCsv(visible)}>{t('Descargar Excel (CSV)')}</button>
      </div>
    </header>

    <div className="mb-counters">
      {AD_STATUSES.map((status) => <button type="button" key={status} className={`mb-counter ${STATUS_CLASS[status]} ${statusFilter === status ? 'selected' : ''}`} onClick={() => setStatusFilter(statusFilter === status ? 'all' : status)}>
        <span>{status}</span><strong>{counts[status] || 0}</strong>
      </button>)}
    </div>

    <div className="mb-filters">
      <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t('Buscar cliente')} />
      <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
        <option value="all">{t('Todos los clientes')}</option><option value="launched">{t('Con anuncios (sin Draft)')}</option>
        {AD_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
      </select>
      <select value={resultFilter} onChange={(event) => setResultFilter(event.target.value)}>
        <option value="">{t('Resultado: todos')}</option>{RESULTS.map((value) => <option key={value} value={value}>{value}</option>)}<option value="none">{t('Sin resultado')}</option>
      </select>
      <select value={conversionFilter} onChange={(event) => setConversionFilter(event.target.value)}>
        <option value="">{t('Conversión: todas')}</option>{CONVERSIONS.map((value) => <option key={value} value={value}>{value}</option>)}<option value="none">{t('Sin definir')}</option>
      </select>
      <select value={briefFilter} onChange={(event) => setBriefFilter(event.target.value)}>
        <option value="">{t('Brief: todos')}</option><option value="incomplete">{t('Brief incompleto')}</option><option value="complete">{t('Brief completo')}</option>
      </select>
      {missingCount > 0 && <span className="mb-missing-count">{missingCount} {t(missingCount === 1 ? 'cliente con datos por completar' : 'clientes con datos por completar')}</span>}
    </div>

    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="form-success" role="status">{notice}</p>}

    <div className="mb-table-wrap">
      <table className="mb-table">
        <thead><tr>
          <th>{t('Cliente')}</th><th>{t('Cuenta publicitaria')}</th><th>Ad status</th><th>{t('Motivo')}</th><th>{t('Resultado')}</th><th>{t('Conversión')}</th>
          <th>{t('Instant Form / landing')}</th><th>{t('Página de Facebook')}</th><th>{t('Gasto diario')}</th><th>{t('Ubicación')}</th><th>{t('Radio')}</th>
          <th>{t('Creativos')}</th><th>{t('Calendario')}</th><th>{t('Notas')}</th>
        </tr></thead>
        <tbody>
          {visible.map((client) => <tr key={client.id}>
            <td className="mb-client"><Link to={`/clientes/${client.id}?tab=ads`} data-no-translate><strong>{client.code}</strong> {client.business_name}</Link>
              {client.google_docs_url && <a className="mb-sub" href={client.google_docs_url} target="_blank" rel="noreferrer">{t('Onboarding')} ↗</a>}
              <BriefProgress client={client} canEdit={canEdit} applying={applying} onApply={(list) => applySuggestions(list).catch(() => {})} /></td>
            <td><Cell value={client.ad_account_name} canEdit={canEdit} placeholder={client.meta_ad_account_id || ''} suggestion={client.suggestions?.ad_account_name} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { ad_account_name: value })} />
              {client.meta_ad_account_id && <small className="mb-sub" data-no-translate>ID {client.meta_ad_account_id}</small>}</td>
            <td><StatusCell client={client} canEdit={canEdit} onChange={saveStatus} /></td>
            <td className="mb-reason-cell" data-no-translate>{client.adStatus === 'Paused' || client.adStatus === 'Payment Error' ? <span className="mb-clamp" title={client.ads_pause_reason}>{client.ads_pause_reason}</span> : <span className="mb-muted">—</span>}</td>
            <td><Cell type="select" options={RESULTS} value={client.ad_result_status} canEdit={canEdit} display={<span className={`mb-pill ${RESULT_CLASS[client.ad_result_status] || ''}`}>{client.ad_result_status}</span>} suggestion={client.suggestions?.ad_result_status} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { ad_result_status: value })} /></td>
            <td><Cell type="select" options={CONVERSIONS} value={client.conversion_location} canEdit={canEdit} suggestion={client.suggestions?.conversion_location} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { conversion_location: value })} /></td>
            <td>{client.conversion_location === 'Instant Form'
              ? <Cell value={client.instant_form_name} canEdit={canEdit} placeholder={t('Nombre del Instant Form')} suggestion={client.suggestions?.instant_form_name} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { instant_form_name: value })} />
              : <Cell type="url" value={client.landing_page_url} canEdit={canEdit} placeholder="https://" suggestion={client.suggestions?.landing_page_url} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { landing_page_url: value })} />}</td>
            <td><Cell type="url" value={client.facebook_page_url} canEdit={canEdit} placeholder="https://facebook.com/…" suggestion={client.suggestions?.facebook_page_url} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { facebook_page_url: value })} /></td>
            <td><Cell type="number" value={client.daily_budget} canEdit={canEdit} suggestion={client.suggestions?.daily_budget} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { daily_budget: value })} /></td>
            <td><Cell value={client.ads_targeting_address} canEdit={canEdit} placeholder={client.markets || ''} display={client.ads_targeting_address} fallback={client.markets || client.target_zip_codes || ''} suggestion={client.suggestions?.ads_targeting_address} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { ads_targeting_address: value })} /></td>
            <td><Cell type="text" value={client.targeting_radius_miles ?? ''} canEdit={canEdit} display={client.targeting_radius_miles ? `${client.targeting_radius_miles} mi` : ''} suggestion={client.suggestions?.targeting_radius_miles} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)}
              onSave={(value) => { const miles = Number(value); if (value !== '' && !(miles >= 1 && miles <= 500)) { setError(t('El radio debe estar entre 1 y 500 millas.')); return Promise.resolve() } return saveField(client, { targeting_radius_miles: value === '' ? null : Math.round(miles) }) }} /></td>
            <td><Cell type="url" value={client.ad_creatives_link} canEdit={canEdit} placeholder="https://drive.google.com/…" suggestion={client.suggestions?.ad_creatives_link} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { ad_creatives_link: value })} /></td>
            <td><Cell type="url" value={client.booking_calendar_link} canEdit={canEdit} placeholder="https://" suggestion={client.suggestions?.booking_calendar_link} onSuggestion={(item, apply) => decideSuggestion(client, item, apply)} onSave={(value) => saveField(client, { booking_calendar_link: value })} /></td>
            <td><NoteCell client={client} canEdit={canEdit} onAdd={addNote} /></td>
          </tr>)}
          {!visible.length && <tr><td colSpan="14" className="mb-empty">{t('No hay clientes con esos filtros.')}</td></tr>}
        </tbody>
      </table>
    </div>

    <section className="content-card mb-tasks">
      <div className="section-heading"><div><p className="eyebrow">To-Do</p><h3>{t('Mis pendientes')}</h3></div><Link className="secondary-button compact-button" to="/tickets">{t('Ver todas las tareas')}</Link></div>
      {data.tasks.length ? <table className="mb-table mb-task-table">
        <thead><tr><th>{t('Cliente')}</th><th>{t('Tarea')}</th><th>{t('Prioridad')}</th><th>{t('Fecha límite')}</th><th>{t('Estado')}</th></tr></thead>
        <tbody>{data.tasks.map((task) => {
          const overdue = task.due_at && new Date(`${task.due_at}T23:59:59`) < new Date()
          return <tr key={task.id} className={overdue ? 'overdue' : ''}>
            <td data-no-translate>{task.clients ? <Link to={`/clientes/${task.client_id}`}>{task.clients.code}</Link> : t('General')}</td>
            <td data-no-translate><strong>{task.title}</strong>{task.comments && <small className="mb-sub">{task.comments}</small>}</td>
            <td><span className={`priority ${String(task.priority || '').toLowerCase()}`}>{t(task.priority || 'Media')}</span></td>
            <td>{task.due_at ? <span className={overdue ? 'danger-text' : ''}>{task.due_at}</span> : <span className="mb-muted">—</span>}</td>
            <td><select value={task.status} onChange={(event) => setTaskStatus(task, event.target.value).catch(() => {})}>{TASK_STATUSES.map((status) => <option key={status} value={status}>{t(status)}</option>)}</select></td>
          </tr>
        })}</tbody>
      </table> : <p className="muted">{t('No tienes tareas abiertas.')}</p>}
    </section>
  </section>
}
