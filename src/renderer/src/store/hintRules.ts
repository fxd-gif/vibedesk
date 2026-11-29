// Wann welcher leise Tipp passt – reine Regeln, die Texte und Aktionen stehen in hintStore.ts.
import type { PanelId, Settings } from '../../../shared/types'
import { isSimpleOff, moduleOn } from '../desktop/modules'
import { presenceCustomized } from '../../../shared/presence'
import { starAskDue } from '../../../shared/starAsk'

export type HintId = 'merge' | 'calm' | 'git' | 'scene' | 'toolbox'

/** Mindestabstand zwischen zwei Tipps oder einmaligen Fragen (Discord, Stern, Mitzählen) */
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

/** was jede einmalige Frage aus den Einstellungen braucht */
export type AskSettings = Pick<Settings, 'onboarded'> & {
  streamer: Pick<Settings['streamer'], 'enabled'>
  notify: Pick<Settings['notify'], 'toasts'>
}

export type DiscordAskSettings = AskSettings & Pick<Settings, 'hintsSeen' | 'modulesOff'> & { discord: Settings['discord'] }

export type StarAskSettings = AskSettings & Partial<Pick<Settings, 'doneCount' | 'starAsked'>>

/** Lage im Moment – gemeinsam für Discord- und Stern-Frage */
export interface AskCtx<S extends AskSettings = AskSettings> {
  settings: S
  /** Fokus-Runde läuft oder Zen-Modus an */
  busy: boolean
  /** offene Karten unten rechts */
  toasts: number
  /** ms seit dem Start */
  sinceStart: number
  /** ms seit dem letzten Tipp (oder der letzten Frage) */
  sinceLast: number
}

export interface DiscordAskCtx extends AskCtx<DiscordAskSettings> {
  /** fertige Claude-Runden seit dem Start */
  done: number
}

export type StarAskCtx = AskCtx<StarAskSettings>

/**
 * Darf gerade überhaupt eine einmalige Frage kommen? Nie vor dem Onboarding, nie bei ausgeschalteten Karten,
 * nie im Stream, nie in Fokus-Runde oder Zen-Modus, nie über einer anderen Karte – und erst nach Aufwärmzeit und Abstand.
 */
export function askWindowOpen(c: AskCtx): boolean {
  const s = c.settings
  return (
    s.onboarded &&
    s.notify?.toasts !== false &&
    !s.streamer.enabled &&
    !c.busy &&
    c.toasts === 0 &&
    c.sinceStart >= HINT_WARMUP_MS &&
    c.sinceLast >= HINT_GAP_MS
  )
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
  return askWindowOpen(c) && !discordAskBlocked(c.settings) && c.done >= DISCORD_ASK_AFTER_DONE
}

/**
 * Einmalige Stern-Bitte: fällig nach der zehnten fertigen Runde, gezeigt aber nur in einem ruhigen Moment.
 * Ist der Moment nie ruhig (z. B. Karten dauerhaft aus), kommt sie nie – so soll es sein.
 */
export function shouldAskStar(c: StarAskCtx): boolean {
  return askWindowOpen(c) && starAskDue(c.settings.doneCount ?? 0, !!c.settings.starAsked)
}

export type AskId = 'discord' | 'star'

export interface NextAskCtx extends AskCtx<DiscordAskSettings & StarAskSettings> {
  done: number
  /** ms seit der letzten Discord-Prüfung, bei der Discord nicht lief – erst nach dem Abstand wieder schauen */
  sinceDiscordCheck: number
}

/** welche einmalige Frage jetzt dran ist – höchstens eine, Discord vor dem Stern */
export function nextAsk(c: NextAskCtx): AskId | null {
  if (shouldAskDiscord({ ...c, sinceLast: Math.min(c.sinceLast, c.sinceDiscordCheck) })) return 'discord'
  if (shouldAskStar(c)) return 'star'
  return null
}

export interface CountAskCtx {
  settings: AskSettings & Pick<Settings, 'countMe'> & Partial<Pick<Settings, 'countMeAsked'>>
  /** Fokus-Runde läuft oder Zen-Modus an */
  busy: boolean
  /** eine Karte ist offen, die bis zum Klick stehen bleibt (andere Frage, „wartet“, Fehler …) */
  staying: boolean
}

/**
 * Mitzähl-Frage zu ihrem Zeitpunkt (3 min nach dem Start): 'ask' = jetzt zeigen, 'later' = gleich noch einmal
 * schauen (Stream, Fokus, andere Karte offen), 'never' = in dieser Sitzung nicht mehr.
 */
export function countAskStep(c: CountAskCtx): 'ask' | 'later' | 'never' {
  const s = c.settings
  if (!s.onboarded || s.countMe !== null || (s.countMeAsked ?? 0) >= 2 || s.notify?.toasts === false) return 'never'
  if (s.streamer.enabled || c.busy || c.staying) return 'later'
  return 'ask'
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
