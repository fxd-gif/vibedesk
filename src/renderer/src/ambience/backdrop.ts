// Welcher Hintergrund läuft gerade wirklich? Zeichenregen ist Standard und Rückfall (shared/sceneDefault.ts).
import { backdropOf, type Backdrop } from '../../../shared/sceneDefault'
import { useSettings } from '../store/settingsStore'
import { useBrokenImages } from './brokenImages'
import { useLiving } from './LivingScene'

export function useBackdrop(): Backdrop {
  const scene = useSettings((x) => x.s?.scene)
  const loaded = useLiving((x) => x.loaded)
  const list = useLiving((x) => x.list)
  const broken = useBrokenImages((x) => x.urls)
  return backdropOf(scene, { loaded, ids: list.map((s) => s.id) }, broken)
}
