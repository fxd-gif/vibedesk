// Benachrichtigungszentrale: Verlauf, Karten unten rechts und Windows-Benachrichtigungen an einem Ort.
import { t, tn } from '../../../shared/i18n'
import { create } from 'zustand'
import { api } from '../api'
import type { NoticeKind, SessionStatus } from '../../../shared/types'
import { heldSummary, pushLog, route, staysOpen, trimToasts } from './notifyRules'
import { useFocus } from './focusStore'
import { sessionAgent, termWin, useSessions } from './sessionStore'
import { agentName } from '../../../shared/agents'
import { HOST_LOST } from '../../../shared/setupHints'
import { useSettings } from './settingsStore'
import { useUi } from './uiStore'
import { useWorkflow } from './workflowStore'
import { openWrapUp, useWrapUp } from './wrapUpStore'

export interface NoticeAction {
  label: string
  primary?: boolean
  run(): void
}

export interface Notice {
  id: number
  /** 'info' = interne Hinweise (z. B. Fokus-Zusammenfassung), gehen nur als Karte raus */
  kind: NoticeKind | 'info'
  title: string
  body?: string
  time: number
  /** gleicher key ersetzt die ältere Mitteilung */
  key?: string
  actions?: NoticeAction[]
  /** Klick auf die Mitteilung selbst */
  onOpen?(): void
  /** gebündelte Karte: so viele Mitteilungen stecken darin */
  count?: number
  /** bleibt stehen, bis man einen Knopf drückt */
  sticky?: boolean
}

interface NotifyState {
  log: Notice[]
  /** sichtbare Karten, neueste vorn */
  toasts: Notice[]
  unread: number
  panel: boolean
  /** in der laufenden Fokus-Runde zurückgehaltene Mitteilungen */
  held: number
}

export const useNotify = create<NotifyState>(() => ({ log: [], toasts: [], unread: 0, panel: false, held: 0 }))

const MAX_TOASTS = 3
/** wichtige Karten bleiben, bis sie erledigt sind – der Rest verschwindet von selbst */
const TOAST_MS: Record<Notice['kind'], number> = { waiting: 0, error: 0, watch: 0, done: 8000, info: 10_000 }

let seq = 0

type NoticeInput = Omit<Notice, 'id' | 'time'>

/** Ruhe-Budget: mehrere „fertig“ werden zu einer Karte – sonst stapeln sich bei parallelen Sessions die Karten */
export function bundleDone(list: Notice[], n: Notice): { list: Notice[]; n: Notice } {
  const prev = n.kind === 'done' ? list.find((x) => x.kind === 'done' && x.key !== n.key) : undefined
  if (!prev) return { list, n }
  const count = (prev.count ?? 1) + 1
  return {
    list: list.filter((x) => x !== prev),
    n: { ...n, key: 'done:bundle', count, title: t('{n} Sessions sind fertig', { n: count }), body: t('Zuletzt: {title}', { title: n.title }), onOpen: () => setPanel(true) }
  }
}

function showToast(input: Notice): void {
  useNotify.setState((s) => {
    const { list, n } = bundleDone(
      s.toasts.filter((x) => !(input.key && x.key === input.key)),
      input
    )
    // einmalige Fragen und Wichtiges dürfen nicht ungesehen herausfallen – gekürzt wird nur, was ohnehin von selbst geht
    return { toasts: trimToasts([n, ...list], MAX_TOASTS) }
  })
  const n = useNotify.getState().toasts[0]
  const ms = n.sticky ? 0 : TOAST_MS[n.kind]
  if (ms) setTimeout(() => dismiss(n.id), ms)
}

/** Meldet etwas. `visible`: das Betroffene ist gerade ohnehin im Blick. */
export function notify(input: NoticeInput & { kind: NoticeKind }, visible = false): void {
  const s = useSettings.getState().s
  if (!s) return
  const r = route(input.kind, s.notify, {
    appFocused: document.hasFocus(),
    inFocus: useFocus.getState().state.phase === 'work',
    visible
  })
  if (!r.log) return
  const n: Notice = { ...input, id: ++seq, time: Date.now() }
  useNotify.setState((st) => ({
    log: pushLog(st.log, n),
    unread: st.panel ? st.unread : st.unread + 1,
    held: st.held + (r.held ? 1 : 0)
  }))
  if (r.toast) showToast(n)
  // im Stream wäre eine Windows-Benachrichtigung mit Projektnamen sichtbar
  if (r.os) api.app.notify(n.id, s.streamer.enabled ? 'VibeDesk' : n.title, s.streamer.enabled ? t('Neue Mitteilung') : n.body ?? '')
}

/** Karte ohne Verlauf – für Hinweise von VibeDesk selbst */
export function inform(title: string, body?: string, actions?: NoticeAction[], key?: string, sticky = false): void {
  showToast({ id: ++seq, kind: 'info', title, body, actions, key, time: Date.now(), sticky })
}

/** offen ist eine Karte, die bis zum Klick stehen bleibt (andere Frage, „wartet“, Fehler …) */
export function stayingOpen(): boolean {
  return useNotify.getState().toasts.some(staysOpen)
}

export function dismiss(id: number): void {
  useNotify.setState((s) => (s.toasts.some((t) => t.id === id) ? { toasts: s.toasts.filter((t) => t.id !== id) } : s))
}

/** Erledigt (z. B. Session wartet nicht mehr): Karte weg, Verlauf bleibt */
export function retract(key: string): void {
  useNotify.setState((s) => (s.toasts.some((t) => t.key === key) ? { toasts: s.toasts.filter((t) => t.key !== key) } : s))
}

