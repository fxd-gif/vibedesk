// Werkzeugkasten: Module, die man ausblenden kann. Der Kern (Projekte, Sessions, Atmosphäre, Inspector, Editor, Git) bleibt immer.
import type { PanelId } from '../../../shared/types'

/** Reihenfolge im Werkzeugkasten */
export const MODULES: PanelId[] = ['brain', 'merge', 'prompts', 'skills', 'addons', 'companion', 'lounge', 'discord', 'streamer']

/** „Einfach“ beim ersten Start: nur der Kern plus Gehirn, Merge Studio, Prompts und Skills */
export const SIMPLE_OFF: PanelId[] = ['addons', 'companion', 'lounge', 'discord', 'streamer']

/** Entspricht die Liste genau dem Einsteiger-Satz SIMPLE_OFF (Reihenfolge egal)? */
export function isSimpleOff(off: readonly string[] | undefined): boolean {
  const o = off ?? []
  return o.length === SIMPLE_OFF.length && SIMPLE_OFF.every((x) => o.includes(x))
}

export const isModule = (id: string): boolean => (MODULES as string[]).includes(id)

/** Ist ein Fenster sichtbar erlaubt? Kern-Fenster immer. */
export function moduleOn(id: string, off: readonly string[] | undefined): boolean {
  return !isModule(id) || !(off ?? []).includes(id)
}
