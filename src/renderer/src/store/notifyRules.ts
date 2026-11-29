// Wohin eine Mitteilung geht: Verlauf, Karte unten rechts, Windows-Benachrichtigung – oder erst nach der Fokus-Runde.
import { tn } from '../../../shared/i18n'
import type { NoticeKind, NotifySettings } from '../../../shared/types'

/** Wichtig genug, um auch in Fokus-Runden sofort zu erscheinen */
export const URGENT: ReadonlySet<NoticeKind> = new Set(['waiting', 'error', 'watch'])

export const LOG_MAX = 50

export interface RouteCtx {
  appFocused: boolean
  /** Fokus-Timer steht in einer Arbeitsphase */
  inFocus: boolean
  /** das Betroffene ist schon im Blick (z. B. Terminal liegt oben) */
  visible: boolean
}

export interface Route {
  log: boolean
  toast: boolean
  os: boolean
  /** bis nach der Fokus-Runde zurückgehalten */
  held: boolean
}

const NONE: Route = { log: false, toast: false, os: false, held: false }

export function route(kind: NoticeKind, cfg: NotifySettings, ctx: RouteCtx): Route {
  if (!cfg.kinds[kind]) return NONE
  // wer gerade hinschaut, braucht keine Meldung
  if (ctx.appFocused && ctx.visible) return NONE
  const held = cfg.focusQuiet && ctx.inFocus && !URGENT.has(kind)
  return {
    log: true,
    held,
    toast: cfg.toasts && !held,
    os: cfg.windows && !ctx.appFocused && !held
  }
}

export interface LogEntry {
  id: number
  key?: string
}

/** Neueste vorn; ein Eintrag mit gleichem key ersetzt den alten (z. B. „wartet“ derselben Session). */
export function pushLog<T extends LogEntry>(log: T[], n: T, max = LOG_MAX): T[] {
  const rest = n.key ? log.filter((x) => x.key !== n.key) : log
  return [n, ...rest].slice(0, max)
}

export interface ToastLike {
  kind: string
  /** bleibt stehen, bis man einen Knopf drückt */
  sticky?: boolean
}

/** Karte bleibt, bis man klickt: einmalige Fragen (sticky) und Wichtiges (wartet, Fehler, Wächter) */
export function staysOpen(n: ToastLike): boolean {
  return !!n.sticky || URGENT.has(n.kind as NoticeKind)
}

/**
 * Karten auf `max` kürzen (neueste vorn). Es fliegen nur die ältesten Karten, die ohnehin von selbst verschwinden
 * („fertig“, kurze Hinweise). Einmalige Fragen und Wichtiges bleiben, bis man klickt – auch über `max` hinaus;
 * die Anzeige zeigt ohnehin nur eine Karte und „+n weitere“. Die neueste Karte bleibt immer.
 */
export function trimToasts<T extends ToastLike>(list: T[], max: number): T[] {
  const out = [...list]
  for (let i = out.length - 1; i >= 1 && out.length > max; i--) if (!staysOpen(out[i])) out.splice(i, 1)
  return out
}

export function heldSummary(count: number): string {
  return tn(count, 'Während der Fokus-Runde kam {n} Mitteilung', 'Während der Fokus-Runde kamen {n} Mitteilungen')
}
