import { useCallback, useEffect, useState } from 'react'
import { useLanguage } from '../i18n/LanguageContext'
import { THRESHOLDS, loadHookRateData, tone } from '../services/hookRateService'
import { loadAdsReports } from '../services/adsReportService'

// Shared pieces of the ad performance views: the agency-wide Ads page (Performance tab) and the
// client's Campaign tab in the dossier.
const T = THRESHOLDS
export const pct = (value) => (value == null ? '—' : `${(value * 100).toFixed(1)}%`)
export const money = (value) => (value == null ? '—' : `$${Number(value).toFixed(value >= 100 ? 0 : 2)}`)
export const count = (value) => (Number(value) || 0).toLocaleString('en-US')

// What each diagnosis means and what to do about it.
export const DIAGNOSES = {
  hook: { label: 'Anuncio: el hook no engancha', action: 'Cambia los primeros 3 segundos: otro gancho, cara del cliente o texto en pantalla.' },
  offer: { label: 'Oferta o copy: pocos clics', action: 'El video engancha pero no convence: prueba otra oferta, CTA o copy.' },
  form: { label: 'Formulario o landing: CPL alto', action: 'Hay clics pero salen caros los leads: revisa preguntas del formulario o la landing.' },
  sales: { label: 'Seguimiento: pocos leads pasan a cita', action: 'El problema está después del lead: AI caller, SMS y llamadas del contratista.' },
  cpm: { label: 'Audiencia: CPM caro', action: 'Meta cobra caro por llegar a esta audiencia: amplía el radio o cambia la segmentación.' },
  healthy: { label: 'Embudo sano', action: 'Escala el anuncio ganador y lanza variaciones de su hook.' },
  few_data: { label: 'Pocos datos', action: `Menos de ${T.minImpressions} impresiones en 7 días: espera antes de juzgar.` },
  no_data: { label: 'Sin datos de Meta (7 días)', action: 'No hay anuncios con impresiones o no tenemos acceso a la cuenta publicitaria.' },
}

export function Metric({ value, format, toneClass, title }) {
  return <span className={`hr-metric ${toneClass || ''}`} title={title} data-no-translate>{format(value)}</span>
}