export function openNotice(n: Notice): void {
  dismiss(n.id)
  useNotify.setState({ panel: false })
  n.onOpen?.()
}

export function setPanel(open: boolean): void {
  useNotify.setState(open ? { panel: true, unread: 0 } : { panel: false })
}

export function clearLog(): void {
  useNotify.setState({ log: [], unread: 0 })
}

// ---------- Quellen ----------

const sessionName = (id: string): string | undefined => useSessions.getState().sessions.find((s) => s.id === id)?.name

function showSession(id: string): void {
  const ui = useUi.getState()
  ui.focus(termWin(id))
}

function sessionOnTop(id: string): boolean {
  const ui = useUi.getState()
  const win = termWin(id)
  return ui.open[ui.open.length - 1] === win && !ui.minimized.includes(win)
}

/** wann die letzte „Terminal-Host beendet“-Karte kam – die übrigen Sessions im selben Atemzug schweigen */
let hostLostAt = 0

function onStatus(id: string, before: SessionStatus | undefined, now: SessionStatus): void {
  if (before === 'waiting') retract(`waiting:${id}`)
  const name = sessionName(id)
  if (!name) return
  const open: NoticeAction = { label: t('Öffnen'), primary: true, run: () => showSession(id) }
  if (now === 'waiting') {
    const agent = sessionAgent(id)
    // Gemini CLI / Codex: geraten aus der Ruhe im Terminal – vorsichtig formuliert
    const body = agent === 'claude' ? t('Claude braucht eine Antwort oder Freigabe.') : t('{agent} ist gerade still – vermutlich wartet es auf deine Antwort.', { agent: agentName(agent) })
    notify(
      { kind: 'waiting', key: `waiting:${id}`, title: t('{name} wartet auf dich', { name }), body, actions: [open], onOpen: () => showSession(id) },
      sessionOnTop(id)
    )
  } else if (now === 'done' && before === 'working' && sessionAgent(id) === 'claude') {
    // (Gemini CLI / Codex sind nur „fertig“, wenn man sie selbst beendet hat – dafür keine Karte)
    // Runde mit Änderungen: Abschluss (Zusammenfassung, Commit) gleich auf der Karte anbieten
    const files = useWrapUp.getState().turns[id]?.files.length ?? 0
    void import('./starAsk').then((m) => m.noteDone())
    const wrap = files > 0 && useSettings.getState().s?.wrapUp !== false
    notify(
      {
        kind: 'done',
        key: `done:${id}`,
        title: t('{name} ist fertig', { name }),
        body: wrap ? tn(files, 'Claude hat eine Datei geändert.', 'Claude hat {n} Dateien geändert.') : t('Claude hat die Aufgabe abgeschlossen.'),
        actions: wrap ? [{ label: t('Abschluss'), primary: true, run: () => openWrapUp(id) }, { ...open, primary: false }] : [open],
        onOpen: () => showSession(id)
      },
      sessionOnTop(id)
    )
  } else if (now === 'error') {
    // beim bewussten Schließen verschwindet die Session gleich – dann nichts melden
    setTimeout(() => {
      if (!sessionName(id)) return
      // Terminal-Host (Beta) weg: alle Sessions enden zugleich – eine einzige Karte (und eine Windows-Meldung) statt je Session
      if (useSessions.getState().exited[id] === HOST_LOST) {
        if (Date.now() - hostLostAt < 10_000) return
        hostLostAt = Date.now()
        notify({ kind: 'error', key: 'error:host', title: t('Der Terminal-Host wurde beendet'), body: t('Die Sessions darin sind beendet. Starte sie neu – neue Sessions laufen wieder normal.'), actions: [open], onOpen: () => showSession(id) })
        return
      }
      notify({
        kind: 'error',
        key: `error:${id}`,
        title: t('{name} wurde unerwartet beendet', { name }),
        body: sessionAgent(id) === 'claude' ? t('Der Claude-Prozess hat sich mit einem Fehler verabschiedet.') : t('{agent} hat sich mit einem Fehler verabschiedet.', { agent: agentName(sessionAgent(id)) }),
        actions: [{ label: t('Neu starten'), primary: true, run: () => void useSessions.getState().restart(id) }, open],
        onOpen: () => showSession(id)
      })
    }, 400)
  }
}

let wired = false
export function wireNotify(): void {
  if (wired) return
  wired = true
  const prev: Record<string, SessionStatus> = {}
  useWorkflow.subscribe((st) => {
    for (const [id, w] of Object.entries(st.sessions)) {
      const before = prev[id]
      prev[id] = w.status
      if (before !== w.status) onStatus(id, before, w.status)
    }
    for (const id of Object.keys(prev)) {
      if (st.sessions[id]) continue
      delete prev[id]
      retract(`waiting:${id}`)
    }
  })

  // nach der Fokus-Runde gesammelt nachreichen
  useFocus.subscribe((s, p) => {
    if (p.state.phase !== 'work' || s.state.phase === 'work') return
    const { held } = useNotify.getState()
    if (!held) return
    useNotify.setState({ held: 0 })
    inform(heldSummary(held), undefined, [{ label: t('Ansehen'), primary: true, run: () => setPanel(true) }])
  })

  api.on.notifyClick((id) => {
    const n = useNotify.getState().log.find((x) => x.id === id)
    if (n) openNotice(n)
  })
}
