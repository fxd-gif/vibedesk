// Welche Tasten gehören dem Ausblick? Liegt die Befehlspalette, ein Dialog oder ein Eingabefeld darüber,
// gehören sie diesen – der Ausblick hört dann nicht mit (sonst öffnet Enter eine Session statt den Befehl auszuführen).

/** Alles, was Tasten für sich braucht: Palette, Dialoge, Eingabefelder */
export const OVERLAY_SELECTOR = '.pal-backdrop, .pal, .dlg-backdrop, .dlg, input, textarea, select, [contenteditable]'

interface Probe {
  closest?: (selector: string) => unknown
}

/** `target`: Ziel des Tastendrucks. `overlayOpen`: liegt irgendwo eine Palette/ein Dialog (auch wenn der Fokus woanders ist). */
export function outlookYieldsKey(target: Probe | null | undefined, overlayOpen: boolean): boolean {
  if (overlayOpen) return true
  // das versteckte Eingabefeld von xterm ist kein „Eingabefeld“: das Terminal bekommt im Ausblick keine Tasten
  if (target?.closest?.('.xterm')) return false
  return !!target?.closest?.(OVERLAY_SELECTOR)
}
