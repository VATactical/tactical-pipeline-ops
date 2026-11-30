import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLanguage } from '../i18n/LanguageContext'
import LoadingScreen from '../components/LoadingScreen'
import { THRESHOLDS, loadHookRateData, tone } from '../services/hookRateService'

const T = THRESHOLDS
const pct = (value) => (value == null ? '—' : `${(value * 100).toFixed(1)}%`)
const money = (value) => (value == null ? '—' : `$${Number(value).toFixed(value >= 100 ? 0 : 2)}`)
const count = (value) => (Number(value) || 0).toLocaleString('en-US')

// What each diagnosis means and what to do about it.
const DIAGNOSES = {
  hook: { label: 'Anuncio: el hook no engancha', action: 'Cambia los primeros 3 segundos: otro gancho, cara del cliente o texto en pantalla.' },
  offer: { label: 'Oferta o copy: pocos clics', action: 'El video engancha pero no convence: prueba otra oferta, CTA o copy.' },
  form: { label: 'Formulario o landing: CPL alto', action: 'Hay clics pero salen caros los leads: revisa preguntas del formulario o la landing.' },
  sales: { label: 'Seguimiento: pocos leads pasan a cita', action: 'El problema está después del lead: AI caller, SMS y llamadas del contratista.' },
  cpm: { label: 'Audiencia: CPM caro', action: 'Meta cobra caro por llegar a esta audiencia: amplía el radio o cambia la segmentación.' },
  healthy: { label: 'Embudo sano', action: 'Escala el anuncio ganador y lanza variaciones de su hook.' },
  few_data: { label: 'Pocos datos', action: `Menos de ${T.minImpressions} impresiones en 7 días: espera antes de juzgar.` },
  no_data: { label: 'Sin datos de Meta (7 días)', action: 'No hay anuncios con impresiones o no tenemos acceso a la cuenta publicitaria.' },
}
const FILTERS = [
  { key: 'with_data', label: 'Con datos' },
  { key: 'problems', label: 'Con problemas' },
  { key: 'all', label: 'Todos' },
]

function Metric({ value, format, toneClass, title }) {
  return <span className={`hr-metric ${toneClass || ''}`} title={title} data-no-translate>{format(value)}</span>
}

// Speed to lead from GHL conversations: called / tracked, median time to the first call and who is
// still waiting (no outbound call after 1 hour).
function FollowupCell({ followup }) {
  const { t } = useLanguage()
  if (!followup.connected) {
    return followup.error
      ? <span className="mb-pill draft" title={followup.error}>{t('Falta permiso en GHL')}</span>
      : <span className="mb-muted">—</span>
  }
  if (!followup.tracked) return <span className="mb-muted">{t('Sin leads')}</span>
  const share = followup.called / followup.tracked
  return <div>
    <Metric value={share} format={() => `${followup.called} / ${followup.tracked}`} toneClass={tone(share, 0.9, 0.6)} />
    {followup.medianMinutes != null && <small className="mb-sub">{t('1.ª llamada en')} <span data-no-translate>{followup.medianMinutes < 60 ? `${Math.round(followup.medianMinutes)} min` : `${(followup.medianMinutes / 60).toFixed(1)} h`}</span></small>}
    {followup.waiting.length > 0 && <small className="mb-sub danger-text" title={followup.waiting.map((lead) => lead.lead_name).join(', ')}>
      <span data-no-translate>{followup.waiting.length}</span> {t('sin llamar')}: <span data-no-translate>{followup.waiting.slice(0, 3).map((lead) => lead.lead_name).join(', ')}{followup.waiting.length > 3 ? '…' : ''}</span></small>}
  </div>
}

function AdRows({ ads }) {
  const { t } = useLanguage()
  return <tr className="hr-ads-row"><td colSpan="12">
    <table className="mb-table hr-ads-table">
      <thead><tr>
        <th>{t('Anuncio')}</th><th>{t('Estado')}</th><th>{t('Impresiones')}</th><th>Hook rate</th><th>Hold rate</th>
        <th>CTR</th><th>CPM</th><th>{t('Gasto')}</th><th>Leads</th><th>CPL</th>
      </tr></thead>
      <tbody>{ads.map((ad) => {
        const enough = ad.impressions >= T.minImpressions
        return <tr key={ad.ad_id} className={ad.effective_status && ad.effective_status !== 'ACTIVE' ? 'hr-inactive' : ''}>
          <td data-no-translate><strong className="hr-ad-name" title={ad.ad_name}>{ad.ad_name || ad.ad_id}</strong>
            <small className="mb-sub">{ad.campaign_name} · {ad.adset_name}</small></td>
          <td><span className={`mb-pill ${ad.effective_status === 'ACTIVE' ? 'active' : 'draft'}`} data-no-translate>{ad.effective_status || '—'}</span>
            {!ad.is_video && <small className="mb-sub">{t('Estático')}</small>}</td>
          <td data-no-translate>{count(ad.impressions)}{!enough && <small className="mb-sub hr-low">{t('pocos datos')}</small>}</td>
          <td>{ad.is_video ? <Metric value={ad.hook_rate} format={pct} toneClass={enough ? tone(ad.hook_rate, T.hookGood, T.hookOk) : ''} /> : <span className="mb-muted">—</span>}</td>
          <td>{ad.is_video ? <Metric value={ad.hold_rate} format={pct} toneClass={enough ? tone(ad.hold_rate, T.holdGood, T.holdOk) : ''} /> : <span className="mb-muted">—</span>}</td>
          <td><Metric value={ad.ctr} format={pct} toneClass={enough ? tone(ad.ctr, T.ctrGood, T.ctrOk) : ''} /></td>
          <td><Metric value={ad.cpm} format={money} toneClass={enough ? tone(ad.cpm, T.cpmMax, T.cpmMax * 1.5, false) : ''} /></td>
          <td data-no-translate>{money(ad.spend)}</td>
          <td data-no-translate>{count(ad.meta_leads)}</td>
          <td><Metric value={ad.cpl} format={money} toneClass={tone(ad.cpl, T.cplTarget, T.cplMax, false)} /></td>
        </tr>
      })}</tbody>
    </table>
  </td></tr>
}

