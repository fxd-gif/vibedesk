// Lebende Szene hinter dem Desktop: Claudes Szenen-Skript im Sandbox-iframe (kein Zugriff auf VibeDesk).
// Die Maus kommt per postMessage dazu, auch wenn sie über einem Fenster ist – Schnee weicht dem Zeiger aus.
import { useEffect, useRef, type RefObject } from 'react'
import { create } from 'zustand'
import { t } from '../../../shared/i18n'
import type { LivingScene } from '../../../shared/living'
import { api } from '../api'
import { inform } from '../store/notifyStore'
import { useSettings } from '../store/settingsStore'
import { frameInterval, saverActive } from './framePolicy'
import { useOnBattery } from './RainCanvas'

export const useLiving = create<{ list: LivingScene[]; loaded: boolean }>(() => ({ list: [], loaded: false }))

let wired = false
export function wireLiving(): void {
  if (wired) return
  wired = true
  void api.living.list().then((list) => useLiving.setState({ list, loaded: true }))
  api.on.livingChanged((list) => useLiving.setState({ list, loaded: true }))
}

/**
 * Ein Szenen-Rahmen braucht nie die Tastatur (die Maus kommt per postMessage). Ruft das Skript darin trotzdem focus()
 * auf – das kommt auch an `inert` vorbei –, bekommt das Element den Fokus sofort zurück, das ihn vorher hatte.
 * So landet nichts, was du im Terminal tippst, in einer Szene, auch nicht in einer aus einem fremden Share-Code.
 */
export function useNoFocus(ref: RefObject<HTMLIFrameElement | null>, dep: unknown): void {
  useEffect(() => {
    const frame = ref.current
    if (!frame) return
    let last: HTMLElement | null = null
    const check = (): void => {
      const a = document.activeElement
      if (a !== frame) {
        if (a instanceof HTMLElement && a !== document.body) last = a
        return
      }
      if (last?.isConnected) last.focus({ preventScroll: true })
      else frame.blur()
    }
    check()
    const onFocusIn = (e: FocusEvent): void => {
      if (e.target === frame) return check()
      if (e.target instanceof HTMLElement) last = e.target
    }
    // Holt sich der Rahmen (eigener Prozess) den Fokus, kommt hier kein focusin an: Dieses Fenster verliert ihn nur,
    // und activeElement steht dann schon auf dem Rahmen – wie beim Fokuswächter der Werkzeug-Fenster
    const later = (): void => void setTimeout(check, 0)
    window.addEventListener('blur', later)
    window.addEventListener('focus', later)
    frame.addEventListener('focus', check)
    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      window.removeEventListener('blur', later)
      window.removeEventListener('focus', later)
      frame.removeEventListener('focus', check)
      document.removeEventListener('focusin', onFocusIn, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dep])
}

export function LivingSceneView({ scene, paused }: { scene: LivingScene; paused?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLIFrameElement>(null)
  const mode = useSettings((x) => x.s?.energySaver)
  const saver = saverActive(mode, useOnBattery())
  const src = `vibedesk-scene://living/${encodeURIComponent(scene.id)}/index.html?rev=${scene.rev}`
  useNoFocus(ref, src)

  // Nachrichten an die Szene
  const post = (msg: Record<string, unknown>): void => ref.current?.contentWindow?.postMessage(msg, '*')

  useEffect(() => {
    const onMsg = (e: MessageEvent): void => {
      if (e.source !== ref.current?.contentWindow) return
      const m = e.data as { vdLiving?: boolean; type?: string; ok?: boolean; error?: string; req?: string; data?: string }
      if (!m || !m.vdLiving) return
      if (m.type === 'status') {
        api.living.status({ id: scene.id, rev: scene.rev, ok: !!m.ok, error: m.error })
        if (!m.ok) inform(t('Die Szene „{name}“ hat einen Fehler', { name: scene.name }), m.error, undefined, `living:${scene.id}`)
      } else if (m.type === 'snapshot' && typeof m.req === 'string') api.living.snapshotResult(m.req, m.data ?? null, m.error)
    }
    window.addEventListener('message', onMsg)
    const offSnap = api.on.livingSnapshot((req) => post({ type: 'snapshot', req }))
    // Zeiger überall weitergeben – Fenster liegen davor, die Szene reagiert trotzdem
    let down = false
    const pointer = (e: PointerEvent): void => {
      if (e.type === 'pointerdown') down = true
      if (e.type === 'pointerup') down = false
      post({ type: 'pointer', x: e.clientX, y: e.clientY, down })
    }
    const leave = (): void => post({ type: 'pointer', x: -1e4, y: -1e4, down: false, leave: true })
    // Klick auf den freien Desktop (nicht in ein Fenster) – für Effekte wie Blitz auf Klick
    const click = (e: MouseEvent): void => {
      const el = e.target as HTMLElement | null
      if (el && (el.classList.contains('app') || el.classList.contains('living-scene'))) post({ type: 'click', x: e.clientX, y: e.clientY })
    }
    window.addEventListener('pointermove', pointer, { passive: true, capture: true })
    window.addEventListener('pointerdown', pointer, { passive: true, capture: true })
    window.addEventListener('pointerup', pointer, { passive: true, capture: true })
    document.documentElement.addEventListener('mouseleave', leave)
    window.addEventListener('click', click, { capture: true })
    return () => {
      window.removeEventListener('message', onMsg)
      offSnap()
      window.removeEventListener('pointermove', pointer, { capture: true })
      window.removeEventListener('pointerdown', pointer, { capture: true })
      window.removeEventListener('pointerup', pointer, { capture: true })
      document.documentElement.removeEventListener('mouseleave', leave)
      window.removeEventListener('click', click, { capture: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene.id, scene.rev])

  // Bildrate wie beim Regen: im Sparmodus und ohne Fokus weniger, pausiert gar nicht
  useEffect(() => {
    const apply = (): void => {
      const iv = frameInterval({ paused: !!paused, idle: document.hidden || !document.hasFocus(), saver })
      post(iv === null ? { type: 'pause', paused: true } : { type: 'pause', paused: false })
      if (iv !== null) post({ type: 'fps', fps: Math.round(1000 / iv) })
    }
    apply()
    window.addEventListener('focus', apply)
    window.addEventListener('blur', apply)
    document.addEventListener('visibilitychange', apply)
    const frame = ref.current
    frame?.addEventListener('load', apply)
    return () => {
      window.removeEventListener('focus', apply)
      window.removeEventListener('blur', apply)
      document.removeEventListener('visibilitychange', apply)
      frame?.removeEventListener('load', apply)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused, saver, src])

  // inert: Die Szene braucht nie Eingaben – gegen focus() aus dem Skript hilft erst useNoFocus
  return <iframe ref={ref} className="living-scene" src={src} sandbox="allow-scripts" title={scene.name} tabIndex={-1} aria-hidden="true" inert data-testid="living-scene" />
}
