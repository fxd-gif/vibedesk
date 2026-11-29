// Läufer für Zeichenszenen: rAF nur, solange die Fläche sichtbar ist, VibeDesk vorn liegt und nichts dagegen spricht
// (Zen, Sparmodus, Tippen …). Höchstens `fps` Bilder je Sekunde – 30 reichen für Zeichen.
// Alle Läufer teilen einen Takt: Schriftzug und Zeichenregen zeichnen im selben Bild, sonst setzt der Compositor
// zwei versetzte 30er-Takte zu 60 Bildern zusammen (und rechnet jedes Mal die Unschärfe der Startkarte neu).
// Steht der Läufer, bleibt das letzte Bild als Standbild stehen.

/** Nummer des Takts, in den ein rAF-Zeitstempel fällt – gleich für alle Läufer mit derselben Bildrate.
 *  4 ms Spielraum, damit ein Bild knapp vor der Taktgrenze nicht auf das nächste wartet. */
export const frameSlot = (now: number, fps: number): number => Math.floor(((now + 4) * fps) / 1000)

export interface RunnerOptions {
  /** Bilder je Sekunde (Standard 30) */
  fps?: number
  /** darf die Szene gerade laufen? Wird bei jedem Bild gefragt; ändert sich die Antwort, wake() aufrufen */
  allowed?: () => boolean
  /** anhalten, solange VibeDesk nicht das aktive Fenster ist (Standard: ja) */
  needsFocus?: boolean
  /** Anteil der Fläche, der beim allerersten Start sichtbar sein muss (0 = egal) */
  first?: number
}

export interface Runner {
  /** neu prüfen und ggf. weiterlaufen */
  wake(): void
  /** wieder anwerfen, auch wenn die Szene fertig war – mit fromZero von vorn (t = 0) */
  restart(fromZero?: boolean): void
  /** läuft gerade ein Bild-Takt, der auch zeichnen darf? Nein ohne Fokus, verdeckt, bei reduzierter Bewegung …
   *  – dann zeichnet die Szene selbst ein Standbild, wenn sich etwas ändert. */
  readonly running: boolean
  dispose(): void
}

/** frame(t, dt) zeichnet ein Bild; gibt es false zurück, ist die Szene fertig */
export type Frame = (t: number, dt: number) => boolean | void

export function runner(el: Element, frame: Frame, opts: RunnerOptions = {}): Runner {
  const fps = opts.fps ?? 30
  const needsFocus = opts.needsFocus ?? true
  const first = opts.first ?? 0
  const io = typeof IntersectionObserver !== 'undefined'
  let raf = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let visible = !io
  let begun = !first
  let last = 0
  let lastSlot = -1
  let t = 0
  let done = false
  let gone = false

  const may = (): boolean =>
    !gone && !done && visible && !document.hidden && (!needsFocus || document.hasFocus()) && (opts.allowed?.() ?? true)

  // Bis kurz vor den nächsten Takt schlafen, statt bei jedem Bild des Bildschirms (60/s) aufzuwachen: Jeder
  // angemeldete rAF-Rückruf lässt den Renderer ein Bild vorbereiten, auch wenn wir es dann überspringen.
  // 12 ms Vorlauf – den genauen Zeitpunkt bestimmt danach wieder rAF, der Takt bleibt so für alle Läufer gleich.
  const next = (slot: number, now: number): void => {
    const wait = ((slot + 1) * 1000) / fps - 4 - now - 12
    if (wait < 2) {
      raf = requestAnimationFrame(tick)
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      if (!raf && may()) raf = requestAnimationFrame(tick)
    }, wait)
  }

  const tick = (now: number): void => {
    raf = 0
    if (!may()) return
    const slot = frameSlot(now, fps)
    if (last && slot === lastSlot) {
      next(slot, now)
      return
    }
    const d = last ? Math.min(0.1, (now - last) / 1000) : 0
    last = now
    lastSlot = slot
    t += d
    if (frame(t, d) === false) {
      done = true
      return
    }
    next(slot, now)
  }

  const wake = (): void => {
    if (!raf && timer === undefined && may()) {
      last = 0
      raf = requestAnimationFrame(tick)
    }
  }

  let obs: IntersectionObserver | null = null
  if (io) {
    obs = new IntersectionObserver(
      (es) => {
        const e = es[es.length - 1]
        if (!begun && e.intersectionRatio >= first) begun = true
        visible = begun && e.isIntersecting
        wake()
      },
      { threshold: first ? [0, first] : 0 }
    )
    obs.observe(el)
  }
  document.addEventListener('visibilitychange', wake)
  window.addEventListener('focus', wake)
  wake()

  return {
    wake,
    restart(fromZero = true) {
      if (fromZero) t = 0
      done = false
      wake()
    },
    get running() {
      // ein angemeldeter Rückruf, der beim nächsten Bild an may() scheitert, zeichnet nichts mehr
      return (raf !== 0 || timer !== undefined) && may()
    },
    dispose() {
      gone = true
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      clearTimeout(timer)
      timer = undefined
      obs?.disconnect()
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    }
  }
}

/** Reduzierte Bewegung gewünscht? Dann gibt es nur Standbilder. */
export const reducedMotion = (): boolean => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
