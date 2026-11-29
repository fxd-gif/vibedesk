// Zeichenraster auf einem Canvas – die Engine der Website (home.js, makeGrid) als typisiertes Modul.
// Ein Canvas pro Fläche, kein DOM-Element pro Zeichen. Jedes Zeichen wird einmal je Farbe in einen Glyphen-Atlas
// gemalt und danach kopiert. Block- und Rahmenzeichen werden gezeichnet statt gesetzt,
// damit sie lückenlos aneinanderstoßen.
// Kopiert wird per WebGL (gridGl.ts: Atlas als Textur, ein Zeichenaufruf je Bild) – ohne WebGL, nach einem dauerhaft
// verlorenen Kontext oder mit localStorage `vibedesk.asciiGl = 0` (zum Vergleichen) wie früher per drawImage.
import { atlasCell, GridGl, QUAD, QuadBuf, VERT } from './gridGl'

export const MONO = '"JetBrains Mono", ui-monospace, Consolas, monospace'

/** Zellmaß aus der Schriftgröße (wie auf der Website) */
export const CELL_W = 0.6
export const CELL_H = 1.36

/** Linien durch die Zellmitte: l/r/u/d einfach, L/R/U/D doppelt */
const BOX: Record<string, string> = {
  '─': 'lr',
  '│': 'ud',
  '┌': 'rd',
  '┐': 'ld',
  '└': 'ru',
  '┘': 'lu',
  '├': 'udr',
  '┤': 'udl',
  '┬': 'lrd',
  '┴': 'lru',
  '┼': 'udlr',
  '═': 'LR',
  '║': 'UD',
  '╔': 'RD',
  '╗': 'LD',
  '╚': 'RU',
  '╝': 'LU'
}

/** Glyphen je Atlas-Zeile */
const PER = 64

export interface GridOptions {
  /** höchstens so viele Gerätepixel je CSS-Pixel (Standard 2) */
  maxDpr?: number
  /** nach dem Nachladen der Schrift neu malen (Standbilder) */
  repaint?: () => void
}

export interface Grid {
  /** das Canvas, auf dem gerade gezeichnet wird (nach einem verlorenen WebGL-Kontext ein Ersatz daneben) */
  readonly canvas: HTMLCanvasElement
  /** womit gezeichnet wird */
  readonly mode: 'gl' | '2d'
  cols: number
  rows: number
  /** Zellbreite/-höhe in Gerätepixeln */
  cw: number
  ch: number
  /** Schriftgröße in CSS-Pixeln */
  fs: number
  dpr: number
  W: number
  H: number
  /** Rand, damit das Raster mittig sitzt */
  ox: number
  oy: number
  chr: string[]
  col: string[]
  alp: Float32Array
  resize(): Grid
  /** Schrift ist nachgeladen: Glyphen neu zeichnen, Raster bleibt */
  invalidate(): void
  clear(): void
  set(x: number, y: number, c: string, color: string, a?: number): void
  text(x: number, y: number, s: string, color: string, a?: number, max?: number): void
  /** ein Zeichen frei positioniert (Gerätepixel) über dem Raster */
  blit(c: string, color: string, a: number, px: number, py: number): void
  /** Raster auf das Canvas bringen (löscht vorher). Per WebGL landet das Bild samt folgender blit()-Aufrufe
   *  am Ende der laufenden Aufgabe (Mikrotask) mit einem Zeichenaufruf auf dem Canvas. */
  paint(): void
  /** Zelle → Gerätepixel */
  px(x: number): number
  py(y: number): number
  dispose(): void
}

const live = new Set<Grid>()
const repaints = new Map<Grid, () => void>()
let fontsHooked = false
/** ein Kontext kam nicht zurück: alle weiteren Raster gleich per Canvas 2D */
let glFailed = false
/** so lange darf ein verlorener Kontext auf seine Wiederherstellung warten */
const RESTORE_MS = 3000

/** WebGL gewünscht? localStorage `vibedesk.asciiGl = 0` erzwingt Canvas 2D (zum Vergleichen) */
function glWanted(): boolean {
  if (glFailed) return false
  try {
    return localStorage.getItem('vibedesk.asciiGl') !== '0'
  } catch {
    return true
  }
}

/** Ersatz-Canvas direkt hinter dem alten (das einen WebGL-Kontext behält und keinen 2D-Kontext mehr bekommt).
 *  Das alte bleibt im DOM, weil React es besitzt – unsichtbar, ohne Platz im Fluss, aber mit Fläche
 *  (der Läufer beobachtet es per IntersectionObserver). */
