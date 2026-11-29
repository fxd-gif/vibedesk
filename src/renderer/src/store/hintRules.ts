// Wann welcher leise Tipp passt – reine Regeln, die Texte und Aktionen stehen in hintStore.ts.
import type { PanelId, Settings } from '../../../shared/types'
import { moduleOn } from '../desktop/modules'

export type HintId = 'merge' | 'calm' | 'git' | 'scene' | 'toolbox'

/** Mindestabstand zwischen zwei Tipps (auch zur Discord-Frage) */
export const HINT_GAP_MS = 8 * 60_000
/** erst nach dieser Zeit seit dem Start – niemand will beim Hochfahren belehrt werden */
export const HINT_WARMUP_MS = 90_000

export interface HintCtx {
  sessions: number
  /** wie oft eine Session schon fertig wurde (seit dem Start) */
  done: number
  edits: boolean
  /** sichtbare, nicht minimierte Fenster */
  visible: number
  settings: { modulesOff: PanelId[] }
}

/** Reihenfolge = Vorrang */
const RULES: { id: HintId; when(c: HintCtx): boolean }[] = [
  { id: 'merge', when: (c) => c.sessions >= 2 && moduleOn('merge', c.settings.modulesOff) },
  { id: 'calm', when: (c) => c.visible >= 4 },
  { id: 'git', when: (c) => c.sessions > 0 && c.edits },
  { id: 'scene', when: (c) => c.done >= 1 },
  { id: 'toolbox', when: (c) => c.done >= 3 && c.settings.modulesOff.length > 0 }
]

/** nächster fälliger Tipp oder null – jeder kommt nur einmal */
export function nextHint(c: HintCtx, seen: readonly string[]): HintId | null {
  return RULES.find((r) => !seen.includes(r.id) && r.when(c))?.id ?? null
}

/** Merker in `hintsSeen`: die Discord-Frage kam schon (einmal pro Installation) */
export const DISCORD_ASK = 'discord-ask'
/** so viele fertige Claude-Runden seit dem Start, bevor gefragt wird */
export const DISCORD_ASK_AFTER_DONE = 3

export interface DiscordAskCtx {
  settings: Pick<Settings, 'onboarded' | 'hintsSeen'> & { discord: Pick<Settings['discord'], 'enabled'>; streamer: Pick<Settings['streamer'], 'enabled'> }
  /** fertige Claude-Runden seit dem Start */
  done: number
  /** Fokus-Runde läuft oder Zen-Modus an */
  busy: boolean
  /** offene Karten unten rechts */
  toasts: number
  /** ms seit dem Start */
  sinceStart: number
  /** ms seit dem letzten Tipp (oder der letzten Frage) */
  sinceLast: number
}

/**
 * Einmalige Frage „Discord-Anzeige einschalten?“ – kein Tipp, gilt deshalb auch bei ausgeschalteten Tipps.
 * Ob Discord überhaupt läuft, prüft der Aufrufer erst danach (asynchron).
 */
export function shouldAskDiscord(c: DiscordAskCtx): boolean {
  const s = c.settings
  return (
    s.onboarded &&
    !s.discord.enabled &&
    !(s.hintsSeen ?? []).includes(DISCORD_ASK) &&
    c.done >= DISCORD_ASK_AFTER_DONE &&
    !s.streamer.enabled &&
    !c.busy &&
    c.toasts === 0 &&
    c.sinceStart >= HINT_WARMUP_MS &&
    c.sinceLast >= HINT_GAP_MS
  )
}

/** „Ja, zeigen“: Anzeige an, ohne Projektnamen, und das Discord-Fenster wieder auffindbar machen */
export function discordAskPatch(s: Pick<Settings, 'discord' | 'modulesOff'>): Pick<Settings, 'discord' | 'modulesOff'> {
  return {
    discord: { ...s.discord, enabled: true, privacy: true },
    modulesOff: (s.modulesOff ?? []).filter((id) => id !== 'discord')
  }
}
