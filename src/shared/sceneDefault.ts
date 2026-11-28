// Standard-Hintergrund und Rückfälle der Szene – rein und testbar (tests/sceneDefault.test.ts).
// Seit 2.1 ist der Zeichenregen der Standard, vorher war es die Stadt bei Nacht.
import { DESK_SCENES } from './desk'
import { isLivingScene, LIVING_PREFIX } from './living'

/** Standard-Hintergrund: Zeichenregen (ASCII_SCENE in ambience/sceneParams.ts) */
export const DEFAULT_SCENE = 'ascii'
/** bisheriger Standard – nur noch für die einmalige Umstellung */
export const OLD_DEFAULT_SCENE = 'city'

/** eingebaute Szene, eigenes Bild (custom:…) oder lebende Szene (living:…)? */
export function knownScene(scene: unknown): scene is string {
  if (typeof scene !== 'string' || !scene) return false
  return (DESK_SCENES as readonly string[]).includes(scene) || (scene.startsWith('custom:') && scene.length > 7) || isLivingScene(scene)
}

/** Unbekannte, leere oder kaputte Werte fallen auf den Standard zurück. */
export const normalizeScene = (scene: unknown): string => (knownScene(scene) ? scene : DEFAULT_SCENE)

/**
 * Einmalige Umstellung beim ersten Start mit Zeichenregen als Standard: Wer noch die alte Standard-Szene
 * „Stadt“ hat, bekommt einmal den Zeichenregen. Der Merker `asciiDefault` sorgt dafür, dass es nur einmal
 * passiert – wer danach wieder die Stadt wählt, behält sie. Eigene Bilder, Wald, Tokio und lebende Szenen
 * bleiben, wie sie sind.
 */
export function migrateScene(stored: { scene?: unknown; asciiDefault?: unknown }): { scene: string; asciiDefault: true } {
  const scene = normalizeScene(stored.scene)
  if (stored.asciiDefault === true) return { scene, asciiDefault: true }
  return { scene: scene === OLD_DEFAULT_SCENE ? DEFAULT_SCENE : scene, asciiDefault: true }
}

/** Was wirklich hinter dem Desktop läuft – 'none', solange Einstellungen oder lebende Szenen noch laden */
export type Backdrop = 'living' | 'rain' | 'ascii' | 'none'
/** Szenen des Regen-Shaders (ambience/RainCanvas.tsx) */
const RAIN_SCENES = ['city', 'forest', 'tokyo']

/**
 * Der Zeichenregen fängt alles auf, was sich nicht zeigen lässt: unbekannte Szene, gelöschte lebende Szene,
 * eigenes Bild, dessen Datei fehlt (`broken`).
 */
export function backdropOf(scene: string | undefined, living: { loaded: boolean; ids: string[] }, broken: readonly string[]): Backdrop {
  if (!scene) return 'none'
  if (isLivingScene(scene)) return !living.loaded ? 'none' : living.ids.includes(scene.slice(LIVING_PREFIX.length)) ? 'living' : 'ascii'
  if (scene.startsWith('custom:')) return broken.includes(scene.slice(7)) ? 'ascii' : 'rain'
  return RAIN_SCENES.includes(scene) ? 'rain' : 'ascii'
}
