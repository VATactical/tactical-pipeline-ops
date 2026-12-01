import { lazy, Suspense } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useLanguage } from '../i18n/LanguageContext'
import LoadingScreen from '../components/LoadingScreen'

// Agency-wide ads in one place: Campaigns (the campaign setup per client, formerly Media Buyer) and
// Performance (hook rate, funnel diagnosis and lead calls) and Leads (follow-up status of every lead). Each client's own view lives in the
// dossier's Campaign tab.
const MediaBuyerPage = lazy(() => import('./MediaBuyerPage'))
const HookRatePage = lazy(() => import('./HookRatePage'))
const LeadsTrackerPage = lazy(() => import('./LeadsTrackerPage'))

const TABS = [
  { key: 'rendimiento', label: 'Rendimiento' },
  { key: 'campanas', label: 'Campañas' },
  { key: 'leads', label: 'Leads' },
]

export default function AdsPage() {
  const { t } = useLanguage()
  const [searchParams, setSearchParams] = useSearchParams()
  const active = TABS.some((tab) => tab.key === searchParams.get('tab')) ? searchParams.get('tab') : TABS[0].key
  const select = (key) => {
    const next = new URLSearchParams(searchParams)
    next.set('tab', key)
    setSearchParams(next, { replace: true })
  }
  return <div className="ads-page">
    <nav className="ads-tabs" role="tablist" aria-label={t('Secciones de Ads')}>
      {TABS.map((tab) => <button key={tab.key} type="button" role="tab" aria-selected={active === tab.key}
        className={active === tab.key ? 'active' : ''} onClick={() => select(tab.key)}>{t(tab.label)}</button>)}
    </nav>
    <Suspense fallback={<LoadingScreen />}>
      {active === 'campanas' ? <MediaBuyerPage /> : active === 'leads' ? <LeadsTrackerPage /> : <HookRatePage />}
    </Suspense>
  </div>
}
