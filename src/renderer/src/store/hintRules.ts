// Wann welcher leise Tipp passt – reine Regeln, die Texte und Aktionen stehen in hintStore.ts.
import type { PanelId, Settings } from '../../../shared/types'
import { isSimpleOff, moduleOn } from '../desktop/modules'
import { presenceCustomized } from '../../../shared/presence'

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
/** alter Discord-Tipp aus 2.0 – wer ihn gesehen hat, wird nicht noch einmal gefragt */
export const DISCORD_OLD_HINT = 'discord'
/** so viele fertige Claude-Runden seit dem Start, bevor gefragt wird */
export const DISCORD_ASK_AFTER_DONE = 3

export type DiscordAskSettings = Pick<Settings, 'onboarded' | 'hintsSeen' | 'modulesOff'> & {
  discord: Settings['discord']
  streamer: Pick<Settings['streamer'], 'enabled'>
  notify: Pick<Settings['notify'], 'toasts'>
}

export interface DiscordAskCtx {
  settings: DiscordAskSettings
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
 * Gründe aus den Einstellungen, nie zu fragen: schon an, schon gefragt (oder in 2.0 den alten Tipp gesehen),
 * Discord gezielt aus dem Werkzeugkasten genommen, Discord schon eingerichtet oder Karten ganz aus.
 * Gilt für die Regel und noch einmal direkt vor der Karte (askDiscord).
 */
export function discordAskBlocked(s: Pick<DiscordAskSettings, 'hintsSeen' | 'modulesOff' | 'discord'> & { notify?: Pick<Settings['notify'], 'toasts'> }): boolean {
  const seen = s.hintsSeen ?? []
  const off = s.modulesOff ?? []
  return (
    s.discord.enabled ||
    seen.includes(DISCORD_ASK) ||
    seen.includes(DISCORD_OLD_HINT) ||
    // Einsteiger-Satz blendet Discord nur von selbst aus – jede andere Liste mit Discord heißt: bewusst entfernt
    (off.includes('discord') && !isSimpleOff(off)) ||
    presenceCustomized(s.discord) ||
    s.notify?.toasts === false
  )
}

/**
 * Einmalige Frage „Discord-Anzeige einschalten?“ – kein Tipp, gilt deshalb auch bei ausgeschalteten Tipps.
 * Ob Discord überhaupt läuft, prüft der Aufrufer erst danach (asynchron).
 */
export function shouldAskDiscord(c: DiscordAskCtx): boolean {
  const s = c.settings
  return (
    s.onboarded &&
    !discordAskBlocked(s) &&
    c.done >= DISCORD_ASK_AFTER_DONE &&
    !s.streamer.enabled &&
    !c.busy &&
    c.toasts === 0 &&
    c.sinceStart >= HINT_WARMUP_MS &&
    c.sinceLast >= HINT_GAP_MS
  )
}

/** Discord-Schalter benutzt (egal wohin): danach nie mehr fragen */
export function discordAskSeen(seen: readonly string[] | undefined): string[] | null {
  const list = seen ?? []
  return list.includes(DISCORD_ASK) ? null : [...list, DISCORD_ASK]
}

/** „Ja, zeigen“: Anzeige an, ohne Projektnamen, und das Discord-Fenster wieder auffindbar machen */
export function discordAskPatch(s: Pick<Settings, 'discord' | 'modulesOff'>): Pick<Settings, 'discord' | 'modulesOff'> {
  return {
    discord: { ...s.discord, enabled: true, privacy: true },
    modulesOff: (s.modulesOff ?? []).filter((id) => id !== 'discord')
  }
}