// Speed to lead from GHL conversations: called / tracked, median time to the first call and who is
// still waiting (no outbound call after 1 hour).
export function FollowupCell({ followup }) {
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


// The funnel as five steps (hook → click → cost → lead → appointment), each colored by its metric,
// with the step the diagnosis points at marked. Shows at a glance where the leads are lost.
const STEP_FOR_DIAGNOSIS = { hook: 'hook', offer: 'click', cpm: 'cost', form: 'lead', sales: 'appt' }
export function FunnelSteps({ summary: s, diagnosisKey }) {
  const { t } = useLanguage()
  const enough = s.impressions >= T.minImpressions
  const steps = [
    { key: 'hook', label: 'Hook', value: s.videoImpressions ? pct(s.hookRate) : '—', tone: s.videoImpressions >= T.minImpressions ? tone(s.hookRate, T.hookGood, T.hookOk) : '' },
    { key: 'click', label: 'Clic', value: pct(s.ctr), tone: enough ? tone(s.ctr, T.ctrGood, T.ctrOk) : '' },
    { key: 'cost', label: 'CPM', value: money(s.cpm), tone: enough ? tone(s.cpm, T.cpmMax, T.cpmMax * 1.5, false) : '' },
    { key: 'lead', label: 'CPL', value: money(s.cpl), tone: tone(s.cpl, T.cplTarget, T.cplMax, false) },
    { key: 'appt', label: 'Cita', value: s.ghlPeriod && s.ghlLeads ? pct(s.apptRate) : '—', tone: s.ghlLeads >= 3 ? tone(s.apptRate, 0.5, T.apptRateOk) : '' },
  ]
  const broken = STEP_FOR_DIAGNOSIS[diagnosisKey]
  return <ol className="hr-funnel" aria-label={t('Embudo')}>
    {steps.map((step) => <li key={step.key} className={`hr-step ${step.tone || 'none'} ${broken === step.key ? 'broken' : ''}`} title={broken === step.key ? t('Aquí se pierde el embudo') : undefined}>
      <span className="hr-step-label">{t(step.label)}</span><strong data-no-translate>{step.value}</strong>
    </li>)}
  </ol>
}

export function AdsTable({ ads }) {
  const { t } = useLanguage()
  return <table className="mb-table hr-ads-table">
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
}

// Campaign tab: the same diagnosis, metrics, ads and lead calls, for one client.
export function ClientPerformancePanel({ clientId }) {
  const { t } = useLanguage()
  const [client, setClient] = useState(null)
  const [error, setError] = useState('')
  const [showAds, setShowAds] = useState(false)
  const load = useCallback(async () => {
    try { const data = await loadHookRateData(clientId); setClient(data.clients[0] || null); setError('') }
    catch (loadError) { setError(t(loadError.message || 'No se pudo cargar el rendimiento.')) }
  }, [clientId, t])
  useEffect(() => { load() }, [load])

  if (error) return <section className="content-card"><p className="form-error" role="alert">{error}</p></section>
  if (!client) return <section className="content-card"><p className="muted">{t('Cargando rendimiento…')}</p></section>
  const s = client.summary
  const enough = s.impressions >= T.minImpressions
  const diagnosis = DIAGNOSES[client.diagnosis.key]
  const metric = (label, node) => <div className="cp-metric"><span>{label}</span>{node}</div>
  return <section className="content-card client-performance">
    <div className="section-heading"><div><p className="eyebrow">{t('Rendimiento · últimos 7 días')}</p><h3>{t(diagnosis.label)}</h3>
      <p className="muted">{t(diagnosis.action)}</p>
      {client.followUpLeak && <p className="hr-low">{t('También el seguimiento: pocos leads de GHL agendan cita.')}</p>}</div>
      <span className={`mb-pill ${client.diagnosis.tone === 'warn' ? 'paused' : client.diagnosis.tone || 'draft'}`}>{t(diagnosis.label)}</span></div>
    <FunnelSteps summary={s} diagnosisKey={client.diagnosis.key} />
    <div className="cp-metrics">
      {metric('Hook rate', s.videoImpressions ? <Metric value={s.hookRate} format={pct} toneClass={s.videoImpressions >= T.minImpressions ? tone(s.hookRate, T.hookGood, T.hookOk) : ''} /> : <span className="mb-muted">—</span>)}
      {metric('Hold rate', s.videoImpressions ? <Metric value={s.holdRate} format={pct} toneClass={s.videoImpressions >= T.minImpressions ? tone(s.holdRate, T.holdGood, T.holdOk) : ''} /> : <span className="mb-muted">—</span>)}
      {metric('CTR', <Metric value={s.ctr} format={pct} toneClass={enough ? tone(s.ctr, T.ctrGood, T.ctrOk) : ''} />)}
      {metric('CPM', <Metric value={s.cpm} format={money} toneClass={enough ? tone(s.cpm, T.cpmMax, T.cpmMax * 1.5, false) : ''} />)}
      {metric(t('Gasto'), <span className="hr-metric" data-no-translate>{money(s.spend)}</span>)}
      {metric(t('Leads Meta'), <span className="hr-metric" data-no-translate>{count(s.leads)}</span>)}
      {metric('CPL', <Metric value={s.cpl} format={money} toneClass={tone(s.cpl, T.cplTarget, T.cplMax, false)} />)}
      {metric(t('Lead → cita (GHL)'), s.ghlPeriod ? <Metric value={s.apptRate} format={(value) => `${pct(value)} · ${s.ghlAppointments}/${s.ghlLeads}`} toneClass={s.ghlLeads >= 3 ? tone(s.apptRate, 0.5, T.apptRateOk) : ''} /> : <span className="mb-muted">—</span>)}
      {metric(t('Llamadas a leads (7 días)'), <FollowupCell followup={client.followup} />)}
    </div>
    {client.ads.length > 0 && <>
      <button type="button" className="text-button" onClick={() => setShowAds(!showAds)} aria-expanded={showAds}>
        {t(showAds ? 'Ocultar anuncios' : 'Ver anuncios')} (<span data-no-translate>{client.ads.length}</span>) {showAds ? '▴' : '▾'}</button>
      {showAds && <div className="mb-table-wrap cp-ads"><AdsTable ads={client.ads} /></div>}
    </>}
  </section>
}

// Clients whose ad account TP OPS cannot read (a personal ad account, no access): the numbers come from the
// latest ADS report entered by hand below ("Reportes de ADS"), with CTR, CPM and CPL worked out from it.
export function ManualMetaPanel({ clientId }) {
  const { t } = useLanguage()
  const [report, setReport] = useState(undefined)
  const [error, setError] = useState('')
  useEffect(() => {
    loadAdsReports(clientId).then((rows) => setReport(rows[0] || null)).catch((loadError) => setError(t(loadError.message || 'No se pudo cargar el reporte.')))
  }, [clientId, t])
  if (error) return <section className="content-card"><p className="form-error" role="alert">{error}</p></section>
  if (report === undefined) return <section className="content-card"><p className="muted">{t('Cargando rendimiento…')}</p></section>
  const head = <div className="section-heading"><div><p className="eyebrow">{t('Rendimiento · métricas manuales')}</p>
    <h3>{report ? `${report.period_start} → ${report.period_end}` : t('Sin métricas registradas')}</h3>
    <p className="muted">{t('TP OPS no tiene acceso a esta cuenta publicitaria (por ejemplo, una cuenta personal). Registra las métricas de Meta a mano en “Reportes de ADS”, abajo.')}</p></div>
    <span className="mb-pill draft">{t('Manual')}</span></div>
  if (!report) return <section className="content-card client-performance">{head}</section>
  const spend = Number(report.spend || 0), impressions = Number(report.impressions || 0), clicks = Number(report.clicks || 0), leads = Number(report.leads || 0)
  const metric = (label, node) => <div className="cp-metric"><span>{label}</span>{node}</div>
  const value = (text) => <span className="hr-metric" data-no-translate>{text}</span>
  return <section className="content-card client-performance">
    {head}
    <div className="cp-metrics">
      {metric(t('Gasto'), value(money(spend)))}
      {metric(t('Impresiones'), value(count(impressions)))}
      {metric(t('Clics'), value(count(clicks)))}
      {metric('CTR', value(impressions ? pct(clicks / impressions) : '—'))}
      {metric('CPM', value(impressions ? money((spend * 1000) / impressions) : '—'))}
      {metric(t('Leads Meta'), value(count(leads)))}
      {metric('CPL', value(leads ? money(spend / leads) : '—'))}
      {metric(t('Citas'), value(count(report.appointments)))}
    </div>
  </section>
}
