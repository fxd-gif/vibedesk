// Gemeinsamer Takt für Tipps und einmalige Fragen (Discord, Stern, Mitzählen): wann zuletzt eine kam – damit nie zwei kurz hintereinander auftauchen.
import { useFocus } from './focusStore'
import { useUi } from './uiStore'

let last = 0

/** Zeitpunkt (ms) des letzten Tipps oder der letzten Frage – 0 = noch keiner in dieser Sitzung */
export function lastAsk(): number {
  return last
}

/** Tipp oder Frage ist gerade erschienen */
export function markAsk(at = Date.now()): void {
  last = at
}

/** Fokus-Runde läuft oder Zen-Modus an – dann kommt keine Frage */
export function busyNow(): boolean {
  return useFocus.getState().state.phase === 'work' || !!useUi.getState().zen
}