export default function HookRatePage() {
  const { t, formatDate } = useLanguage()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('with_data')
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(() => new Set())

  const load = useCallback(async () => {
    try { setData(await loadHookRateData()); setError('') } catch (loadError) { setError(t(loadError.message || 'No se pudo cargar la vista.')) }
  }, [t])
  useEffect(() => { load() }, [load])

  const clients = data?.clients || []
  const visible = useMemo(() => {
    const term = search.trim().toLowerCase()
    return clients
      .filter((client) => filter === 'all' || (filter === 'problems' ? ['bad', 'warn'].includes(client.diagnosis.tone) : client.summary.impressions > 0))
      .filter((client) => !term || `${client.code} ${client.business_name}`.toLowerCase().includes(term))
      .sort((a, b) => b.summary.spend - a.summary.spend)
  }, [clients, filter, search])
  const totals = useMemo(() => {
    const withData = clients.filter((client) => client.summary.impressions > 0)
    return {
      withData: withData.length,
      problems: clients.filter((client) => ['bad', 'warn'].includes(client.diagnosis.tone)).length,
      healthy: clients.filter((client) => client.diagnosis.key === 'healthy').length,
      spend: withData.reduce((total, client) => total + client.summary.spend, 0),
      waiting: clients.reduce((total, client) => total + client.followup.waiting.length, 0),
    }
  }, [clients])
  const toggle = (id) => setOpen((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })

  if (!data && !error) return <LoadingScreen label={t('Cargando hook rate…')} />

  return <section className="media-buyer-page hook-rate-page">
    <header className="page-header">
      <div><p className="eyebrow">{t('Media Buyer')}</p><h2>{t('Hook rate por cliente')}</h2>
        <p className="muted">{t('Últimos 7 días en Meta. Te dice si el anuncio engancha y en qué paso del embudo se pierden los leads.')}</p>
        {data?.lastSync && <p className="muted hr-sync">{t('Sincronizado con Meta')}: <span data-no-translate>{formatDate(data.lastSync, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York' })} EST</span></p>}</div>
      <button className="secondary-button" type="button" onClick={load}>{t('Actualizar')}</button>
    </header>

    <div className="mb-counters">
      <div className="mb-counter"><span>{t('Clientes con datos')}</span><strong data-no-translate>{totals.withData}</strong></div>
      <button type="button" className={`mb-counter payment ${filter === 'problems' ? 'selected' : ''}`} onClick={() => setFilter(filter === 'problems' ? 'with_data' : 'problems')}>
        <span>{t('Con problemas')}</span><strong data-no-translate>{totals.problems}</strong></button>
      <div className="mb-counter active"><span>{t('Embudo sano')}</span><strong data-no-translate>{totals.healthy}</strong></div>
      <div className="mb-counter"><span>{t('Gasto 7 días')}</span><strong data-no-translate>{money(totals.spend)}</strong></div>
      <div className={`mb-counter ${totals.waiting ? 'payment' : ''}`}><span>{t('Leads sin llamar')}</span><strong data-no-translate>{totals.waiting}</strong></div>
    </div>

    <details className="content-card hr-legend">
      <summary>{t('Cómo leer esta tabla')}</summary>
      <ul>
        <li><strong>Hook rate</strong> = {t('vistas de 3 segundos ÷ impresiones. Verde desde')} <span data-no-translate>{pct(T.hookGood)}</span>, {t('rojo por debajo de')} <span data-no-translate>{pct(T.hookOk)}</span>.</li>
        <li><strong>Hold rate</strong> = {t('ThruPlays ÷ impresiones. Verde desde')} <span data-no-translate>{pct(T.holdGood)}</span>.</li>
        <li><strong>CTR</strong> = {t('clics al enlace ÷ impresiones. Regla de la agencia: menos de')} <span data-no-translate>{pct(T.ctrGood)}</span> {t('es débil.')}</li>
        <li><strong>CPM</strong> {t('arriba de')} <span data-no-translate>${T.cpmMax}</span> {t('es caro para escalar.')} <strong>CPL</strong> {t('objetivo de')} <span data-no-translate>${T.cplTarget}</span>, {t('alarma arriba de')} <span data-no-translate>${T.cplMax}</span>.</li>
        <li>{t('Lead → cita sale del ciclo actual de GHL. El diagnóstico sigue el camino del lead: anuncio → oferta → formulario → seguimiento.')}</li>
        <li>{t('Llamadas a leads: cuántos leads de los últimos 7 días tienen una llamada saliente en GHL. Si pasa una hora sin llamada, TP OPS avisa en el canal del cliente.')}</li>
      </ul>
    </details>

    <div className="mb-filters">
      <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t('Buscar cliente')} />
      <select value={filter} onChange={(event) => setFilter(event.target.value)}>
        {FILTERS.map((item) => <option key={item.key} value={item.key}>{t(item.label)}</option>)}
      </select>
    </div>

    {error && <p className="form-error" role="alert">{error}</p>}

    <div className="mb-table-wrap">
      <table className="mb-table hr-table">
        <thead><tr>
          <th>{t('Cliente')}</th><th>{t('Diagnóstico')}</th><th>Hook rate</th><th>Hold rate</th><th>CTR</th><th>CPM</th>
          <th>{t('Gasto 7 días')}</th><th>{t('Leads Meta')}</th><th>CPL</th><th>{t('Lead → cita (GHL)')}</th><th>{t('Llamadas a leads (7 días)')}</th><th>{t('Anuncios')}</th>
        </tr></thead>
        <tbody>
          {visible.map((client) => {
            const s = client.summary
            const enough = s.impressions >= T.minImpressions
            const diagnosis = DIAGNOSES[client.diagnosis.key]
            const isOpen = open.has(client.id)
            return <Fragment key={client.id}>
              <tr className={isOpen ? 'hr-open' : ''}>
                <td className="mb-client"><Link to={`/clientes/${client.id}`} data-no-translate><strong>{client.code}</strong> {client.business_name}</Link>
                  <small className="mb-sub">{t(client.status)}</small></td>
                <td className="hr-diagnosis"><span className={`mb-pill ${client.diagnosis.tone === 'warn' ? 'paused' : client.diagnosis.tone || 'draft'}`}>{t(diagnosis.label)}</span>
                  <small className="mb-sub">{t(diagnosis.action)}</small>
                  {client.followUpLeak && <small className="mb-sub hr-low">{t('También el seguimiento: pocos leads de GHL agendan cita.')}</small>}</td>
                <td>{s.videoImpressions ? <Metric value={s.hookRate} format={pct} toneClass={s.videoImpressions >= T.minImpressions ? tone(s.hookRate, T.hookGood, T.hookOk) : ''} /> : <span className="mb-muted">—</span>}</td>
                <td>{s.videoImpressions ? <Metric value={s.holdRate} format={pct} toneClass={s.videoImpressions >= T.minImpressions ? tone(s.holdRate, T.holdGood, T.holdOk) : ''} /> : <span className="mb-muted">—</span>}</td>
                <td><Metric value={s.ctr} format={pct} toneClass={enough ? tone(s.ctr, T.ctrGood, T.ctrOk) : ''} /></td>
                <td><Metric value={s.cpm} format={money} toneClass={enough ? tone(s.cpm, T.cpmMax, T.cpmMax * 1.5, false) : ''} /></td>
                <td data-no-translate>{money(s.spend)}</td>
                <td data-no-translate>{count(s.leads)}</td>
                <td><Metric value={s.cpl} format={money} toneClass={tone(s.cpl, T.cplTarget, T.cplMax, false)} /></td>
                <td>{s.ghlPeriod
                  ? <><Metric value={s.apptRate} format={pct} toneClass={s.ghlLeads >= 3 ? tone(s.apptRate, 0.5, T.apptRateOk) : ''} />
                    <small className="mb-sub" data-no-translate>{s.ghlAppointments} / {s.ghlLeads}</small></>
                  : <span className="mb-muted">—</span>}</td>
                <td><FollowupCell followup={client.followup} /></td>
                <td>{client.ads.length
                  ? <button type="button" className="text-button" onClick={() => toggle(client.id)} aria-expanded={isOpen}>
                    <span data-no-translate>{client.ads.length}</span> {t(isOpen ? 'Ocultar' : 'Ver')} {isOpen ? '▴' : '▾'}</button>
                  : <span className="mb-muted">—</span>}</td>
              </tr>
              {isOpen && <AdRows ads={client.ads} />}
            </Fragment>
          })}
          {!visible.length && <tr><td colSpan="12" className="mb-empty">{t('No hay clientes con esos filtros.')}</td></tr>}
        </tbody>
      </table>
    </div>
  </section>
}
