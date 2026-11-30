import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { useLanguage } from '../i18n/LanguageContext'
import { navGroups } from './navigation'

// First-time guided tour. Shown once per user and browser; "Ver recorrido" in Mi cuenta reopens it.
const MANUAL_URL = 'https://claude.ai/artifact/1CYqugh7rdv3VUFqqZbNpT'
const storageKey = (userId) => `tp-tour-v1:${userId}`
export const TOUR_EVENT = 'tp-tour-start'
export const startGuidedTour = () => window.dispatchEvent(new Event(TOUR_EVENT))

// One step per menu entry. `to` matches the nav item, so hidden sections are skipped.
const MENU_STEPS = {
  '/': { title: 'Panel', body: 'Tu resumen del día: pendientes, clientes con alertas y accesos rápidos. Empieza aquí cada mañana.' },
  '/clientes': { title: 'Clientes', body: 'Cada cliente abre su dossier: datos, WWWW, checklist con evidencia, Campaña, bitácora y auditoría. Es la fuente de verdad.' },
  '/ciclo': { title: 'Ciclo de vida', body: 'Un tablero con una columna por etapa. Mueve la tarjeta del cliente el mismo día que cambia de etapa.' },
  '/tickets': { title: 'Tickets', body: 'Todo lo que bloquea a un cliente va aquí, con responsable, prioridad y fecha de seguimiento. Se sincroniza con Slack.' },
  '/ads': { title: 'Ads', body: 'Campañas: el brief del media buyer (X/9) con sugerencias. Rendimiento: hook rate, embudo, diagnóstico y leads sin llamar.' },
  '/eod-reports': { title: 'EOD Reports', body: 'Envía un solo reporte al terminar tu turno, con las horas de cada actividad. Sin horas no se puede enviar.' },
  '/mi-equipo': { title: 'Mi equipo', body: 'Quién es quién en el equipo y cómo contactarlo por Slack o WhatsApp.' },
  '/equipo': { title: 'Usuarios', body: 'Altas de usuarios, departamentos y permisos.' },
  '/mi-empresa': { title: 'Mi empresa', body: 'Datos de la empresa, logo y plantillas como el checklist de lanzamiento.' },
}

function buildSteps(profile) {
  const steps = [{ key: 'welcome', title: 'Bienvenido a TP OPS', body: 'TP OPS es la fuente de verdad de cada cliente. En un minuto te mostramos dónde está cada cosa. Puedes salir cuando quieras.' }]
  for (const group of navGroups) {
    for (const item of group.items) {
      if (item.show && !item.show(profile)) continue
      const step = MENU_STEPS[item.to]
      if (step) steps.push({ key: item.to, target: `[data-tour="${item.to}"]`, ...step })
    }
  }
  steps.push({ key: 'account', target: '[data-tour="/mi-cuenta"]', title: 'Mi cuenta', body: 'Tu idioma, zona horaria, avatar y contraseña. Desde aquí puedes volver a ver este recorrido.' })
  steps.push({ key: 'done', title: '¡Listo!', body: 'Las alertas de leads, la revisión de los lunes y el borrador de los viernes llegan al canal de Slack de cada cliente. Si tienes dudas, abre el manual.', manual: true })
  return steps
}

function useTargetRect(selector, active) {
  const [rect, setRect] = useState(null)
  useLayoutEffect(() => {
    if (!active || !selector) { setRect(null); return undefined }
    const measure = () => {
      const element = document.querySelector(selector)
      const box = element?.getBoundingClientRect()
      // Hidden targets (collapsed mobile menu) fall back to a centered card.
      setRect(box && box.width > 0 && box.height > 0 ? box : null)
    }
    document.querySelector(selector)?.scrollIntoView?.({ block: 'nearest' })
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => { window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true) }
  }, [selector, active])
  return rect
}

export default function GuidedTour() {
  const { profile, user } = useAuth()
  const { t } = useLanguage()
  const userId = user?.id || profile?.id
  const steps = useMemo(() => buildSteps(profile), [profile])
  const [open, setOpen] = useState(false)
  const [index, setIndex] = useState(0)

  useEffect(() => {
    if (!userId) return
    let seen = true
    try { seen = Boolean(window.localStorage.getItem(storageKey(userId))) } catch { seen = true }
    if (!seen) { setIndex(0); setOpen(true) }
  }, [userId])

  useEffect(() => {
    const start = () => { setIndex(0); setOpen(true) }
    window.addEventListener(TOUR_EVENT, start)
    return () => window.removeEventListener(TOUR_EVENT, start)
  }, [])

  const finish = useCallback(() => {
    setOpen(false)
    try { if (userId) window.localStorage.setItem(storageKey(userId), new Date().toISOString()) } catch { /* private mode: show again next time */ }
  }, [userId])

  const step = steps[Math.min(index, steps.length - 1)]
  const rect = useTargetRect(step?.target, open)
  const last = index >= steps.length - 1

  useEffect(() => {
    if (!open) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') finish()
      else if (event.key === 'ArrowRight') setIndex((current) => Math.min(current + 1, steps.length - 1))
      else if (event.key === 'ArrowLeft') setIndex((current) => Math.max(current - 1, 0))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, finish, steps.length])

  if (!open || !step) return null

  const pad = 6
  const spotlight = rect && { top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 }
  const cardStyle = spotlight
    ? { top: Math.max(16, Math.min(spotlight.top, window.innerHeight - 260)), left: Math.min(spotlight.left + spotlight.width + 16, window.innerWidth - 356) }
    : undefined

  return <div className="tour-layer" role="dialog" aria-modal="true" aria-labelledby="tour-title">
    {spotlight ? <div className="tour-spotlight" style={spotlight} aria-hidden="true" /> : <div className="tour-backdrop" aria-hidden="true" />}
    <div className={`tour-card${spotlight ? '' : ' centered'}`} style={cardStyle}>
      <p className="eyebrow">{t('Recorrido guiado')} · {index + 1}/{steps.length}</p>
      <h3 id="tour-title">{t(step.title)}</h3>
      <p>{t(step.body)}</p>
      {step.manual && <p><a href={MANUAL_URL} target="_blank" rel="noreferrer">{t('Abrir el manual de TP OPS')}</a></p>}
      <div className="tour-dots" aria-hidden="true">{steps.map((item, dot) => <i key={item.key} className={dot === index ? 'active' : ''} />)}</div>
      <div className="tour-actions">
        {!last && <button type="button" className="text-button" onClick={finish}>{t('Saltar recorrido')}</button>}
        <span className="tour-spacer" />
        {index > 0 && <button type="button" className="secondary-button compact-button" onClick={() => setIndex(index - 1)}>{t('Atrás')}</button>}
        {last
          ? <button type="button" className="primary-button compact-button" autoFocus onClick={finish}>{t('Terminar')}</button>
          : <button type="button" className="primary-button compact-button" autoFocus onClick={() => setIndex(index + 1)}>{t('Siguiente')}</button>}
      </div>
    </div>
  </div>
}