function swapCanvas(orig: HTMLCanvasElement): { canvas: HTMLCanvasElement; undo(): void } {
  const c = orig.cloneNode(false) as HTMLCanvasElement
  const st = orig.getAttribute('style')
  const id = orig.getAttribute('data-testid')
  orig.after(c)
  if (getComputedStyle(orig).position === 'static') orig.style.position = 'absolute'
  orig.style.visibility = 'hidden'
  orig.style.pointerEvents = 'none'
  orig.removeAttribute('data-testid')
  return {
    canvas: c,
    undo() {
      c.remove()
      if (st === null) orig.removeAttribute('style')
      else orig.setAttribute('style', st)
      if (id !== null) orig.setAttribute('data-testid', id)
    }
  }
}

function hookFonts(): void {
  if (fontsHooked || typeof document === 'undefined' || !document.fonts) return
  fontsHooked = true
  const again = (): void => {
    for (const g of live) {
      g.invalidate()
      repaints.get(g)?.()
    }
  }
  document.fonts.load(`400 16px ${MONO}`).then(again, () => {})
  document.fonts.ready.then(again, () => {})
}

export function makeGrid(canvas: HTMLCanvasElement, sizeFor: (w: number, h: number) => number, opts: GridOptions = {}): Grid {
  const atlas = document.createElement('canvas')
  const ac = atlas.getContext('2d')!
  /** Farbe → Zeichen → Slot (ohne Schlüssel-Strings je Zelle und Bild) */
  const slots = new Map<string, Map<string, number>>()
  let used = 0
  const maxDpr = opts.maxDpr ?? 2

  // Zeichenweg: WebGL, sonst Canvas 2D. Hat das Canvas schon den jeweils anderen Kontext (Rückfall nach Kontextverlust,
  // dann neu eingehängt), zeichnet ein Ersatz-Canvas daneben.
  let surface = canvas
  let swapped: ReturnType<typeof swapCanvas> | null = null
  let gl: GridGl | null = glWanted() ? GridGl.create(canvas) : null
  let ctx: CanvasRenderingContext2D | null = gl ? null : canvas.getContext('2d')
  if (!gl && !ctx) {
    swapped = swapCanvas(canvas)
    surface = swapped.canvas
    ctx = surface.getContext('2d')!
  }
  const quads = new QuadBuf()
  let atlasDirty = true
  let pending = false
  let gone = false
  let lostTimer: ReturnType<typeof setTimeout> | undefined
  surface.dataset.grid = gl ? 'gl' : '2d'

  const g: Grid = {
    get canvas() {
      return surface
    },
    get mode() {
      return gl ? 'gl' : '2d'
    },
    cols: 0,
    rows: 0,
    cw: 6,
    ch: 12,
    fs: 12,
    dpr: 1,
    W: 0,
    H: 0,
    ox: 0,
    oy: 0,
    chr: [],
    col: [],
    alp: new Float32Array(0),
    resize,
    invalidate,
    clear,
    set,
    text,
    blit,
    paint,
    px: (x) => g.ox + x * g.cw,
    py: (y) => g.oy + y * g.ch,
    dispose
  }

  function draw(c: string, x: number, y: number, color: string): void {
    const w = g.cw
    const h = g.ch
    ac.fillStyle = color
    if (c === '█') {
      ac.fillRect(x, y, w, h)
      return
    }
    const b = BOX[c]
    if (b) {
      const lw = Math.max(1, Math.round(w * 0.12))
      const cx = x + Math.round((w - lw) / 2)
      const cy = y + Math.round((h - lw) / 2)
      if (b === b.toLowerCase()) {
        if (b.includes('l')) ac.fillRect(x, cy, cx - x + lw, lw)
        if (b.includes('r')) ac.fillRect(cx, cy, x + w - cx, lw)
        if (b.includes('u')) ac.fillRect(cx, y, lw, cy - y + lw)
        if (b.includes('d')) ac.fillRect(cx, cy, lw, y + h - cy)
        return
      }
      // Doppellinien (Schriftzug)
      const d = Math.max(lw + 1, Math.round(w * 0.2))
      const x1 = cx - d
      const x2 = cx + d
      const y1 = cy - d
      const y2 = cy + d
      const L = b.includes('L')
      const R = b.includes('R')
      const U = b.includes('U')
      const D = b.includes('D')
      if (L && R) {
        ac.fillRect(x, y1, w, lw)
        ac.fillRect(x, y2, w, lw)
      } else if (U && D) {
        ac.fillRect(x1, y, lw, h)
        ac.fillRect(x2, y, lw, h)
      } else if (R && D) {
        ac.fillRect(x1, y1, x + w - x1, lw)
        ac.fillRect(x1, y1, lw, y + h - y1)
        ac.fillRect(x2, y2, x + w - x2, lw)
        ac.fillRect(x2, y2, lw, y + h - y2)
      } else if (L && D) {
        ac.fillRect(x, y1, x2 - x + lw, lw)
        ac.fillRect(x2, y1, lw, y + h - y1)
        ac.fillRect(x, y2, x1 - x + lw, lw)
        ac.fillRect(x1, y2, lw, y + h - y2)
      } else if (R && U) {
        ac.fillRect(x1, y, lw, y2 - y + lw)
        ac.fillRect(x1, y2, x + w - x1, lw)
        ac.fillRect(x2, y, lw, y1 - y + lw)
        ac.fillRect(x2, y1, x + w - x2, lw)
      } else if (L && U) {
        ac.fillRect(x2, y, lw, y2 - y + lw)
        ac.fillRect(x, y2, x2 - x + lw, lw)
        ac.fillRect(x1, y, lw, y1 - y + lw)
        ac.fillRect(x, y1, x1 - x + lw, lw)
      }
      return
    }
    ac.save()
    ac.beginPath()
    ac.rect(x, y, w, h)
    ac.clip()
    ac.font = `400 ${(g.fs * g.dpr).toFixed(2)}px ${MONO}`
    ac.textAlign = 'center'
    ac.textBaseline = 'middle'
    ac.fillText(c, x + w / 2, y + h * 0.54)
    ac.restore()
  }

  function slot(c: string, color: string): number {
    let byChar = slots.get(color)
    if (!byChar) slots.set(color, (byChar = new Map()))
    const hit = byChar.get(c)
    if (hit !== undefined) return hit
    const s = used++
    const [sx, sy] = atlasCell(s, PER, g.cw, g.ch)
    if (sy + g.ch > atlas.height) {
      const keep = document.createElement('canvas')
      keep.width = atlas.width
      keep.height = atlas.height
      keep.getContext('2d')!.drawImage(atlas, 0, 0)
      atlas.height *= 2
      ac.drawImage(keep, 0, 0)
    }
    draw(c, sx, sy, color)
    byChar.set(c, s)
    atlasDirty = true
    return s
  }

  function resize(): Grid {
    // Layout-Maß statt getBoundingClientRect: das enthält Transformationen – mitten im Einblenden der Startkarte
    // (scale .98) bekam der Schriftzug sonst ein zu kleines Canvas, gestreckt und unscharf, je nach Zeitpunkt
    const b = surface.getBoundingClientRect()
    const r = { width: surface.clientWidth || b.width, height: surface.clientHeight || b.height }
    const dpr = Math.min(maxDpr, window.devicePixelRatio || 1)
    g.fs = sizeFor(r.width, r.height)
    g.dpr = dpr
    g.cw = Math.max(3, Math.round(g.fs * CELL_W * dpr))
    g.ch = Math.max(6, Math.round(g.fs * CELL_H * dpr))
    g.W = surface.width = Math.max(1, Math.round(r.width * dpr))
    g.H = surface.height = Math.max(1, Math.round(r.height * dpr))
    g.cols = Math.max(1, Math.floor(g.W / g.cw))
    g.rows = Math.max(1, Math.floor(g.H / g.ch))
    g.ox = Math.floor((g.W - g.cols * g.cw) / 2)
    g.oy = Math.floor((g.H - g.rows * g.ch) / 2)
    atlas.width = PER * g.cw
    atlas.height = g.ch * 4
    slots.clear()
    used = 0
    atlasDirty = true
    quads.reset()
    const n = g.cols * g.rows
    g.chr = new Array<string>(n).fill('')
    g.col = new Array<string>(n).fill('')
    g.alp = new Float32Array(n)
    return g
  }

  function invalidate(): void {
    slots.clear()
    used = 0
    ac.clearRect(0, 0, atlas.width, atlas.height)
    atlasDirty = true
  }

  function clear(): void {
    g.chr.fill('')
    g.alp.fill(0)
  }

  function set(x: number, y: number, c: string, color: string, a = 1): void {
    if (x < 0 || y < 0 || x >= g.cols || y >= g.rows) return
    const i = y * g.cols + x
    g.chr[i] = c
    g.col[i] = color
    g.alp[i] = a
  }

  function text(x: number, y: number, s: string, color: string, a = 1, max = 1e9): void {
    const n = Math.min(s.length, max)
    for (let k = 0; k < n; k++) set(x + k, y, s[k], color, a)
  }

  function blit(c: string, color: string, a: number, px: number, py: number): void {
    if (a <= 0.01 || c === ' ') return
    const s = slot(c, color)
    const sx = (s % PER) * g.cw
    const sy = Math.floor(s / PER) * g.ch
    if (gl) {
      quads.push(Math.round(px), Math.round(py), sx, sy, g.cw, g.ch, a > 1 ? 1 : a)
      schedule()
      return
    }
    if (!ctx) return
    ctx.globalAlpha = a > 1 ? 1 : a
    ctx.drawImage(atlas, sx, sy, g.cw, g.ch, Math.round(px), Math.round(py), g.cw, g.ch)
  }

  function paint(): void {
    const { cols, rows, cw, ch, ox, oy, chr, col, alp } = g
    if (gl) quads.reset()
    else if (ctx) {
      ctx.globalAlpha = 1
      ctx.clearRect(0, 0, g.W, g.H)
    } else return
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x
        const a = alp[i]
        if (a <= 0.01) continue
        const c = chr[i]
        if (!c || c === ' ') continue
        const s = slot(c, col[i])
        const sx = (s % PER) * cw
        const sy = Math.floor(s / PER) * ch
        if (gl) quads.push(ox + x * cw, oy + y * ch, sx, sy, cw, ch, a > 1 ? 1 : a)
        else {
          ctx!.globalAlpha = a > 1 ? 1 : a
          ctx!.drawImage(atlas, sx, sy, cw, ch, ox + x * cw, oy + y * ch, cw, ch)
        }
      }
    }
    if (gl) schedule()
    else ctx!.globalAlpha = 1
  }

  // ---------- WebGL: ein Bild je Aufgabe ----------
  // paint() und die folgenden blit() sammeln Rechtecke; gezeichnet wird einmal am Ende der Aufgabe. Die Liste leert erst
  // das nächste paint() – ein späteres blit() ohne paint() zeichnet also wie bei Canvas 2D über das letzte Bild.
  function schedule(): void {
    if (pending) return
    pending = true
    queueMicrotask(flush)
  }

  function flush(): void {
    pending = false
    if (gone || !gl || gl.lost) return
    if (atlasDirty) {
      gl.upload(atlas)
      atlasDirty = false
    }
    gl.draw(quads, g.W, g.H)
  }

  // Kontext verloren (Treiber-Neustart, GPU-Prozess abgestürzt, zu viele Kontexte): auf die Wiederherstellung warten,
  // kommt sie nicht, ab dann Canvas 2D auf einem Ersatz-Canvas – mit dem letzten Bild, damit Standbilder nicht leer bleiben.
  const onLost = (e: Event): void => {
    e.preventDefault()
    clearTimeout(lostTimer)
    lostTimer = setTimeout(fallback, RESTORE_MS)
  }
  const onRestored = (): void => {
    clearTimeout(lostTimer)
    if (gone || !gl) return
    if (!gl.init()) return fallback()
    atlasDirty = true
    flush()
  }
  function fallback(): void {
    if (gone || !gl) return
    glFailed = true
    gl = null
    canvas.removeEventListener('webglcontextlost', onLost)
    canvas.removeEventListener('webglcontextrestored', onRestored)
    swapped = swapCanvas(canvas)
    surface = swapped.canvas
    surface.dataset.grid = '2d'
    surface.width = g.W
    surface.height = g.H
    ctx = surface.getContext('2d')!
    // letztes Bild nachzeichnen
    const d = quads.data
    for (let k = 0; k < quads.n; k++) {
      const o = k * QUAD
      ctx.globalAlpha = d[o + 4]
      const w = d[o + VERT] - d[o]
      const h = d[o + 2 * VERT + 1] - d[o + 1]
      ctx.drawImage(atlas, d[o + 2], d[o + 3], w, h, d[o], d[o + 1], w, h)
    }
    ctx.globalAlpha = 1
  }
  if (gl) {
    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', onRestored)
  }

  function dispose(): void {
    gone = true
    live.delete(g)
    repaints.delete(g)
    clearTimeout(lostTimer)
    canvas.removeEventListener('webglcontextlost', onLost)
    canvas.removeEventListener('webglcontextrestored', onRestored)
    // ausgehängtes Canvas (RainAway, Schriftzug weg): Kontext gleich abgeben statt auf die Speicherbereinigung zu warten
    gl?.dispose(!canvas.isConnected)
    swapped?.undo()
  }

  live.add(g)
  if (opts.repaint) repaints.set(g, opts.repaint)
  hookFonts()
  return g
}

/** schneller, deterministischer Zufall je Zelle (gleich wie auf der Website) */
export function hash(i: number): number {
  let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b)
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35)
  x ^= x >>> 16
  return (x >>> 0) / 4294967296
}

export const clamp = (v: number, a = 0, b = 1): number => (v < a ? a : v > b ? b : v)
