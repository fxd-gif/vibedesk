// WebGL-Weg des Zeichenrasters (grid.ts): Der Glyphen-Atlas, den Canvas 2D ohnehin malt, wird als Textur hochgeladen,
// jede Zelle und jeder frei gesetzte Tropfen wird ein Rechteck im Vertex-Puffer – ein Zeichenaufruf je Bild statt
// ~480 drawImage. Pixelgenau wie drawImage: ganzzahlige Zielpositionen, Textur NEAREST, Alpha vormultipliziert und
// mit (ONE, ONE_MINUS_SRC_ALPHA) gemischt – das rechnet Canvas 2D bei globalAlpha genauso.
// Ohne MSAA (`antialias: false`): beim Gehirn-Graph kostete es zwei Drittel der Bildrate, hier gibt es nichts zu glätten.

/** Floats je Ecke: Ziel x/y (Gerätepixel), Quelle u/v (Atlas-Pixel), Alpha */
export const VERT = 5
/** sechs Ecken je Rechteck (zwei Dreiecke, ohne Index-Puffer) */
export const QUAD = 6 * VERT

/** Platz eines Glyphen-Slots im Atlas (Pixel) – PER Slots je Zeile */
export function atlasCell(slot: number, per: number, cw: number, ch: number): [number, number] {
  return [(slot % per) * cw, Math.floor(slot / per) * ch]
}

/** Rechtecke eines Bildes; wächst nur, wird je Bild mit reset() geleert */
export class QuadBuf {
  data: Float32Array<ArrayBuffer>
  n = 0

  constructor(quads = 1024) {
    this.data = new Float32Array(quads * QUAD)
  }

  reset(): void {
    this.n = 0
  }

  /** Atlas-Ausschnitt (sx, sy, w, h) nach (dx, dy) kopieren, mit Deckkraft a */
  push(dx: number, dy: number, sx: number, sy: number, w: number, h: number, a: number): void {
    if ((this.n + 1) * QUAD > this.data.length) {
      const b = new Float32Array(this.data.length * 2)
      b.set(this.data)
      this.data = b
    }
    const d = this.data
    let o = this.n * QUAD
    const x1 = dx + w
    const y1 = dy + h
    const u1 = sx + w
    const v1 = sy + h
    // Dreieck 1: oben links, oben rechts, unten links – Dreieck 2: unten links, oben rechts, unten rechts
    d[o++] = dx; d[o++] = dy; d[o++] = sx; d[o++] = sy; d[o++] = a
    d[o++] = x1; d[o++] = dy; d[o++] = u1; d[o++] = sy; d[o++] = a
    d[o++] = dx; d[o++] = y1; d[o++] = sx; d[o++] = v1; d[o++] = a
    d[o++] = dx; d[o++] = y1; d[o++] = sx; d[o++] = v1; d[o++] = a
    d[o++] = x1; d[o++] = dy; d[o++] = u1; d[o++] = sy; d[o++] = a
    d[o++] = x1; d[o++] = y1; d[o++] = u1; d[o++] = v1; d[o++] = a
    this.n++
  }
}

// Positionen in Gerätepixeln, Atlas-Koordinaten in Texeln – geteilt wird im Shader.
// highp auch im Fragment-Shader: bei 1.000 Texeln Breite reicht mediump nicht für die Texelmitte.
const VS = `
attribute vec2 aPos; attribute vec2 aUv; attribute float aA;
uniform vec2 uSize; uniform vec2 uAtlas; varying vec2 vUv; varying float vA;
void main() {
  vUv = aUv / uAtlas; vA = aA;
  gl_Position = vec4(aPos / uSize * 2.0 - 1.0, 0.0, 1.0); gl_Position.y = -gl_Position.y;
}`
const FS = `
precision highp float; uniform sampler2D uTex; varying vec2 vUv; varying float vA;
void main() { gl_FragColor = texture2D(uTex, vUv) * vA; }`

export class GridGl {
  private prog: WebGLProgram | null = null
  private buf: WebGLBuffer | null = null
  private tex: WebGLTexture | null = null
  private loc = { pos: -1, uv: -1, a: -1, size: null as WebGLUniformLocation | null, atlas: null as WebGLUniformLocation | null }
  private atlasW = 1
  private atlasH = 1

