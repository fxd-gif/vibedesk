// Leise Tipps statt neuer Symbole: Jeder Tipp kommt höchstens einmal, nie in Fokus-Runden und nie, wenn schon eine Karte da ist.
// Im selben Takt kommen die einmaligen Fragen (Discord, Stern) – höchstens eine, mit Abstand zu jedem Tipp und jeder Frage.
import { t } from '../../../shared/i18n'
import { openPanel } from '../windows/palette/CommandPalette'
import { openSettings } from '../windows/SettingsWindow'
import { toggleZen, tidyNow } from '../desktop/calm'
import { inform, useNotify, type NoticeAction } from './notifyStore'
import { useSessions } from './sessionStore'
import { useSettings } from './settingsStore'
import { useUi } from './uiStore'
import { hasEdits } from './workflowReducer'
import { useWorkflow } from './workflowStore'
import { HINT_GAP_MS as GAP_MS, HINT_WARMUP_MS as WARMUP_MS, nextAsk, nextHint, type HintId } from './hintRules'
import { busyNow, lastAsk, markAsk } from './askGate'
import { askDiscord } from './discordAsk'

const CHECK_MS = 20_000

export interface Hint {
  id: HintId
  title(): string
  body(): string
  actions(): NoticeAction[]
}

export const HINTS: Hint[] = [
  {
    id: 'merge',
    title: () => t('Zwei Sessions laufen parallel'),
    body: () => t('Merge Studio zeigt, ob sie sich in die Quere kommen, und führt sie sicher zusammen.'),
    actions: () => [{ label: t('Merge Studio öffnen'), primary: true, run: () => openPanel('merge') }]
  },
  {
    id: 'calm',
    title: () => t('Viel offen?'),
    body: () => t('Strg+. zeigt nur noch Claude – oder räum die übrigen Fenster mit einem Klick weg.'),
    actions: () => [
      { label: t('Zen-Modus'), primary: true, run: () => toggleZen() },
      { label: t('Aufräumen'), run: tidyNow }
    ]
  },
  {
    id: 'git',
    title: () => t('Claude hat Dateien geändert'),
    body: () => t('Im Git-Fenster siehst du, was neu ist, und committest mit einem Klick.'),
    actions: () => [{ label: t('Git öffnen'), primary: true, run: () => openPanel('git') }]
  },
  {
    id: 'scene',
    title: () => t('Lust auf eine andere Aussicht?'),
    body: () => t('Stadt bei Nacht, Tokio-Gasse oder ein eigenes Bild – dazu Lofi oder Spotify.'),
    actions: () => [{ label: t('Atmosphäre öffnen'), primary: true, run: () => openPanel('ambience') }]
  },
  {
    id: 'toolbox',
    title: () => t('Es gibt noch mehr'),
    body: () => t('Handy-Begleiter, Discord, Addons und mehr schaltest du im Werkzeugkasten dazu.'),
    actions: () => [{ label: t('Werkzeugkasten'), primary: true, run: () => openSettings('toolbox') }]
  }
]


let wired = false
export function wireHints(): void {
  if (wired) return
  wired = true
  const started = Date.now()
  let done = 0
  // Discord-Frage: läuft gerade eine Prüfung, bzw. wann zuletzt ohne laufendes Discord geprüft
  let asking = false
  let askedAt = 0
  // Übergänge nach „fertig“ zählen
  let prev: Record<string, string> = {}
  useWorkflow.subscribe((w) => {
    const now: Record<string, string> = {}
    for (const [id, s] of Object.entries(w.sessions)) {
      now[id] = s.status
      if (s.status === 'done' && prev[id] !== 'done') done++
    }
    prev = now
  })
  setInterval(() => {
    const s = useSettings.getState().s
    if (!s?.onboarded) return
    const at = Date.now()
    const busy = busyNow()
    const toasts = useNotify.getState().toasts.length
    // einmalige Fragen, keine Tipps – deshalb auch bei ausgeschalteten Tipps; während die Discord-Prüfung läuft, nichts anderes
    if (asking) return
    const ask = nextAsk({ settings: s, done, busy, toasts, sinceStart: at - started, sinceLast: at - lastAsk(), sinceDiscordCheck: at - askedAt })
    if (ask === 'discord') {
      // läuft Discord nicht, erst nach dem Abstand wieder schauen (askedAt) – den gemeinsamen Zeitpunkt setzt nur eine gezeigte Frage
      asking = true
      askedAt = at
      void askDiscord().finally(() => (asking = false))
      return
    }
    if (ask === 'star') {
      // wie in notifyStore nachgeladen – die Karte prüft selbst noch einmal, ob sie fällig ist
      void import('./starAsk').then((m) => m.askStar())
      return
    }
    if (!s.hintsOn) return
    if (at - started < WARMUP_MS || at - lastAsk() < GAP_MS) return
    if (busy || toasts) return
    const ui = useUi.getState()
    const id = nextHint(
      {
        sessions: useSessions.getState().sessions.length,
        done,
        edits: hasEdits(useWorkflow.getState()),
        visible: ui.open.filter((id) => !ui.minimized.includes(id)).length,
        settings: s
      },
      s.hintsSeen ?? []
    )
    const hint = HINTS.find((h) => h.id === id)
    if (!hint) return
    markAsk(at)
    useSettings.getState().set({ hintsSeen: [...(s.hintsSeen ?? []), hint.id] })
    inform(hint.title(), hint.body(), hint.actions(), 'hint')
  }, CHECK_MS)
}
