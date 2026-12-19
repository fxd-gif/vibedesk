// Weiter nach dem Limit: Meldet Claude „limit reached · resets 10:30pm“, schickt VibeDesk nach dem Reset von selbst „mach weiter“.
import { locale, t } from '../../../shared/i18n'
import { create } from 'zustand'
import { api } from '../api'
import { limitFromHook, RESUME_GRACE_MS, resumePrompt, scanLimit } from '../../../shared/limitReset'
import { inform } from './notifyStore'
import { sendToSession } from './sessionPrompt'
import { sessionAgent, useSessions } from './sessionStore'
import { useSettings } from './settingsStore'

interface ResumeState {
  /** Session → Zeitpunkt, zu dem es weitergeht */
  plans: Record<string, number>
}

export const useResume = create<ResumeState>(() => ({ plans: {} }))

const timers: Record<string, ReturnType<typeof setTimeout>> = {}
let ticker: ReturnType<typeof setInterval> | null = null

/**
 * Nach Standby oder Drosselung im Hintergrund kommen lange Timer zu spät – darum zusätzlich alle 30 s auf die echte
 * Uhrzeit schauen. Solange etwas geplant ist, bleibt der PC wach (kein Standby, Bildschirm darf aus).
 */
function syncWatch(): void {
  const pending = Object.keys(useResume.getState().plans).length > 0
  api.app.keepAwake(pending)
  if (pending && !ticker) {
    ticker = setInterval(() => {
      const now = Date.now()
      for (const [id, at] of Object.entries(useResume.getState().plans)) if (now >= at) resume(id)
    }, 30_000)
  } else if (!pending && ticker) {
    clearInterval(ticker)
    ticker = null
  }
}

export const fmtTime = (t: number): string => new Date(t).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })

export function cancelResume(id: string): void {
  clearTimeout(timers[id])
  delete timers[id]
  useResume.setState((s) => {
    const plans = { ...s.plans }
    delete plans[id]
    return { plans }
  })
  syncWatch()
}

function resume(id: string): void {
  cancelResume(id)
  const alive = useSessions.getState().sessions.some((s) => s.id === id) && useSessions.getState().exited[id] === undefined
  if (!alive) return
  // erst ein Esc – falls Claude noch das Limit-Auswahlmenü zeigt –, dann der Auftrag
  api.sessions.write(id, '\x1b')
  setTimeout(() => sendToSession(id, resumePrompt(), false), 700)
  const name = useSessions.getState().sessions.find((s) => s.id === id)?.name ?? 'Claude'
  inform(t('{name} macht weiter', { name }), t('Das Nutzungslimit ist wieder frei.'))
}

export function planResume(id: string, resetAt: number): void {
  const at = resetAt + RESUME_GRACE_MS
  // dieselbe Meldung wird beim Neuzeichnen mehrfach ausgegeben – nur einmal planen
  if (useResume.getState().plans[id] === at) return
  clearTimeout(timers[id])
  timers[id] = setTimeout(() => resume(id), Math.max(0, at - Date.now()))
  useResume.setState((s) => ({ plans: { ...s.plans, [id]: at } }))
  syncWatch()
  const name = useSessions.getState().sessions.find((s) => s.id === id)?.name ?? 'Claude'
  inform(t('Limit erreicht – {name} macht um {time} weiter', { name, time: fmtTime(at) }), t('VibeDesk schickt Claude dann von selbst „mach weiter“. Abbrechen kannst du oben im Terminal.'), [{ label: t('Nicht weitermachen'), run: () => cancelResume(id) }])
}

const DAY_MS = 24 * 3600_000
/** Die Meldung nennt nur eine Uhrzeit: Bis so lange nach dem Reset heißt „morgen um dieselbe Zeit“ in Wahrheit „gerade eben“ */
const LATE_MS = 3600_000
/** Ist das Limit trotz Reset noch nicht frei, gibt es so viele weitere Versuche in diesem Abstand */
const RETRIES = 3
const RETRY_MS = 5 * 60_000

const justReset = (at: number, now: number): boolean => at - DAY_MS <= now && now - (at - DAY_MS) < LATE_MS

let wired = false
export function wireResume(): void {
  if (wired) return
  wired = true
  const carry: Record<string, string> = {}
  /** Session → zuletzt gemeldeter Reset und Versuche danach */
  const known: Record<string, { at: number; tries: number }> = {}
  api.on.sessionData((id, data) => {
    // „Limit-Weiter“ kennt nur die Meldung von Claude Code
    if (useSettings.getState().s?.autoResume === false || sessionAgent(id) !== 'claude') return
    const now = Date.now()
    const r = scanLimit(data, carry[id] ?? '', now)
    carry[id] = r.carry
    if (!r.at) return
    carry[id] = ''
    // Das Terminal zeichnet alte Meldungen neu. Nach dem Reset ergäbe dieselbe Uhrzeit „morgen“ und würde den Plan überschreiben
    const last = known[id]
    if (justReset(r.at, now) || (last && r.at >= last.at && (r.at - last.at) % DAY_MS === 0)) return
    known[id] = { at: r.at, tries: 0 }
    planResume(id, r.at)
  })
  // Verlässlicher Weg: Claude Code meldet das Limit selbst per StopFailure-Hook (das Terminal ist seit dem
  // Hintergrund-Dienst nur eine angehängte Ansicht, dort kommt die Meldung nicht immer lesbar an)
  api.on.hookEvent((e) => {
    const id = e.sessionId
    const now = Date.now()
    // Eine Runde ist durchgelaufen → kein Limit (mehr), auch wenn im Terminal etwas danach aussah
    if (e.name === 'Stop' || e.name === 'BrainTend') {
      if (known[id]) known[id].tries = 0
      if (useResume.getState().plans[id]) cancelResume(id)
      return
    }
    // Nach dem Reset hat schon jemand weitergemacht (Claude Code selbst oder du) – nicht mit Esc dazwischengehen
    if (e.name === 'UserPromptSubmit') {
      const at = useResume.getState().plans[id]
      if (at && now >= at - RESUME_GRACE_MS) cancelResume(id)
      return
    }
    if (useSettings.getState().s?.autoResume === false) return
    const at = limitFromHook(e.name, e.payload, now)
    if (!at) return
    if (justReset(at, now)) {
      // Reset-Zeit ist vorbei, das Limit aber noch nicht frei: bald noch einmal statt erst morgen
      const last = (known[id] ??= { at: at - DAY_MS, tries: 0 })
      if (useResume.getState().plans[id] || last.tries >= RETRIES) return
      last.tries++
      return planResume(id, now + RETRY_MS)
    }
    if (known[id]?.at !== at) known[id] = { at, tries: 0 }
    planResume(id, at)
  })
  api.on.sessionExit((id) => {
    delete carry[id]
    delete known[id]
    cancelResume(id)
  })
}