  private constructor(readonly gl: WebGLRenderingContext) {}

  /** null: kein WebGL (abgeschaltet, alter Treiber, Canvas hat schon einen 2D-Kontext) */
  static create(canvas: HTMLCanvasElement): GridGl | null {
    let gl: WebGLRenderingContext | null = null
    try {
      gl = canvas.getContext('webgl', { antialias: false, premultipliedAlpha: true, alpha: true, depth: false, stencil: false, preserveDrawingBuffer: false })
    } catch {
      gl = null
    }
    if (!gl || gl.isContextLost()) return null
    const g = new GridGl(gl)
    return g.init() ? g : null
  }

  /** Programm, Puffer und Textur (neu) anlegen – auch nach einem wiederhergestellten Kontext */
  init(): boolean {
    const gl = this.gl
    const p = gl.createProgram()
    if (!p) return false
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]] as const) {
      const sh = gl.createShader(type)
      if (!sh) return false
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return false
      gl.attachShader(p, sh)
      // wird mit dem Programm freigegeben
      gl.deleteShader(sh)
    }
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return false
    const buf = gl.createBuffer()
    const tex = gl.createTexture()
    if (!buf || !tex) return false
    this.prog = p
    this.buf = buf
    this.tex = tex
    this.loc = {
      pos: gl.getAttribLocation(p, 'aPos'),
      uv: gl.getAttribLocation(p, 'aUv'),
      a: gl.getAttribLocation(p, 'aA'),
      size: gl.getUniformLocation(p, 'uSize'),
      atlas: gl.getUniformLocation(p, 'uAtlas')
    }
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return true
  }

  get lost(): boolean {
    return this.gl.isContextLost()
  }

  /** Atlas-Canvas als Textur hochladen (nur wenn sich dort etwas geändert hat) */
  upload(atlas: HTMLCanvasElement): void {
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, this.tex)
    // Canvas 2D speichert vormultipliziert – so bleibt es auch in der Textur
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas)
    this.atlasW = atlas.width
    this.atlasH = atlas.height
  }

  /** löschen und alle Rechtecke in einem Aufruf zeichnen */
  draw(q: QuadBuf, w: number, h: number): void {
    const gl = this.gl
    const L = this.loc
    gl.viewport(0, 0, w, h)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if (!q.n || !this.prog) return
    gl.useProgram(this.prog)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.tex)
    gl.uniform2f(L.size, w, h)
    gl.uniform2f(L.atlas, this.atlasW, this.atlasH)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
    gl.bufferData(gl.ARRAY_BUFFER, q.data.subarray(0, q.n * QUAD), gl.STREAM_DRAW)
    const S = VERT * 4
    gl.enableVertexAttribArray(L.pos)
    gl.vertexAttribPointer(L.pos, 2, gl.FLOAT, false, S, 0)
    gl.enableVertexAttribArray(L.uv)
    gl.vertexAttribPointer(L.uv, 2, gl.FLOAT, false, S, 8)
    gl.enableVertexAttribArray(L.a)
    gl.vertexAttribPointer(L.a, 1, gl.FLOAT, false, S, 16)
    gl.drawArrays(gl.TRIANGLES, 0, q.n * 6)
  }

  /** Puffer und Textur freigeben. Den Kontext nur abgeben, wenn das Canvas nicht mehr im Dokument hängt (`release`):
   *  sonst bekommt dasselbe Canvas ihn beim nächsten makeGrid wieder (Sparmodus-Wechsel, React StrictMode), und ein
   *  verlorener Kontext wäre dort nicht mehr zu gebrauchen. Abgeben zählt, weil Chromium nur ~16 Kontexte zulässt und
   *  sonst den ältesten verliert – das wäre der Zeichenregen. */
  dispose(release = false): void {
    const gl = this.gl
    if (gl.isContextLost()) return
    gl.deleteBuffer(this.buf)
    gl.deleteTexture(this.tex)
    gl.deleteProgram(this.prog)
    this.buf = this.tex = this.prog = null
    if (release) gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
