// Terminal-Host (Planke 3, native/ptyd → vibedesk-ptyd.exe): Ein eigener Prozess hält die ConPTYs der Sessions,
// damit sie ein Update (VibeDesk startet neu) und einen Absturz von Electron überleben. Hier der Client dazu – er
// erfüllt PtyLike wie node-pty. Startet der Host nicht oder bricht die Verbindung weg, starten neue Sessions wie
// bisher mit node-pty: Eine Session darf daran nie scheitern.
import { spawn as spawnProcess } from 'child_process'
import { randomBytes } from 'crypto'
import fs from 'fs'
import net from 'net'
import path from 'path'
import { installBridge } from './nativeBridge'
import type { PtyLike, PtyMeta, SpawnFn } from './sessionManager'
import type { SessionInfo, ShellInfo } from '../shared/types'

export const PTYD_FILE = 'vibedesk-ptyd.exe'
const PROTOCOL = 1

// Rahmen: [Länge u32 LE][Typ u8][Nutzdaten] – Typen wie in native/ptyd/src/proto.rs
const HELLO = 0x01
const SPAWN = 0x02
const WRITE = 0x03
const RESIZE = 0x04
const KILL = 0x05
const LIST = 0x06
const ATTACH = 0x07
const DETACH = 0x08
const SHUTDOWN = 0x09
const HELLO_OK = 0x81
const SPAWNED = 0x82
const DATA = 0x83
const EXIT = 0x84
const LISTED = 0x86
const REPLAY = 0x87
const BYE = 0x89
const ERROR = 0x8f
const MAX_FRAME = 32 << 20

/** Exit-Code einer Session, deren Host nicht mehr erreichbar ist */
export const HOST_LOST = -1
/** so lange hält eine übernommene Session ihre Ausgabe zurück, bis das Fenster sie abholt (sessions:replay) */
const HOLD_MS = 30_000
const HOLD_MAX = 4 << 20

export type PtyMode = 'native' | 'node'

/** Schalter: VIBEDESK_PTY (für Tests) vor der Einstellung ptyHost; ohne beides node-pty */
export function ptyMode(env: string | undefined, setting: unknown): PtyMode {
  if (env === 'native' || env === 'node') return env
  return setting === 'native' ? 'native' : 'node'
}

export type QuitReason = 'quit' | 'update'

/**
 * Die eine Stelle für die Politik: Laufen die Sessions im Host weiter, wenn VibeDesk endet?
 * Heute nur beim Neustart für ein Update. Stürzt Electron ab, gibt es kein before-quit – dann läuft der Host ohnehin
 * weiter, und der nächste Start hängt sich wieder an. Beendet der User VibeDesk normal, enden die Sessions wie bisher.
 * Später vielleicht eine Option „Sessions weiterlaufen lassen, wenn VibeDesk geschlossen wird“ – dann hier.
 */
export function sessionsSurviveQuit(reason: QuitReason): boolean {
  return reason === 'update'
}

/** Befehlszeile wie node-pty (windowsPtyAgent.argsToCommandLine, aus winpty) – cmd.exe sieht dieselben Anführungszeichen */
export function argsToCommandLine(file: string, args: string[]): string {
  return [file, ...args]
    .map((arg) => {
      const lopsided = arg[0] !== '"' !== (arg[arg.length - 1] !== '"')
      const unquoted = arg[0] !== '"' && arg[arg.length - 1] !== '"'
      const quote = arg === '' || ((arg.includes(' ') || arg.includes('\t')) && arg.length > 1 && (lopsided || unquoted))
      let out = quote ? '"' : ''
      let bs = 0
      for (const ch of arg) {
        if (ch === '\\') bs++
        else if (ch === '"') {
          out += '\\'.repeat(bs * 2 + 1) + '"'
          bs = 0
        } else {
          out += '\\'.repeat(bs) + ch
          bs = 0
        }
      }
      return out + (quote ? '\\'.repeat(bs * 2) + '"' : '\\'.repeat(bs))
    })
    .join(' ')
}

/** Fände node-pty die Datei? (absolut, relativ zum Arbeitsordner oder im PATH – ohne PATHEXT, wie node-pty) */
export function resolvable(file: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (path.isAbsolute(file)) return fs.existsSync(file)
  if (fs.existsSync(path.resolve(file))) return true
  return (env.Path ?? env.PATH ?? '')
    .split(';')
    .filter(Boolean)
    .some((d) => fs.existsSync(path.join(d, file)))
}

function frame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const f = Buffer.allocUnsafe(5 + payload.length)
  f.writeUInt32LE(payload.length + 1, 0)
  f[4] = type
  payload.copy(f, 5)
  return f
}

const jsonFrame = (type: number, v: unknown): Buffer => frame(type, Buffer.from(JSON.stringify(v)))

function idFrame(type: number, id: number, extra = 0): Buffer {
  const f = Buffer.alloc(9 + extra)
  f.writeUInt32LE(5 + extra, 0)
  f[4] = type
  f.writeUInt32LE(id, 5)
  return f
}

/** Zerlegt den Bytestrom in Rahmen. Die Nutzdaten sind Ausschnitte des Puffers – nur sofort auswerten, nicht aufheben. */
export class FrameReader {
  private buf = Buffer.allocUnsafe(64 * 1024)
  private start = 0
  private end = 0

  constructor(private readonly on: (type: number, payload: Buffer) => void) {}

  push(chunk: Buffer): void {
    if (this.end + chunk.length > this.buf.length) {
      const pending = this.end - this.start
      const next = pending + chunk.length > this.buf.length ? Buffer.allocUnsafe(Math.max(this.buf.length * 2, pending + chunk.length)) : this.buf
      this.buf.copy(next, 0, this.start, this.end)
      this.buf = next
      this.start = 0
      this.end = pending
    }
    chunk.copy(this.buf, this.end)
    this.end += chunk.length
    while (this.end - this.start >= 4) {
      const len = this.buf.readUInt32LE(this.start)
      if (len < 1 || len > MAX_FRAME) throw new Error(`Terminal-Host: Rahmenlänge ${len}`)
      if (this.end - this.start < 4 + len) break
      const type = this.buf[this.start + 4]
      const payload = this.buf.subarray(this.start + 5, this.start + 4 + len)
      this.start += 4 + len
      this.on(type, payload)
    }
    if (this.start === this.end) this.start = this.end = 0
  }
}

export interface PortInfo {
  port: number
  token: string
  pid: number
  /** Kennung aus --launch: welcher Start diese Datei geschrieben hat */
  launch?: string
}

/** Port-Datei des Hosts lesen (Port, Token, PID) – null, wenn sie fehlt oder unsinnig ist */
export function readPortFile(file: string): PortInfo | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Number.isInteger(v?.port) || v.port <= 0 || v.port > 65535 || !Number.isInteger(v.pid) || v.pid <= 0) return null
    if (typeof v.token !== 'string' || !/^[0-9a-f]{16,128}$/.test(v.token)) return null
    return { port: v.port, token: v.token, pid: v.pid, ...(typeof v.launch === 'string' && v.launch ? { launch: v.launch } : {}) }
  } catch {
    return null
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Eine Session, wie der Host sie meldet (LIST) */
export interface HostSession {
  id: number
  pid: number
  meta: string
  cols: number
  rows: number
  alive: boolean
  exitCode: number | null
  startedAt: number
  bytes: number
  attached: boolean
}

interface ConnEvents {
  output(id: number, offset: number, bytes: Buffer, replay: boolean): void
  exit(id: number, code: number): void
  close(): void
}

/** Eine Verbindung zum Host: Rahmen schreiben, Antworten zuordnen, Ausgabe und Exit weiterreichen */
export class HostConnection {
  private reqs = new Map<number, (type: number, v: Record<string, unknown>) => void>()
  private nextReq = 1
  private byes: (() => void)[] = []
  private ended = false
  events: ConnEvents | null = null

  private constructor(
    private readonly sock: net.Socket,
    readonly info: PortInfo,
    readonly hostVersion: string
  ) {}

  /** Verbinden und anmelden (HELLO mit Token) – scheitert nach timeoutMs, bei falschem Token oder anderem Protokoll */
  static connect(info: PortInfo, client: string, timeoutMs = 2000): Promise<HostConnection> {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: info.port })
      sock.setNoDelay(true)
      let conn: HostConnection | null = null
      const fail = (e: Error): void => {
        clearTimeout(timer)
        sock.destroy()
        reject(e)
      }
      const timer = setTimeout(() => fail(new Error('Terminal-Host antwortet nicht')), timeoutMs)
      const reader = new FrameReader((type, p) => {
        if (conn) return conn.onFrame(type, p)
        if (type !== HELLO_OK) return fail(new Error(`Terminal-Host: unerwarteter Rahmen 0x${type.toString(16)}`))
        const v = JSON.parse(p.toString('utf8')) as { protocol?: number; version?: string }
        if (v.protocol !== PROTOCOL) return fail(new Error(`Terminal-Host spricht Protokoll ${v.protocol}, erwartet ${PROTOCOL}`))
        clearTimeout(timer)
        conn = new HostConnection(sock, info, String(v.version ?? '?'))
        resolve(conn)
      })
      sock.on('data', (chunk: Buffer) => {
        try {
          reader.push(chunk)
        } catch (e) {
          if (conn) sock.destroy()
          else fail(e as Error)
        }
      })
      sock.on('error', (e) => {
        if (!conn) fail(e)
      })
      sock.on('close', () => {
        if (!conn) return fail(new Error('Terminal-Host hat die Verbindung geschlossen'))
        conn.onClose()
      })
      sock.on('connect', () => sock.write(jsonFrame(HELLO, { token: info.token, protocol: PROTOCOL, client })))
    })
  }

  get closed(): boolean {
    return this.ended
  }

  private onFrame(type: number, p: Buffer): void {
    if (type === DATA || type === REPLAY) {
      if (p.length >= 12) this.events?.output(p.readUInt32LE(0), Number(p.readBigUInt64LE(4)), p.subarray(12), type === REPLAY)
    } else if (type === EXIT) {
      if (p.length >= 8) this.events?.exit(p.readUInt32LE(0), p.readUInt32LE(4))
    } else if (type === SPAWNED || type === LISTED || type === ERROR) {
      const v = JSON.parse(p.toString('utf8')) as Record<string, unknown>
      const cb = this.reqs.get(Number(v.req))
      this.reqs.delete(Number(v.req))
      cb?.(type, v)
    } else if (type === BYE) {
      this.byes.splice(0).forEach((f) => f())
    }
  }

  private onClose(): void {
    if (this.ended) return
    this.ended = true
    // offene Anfragen bekommen einen Fehler
    for (const cb of this.reqs.values()) cb(ERROR, { message: 'Verbindung zum Terminal-Host getrennt' })
    this.reqs.clear()
    this.byes.splice(0).forEach((f) => f())
    this.events?.close()
  }

  /** false: Die Verbindung ist schon weg (auch wenn 'close' noch nicht kam) – dann lieber aufheben und nachreichen */
  private send(f: Buffer): boolean {
    if (this.ended || this.sock.destroyed || !this.sock.writable) return false
    this.sock.write(f)
    return true
  }

  private request(type: number, body: Record<string, unknown>, cb: (type: number, v: Record<string, unknown>) => void): void {
    if (this.ended) return cb(ERROR, { message: 'Verbindung zum Terminal-Host getrennt' })
    const req = this.nextReq++
    this.reqs.set(req, cb)
    this.send(jsonFrame(type, { ...body, req }))
  }

  /** Antwort kommt synchron aus der Rahmen-Schleife – vor der ersten Ausgabe der neuen Session */
  spawn(o: { cmdline: string; cwd: string; env: Record<string, string>; cols: number; rows: number; meta: string }, cb: (err: Error | null, id: number) => void): void {
    this.request(SPAWN, o, (type, v) => (type === SPAWNED ? cb(null, Number(v.id)) : cb(new Error(String(v.message ?? 'Start fehlgeschlagen')), 0)))
  }

  list(): Promise<HostSession[]> {
    return new Promise((resolve, reject) =>
      this.request(LIST, {}, (type, v) => (type === LISTED && Array.isArray(v.sessions) ? resolve(v.sessions as HostSession[]) : reject(new Error(String(v.message ?? 'LIST fehlgeschlagen')))))
    )
  }

  write(id: number, data: string): boolean {
    const n = Buffer.byteLength(data)
    const f = Buffer.allocUnsafe(9 + n)
    f.writeUInt32LE(5 + n, 0)
    f[4] = WRITE
    f.writeUInt32LE(id, 5)
    f.write(data, 9, 'utf8')
    return this.send(f)
  }

  resize(id: number, cols: number, rows: number): void {
    const f = idFrame(RESIZE, id, 4)
    f.writeUInt16LE(Math.min(cols, 32767), 9)
    f.writeUInt16LE(Math.min(rows, 32767), 11)
    this.send(f)
  }

  kill(id: number): void {
    this.send(idFrame(KILL, id))
  }

  /** Antwort: REPLAY ab `from`, danach laufende Ausgabe */
  attach(id: number, from: number): void {
    const f = idFrame(ATTACH, id, 8)
    f.writeBigUInt64LE(BigInt(from), 9)
    this.send(f)
  }

  detach(id: number): void {
    this.send(idFrame(DETACH, id))
  }

  /** Host beendet alle Sessions und sich selbst; resolve bei BYE oder Ende der Verbindung */
  shutdown(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ended) return resolve()
      this.byes.push(resolve)
      this.send(frame(SHUTDOWN))
    })
  }

  /** Nur trennen – die Sessions laufen im Host weiter */
  close(): void {
    this.sock.destroy()
    this.onClose()
  }
}

/** Ein Terminal im Host – für SessionManager/ShellManager dasselbe wie ein node-pty */
export class HostPty implements PtyLike {
  private dataCbs: ((d: string) => void)[] = []
  private exitCbs: ((e: { exitCode: number }) => void)[] = []
  private decoder = new TextDecoder('utf-8')
  /** Stelle hinter dem letzten Byte, das hier angekommen ist – fürs Wiederanhängen ohne Lücke und ohne Doppeltes */
  received = 0
  /** Nummer im Host; null, solange der Start noch läuft oder node-pty übernommen hat */
  id: number | null = null
  private fallback: PtyLike | null = null
  /** Eingaben, bis der Host die Session gestartet hat bzw. die Verbindung wieder steht */
  private pending: string[] = []
  private killed = false
  private ended = false
  /** übernommene Session: Ausgabe sammeln, bis das Fenster sie abholt (takeReplay) */
  private held: string[] | null = null
  private heldLen = 0
  private holdTimer: ReturnType<typeof setTimeout> | null = null
  private redrawTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly host: PtyHost,
    public cols: number,
    public rows: number
  ) {}

  onData(cb: (d: string) => void): void {
    this.dataCbs.push(cb)
  }

  onExit(cb: (e: { exitCode: number }) => void): void {
    this.exitCbs.push(cb)
  }

  write(d: string): void {
    if (this.ended) return
    if (this.fallback) return this.fallback.write(d)
    const conn = this.host.connection
    if (this.id === null || !conn?.write(this.id, d)) this.pending.push(d)
  }

  resize(cols: number, rows: number): void {
    if (this.ended || !(cols > 0 && rows > 0)) return
    if (this.fallback) return this.fallback.resize(cols, rows)
    const changed = cols !== this.cols || rows !== this.rows
    this.cols = cols
    this.rows = rows
    if (changed && this.id !== null) this.host.connection?.resize(this.id, cols, rows)
  }

  kill(): void {
    if (this.ended) return
    if (this.fallback) return this.fallback.kill()
    this.killed = true
    if (this.id !== null) this.host.connection?.kill(this.id)
  }

  /** läuft im Host (nicht auf node-pty ausgewichen, nicht beendet) */
  get inHost(): boolean {
    return this.id !== null && !this.fallback && !this.ended
  }

  /** Der Host hat die Session gestartet */
  started(id: number, spawnCols: number, spawnRows: number): void {
    this.id = id
    const conn = this.host.connection
    if (!conn) return
    if (this.killed) return conn.kill(id)
    if (this.cols !== spawnCols || this.rows !== spawnRows) conn.resize(id, this.cols, this.rows)
    this.flush()
  }

  /** Eingaben nachreichen, die gewartet haben */
  flush(): void {
    const conn = this.host.connection
    if (this.id === null || !conn) return
    while (this.pending.length && conn.write(this.id, this.pending[0])) this.pending.shift()
  }

  /** Der Host kann die Session nicht starten: wie bisher mit node-pty */
  fallBack(make: () => PtyLike): void {
    if (this.ended) return
    try {
      this.fallback = make()
    } catch (e) {
      this.emitData(`\r\n${(e as Error).message}\r\n`)
      return this.finish(1)
    }
    this.fallback.onData((d) => this.emitData(d))
    this.fallback.onExit((e) => this.finish(e.exitCode))
    if (this.killed) return this.fallback.kill()
    try {
      this.fallback.resize(this.cols, this.rows)
    } catch {
      /* schon beendet */
    }
    for (const d of this.pending.splice(0)) this.fallback.write(d)
  }

  /** Ausgabe vom Host; Stücke, die schon da sind (Wiederanhängen), fallen weg */
  deliver(offset: number, bytes: Buffer): void {
    if (this.ended) return
    const skip = this.received - offset
    if (skip >= bytes.length && bytes.length) return
    const fresh = skip > 0 ? bytes.subarray(skip) : bytes
    this.received = Math.max(this.received, offset + bytes.length)
    const text = this.decoder.decode(fresh, { stream: true })
    if (text) this.emitData(text)
  }

  finish(code: number): void {
    if (this.ended) return
    const rest = this.decoder.decode()
    if (rest) this.emitData(rest)
    this.release()
    this.ended = true
    this.pending = []
    this.exitCbs.forEach((cb) => cb({ exitCode: code }))
  }

  /** übernommene Session: bis takeReplay sammeln statt weiterreichen */
  hold(): void {
    this.held = []
    this.holdTimer = setTimeout(() => this.release(), HOLD_MS)
    this.holdTimer.unref?.()
  }

  /** Was der Host aufbewahrt hat (Replay) plus alles seitdem – für das neue Terminal im Fenster. Danach geht die
   *  Ausgabe wieder normal weiter, und Claude Code zeichnet nach einer kurzen Größenänderung neu. */
  takeReplay(): { data: string; cols: number; rows: number } | null {
    if (!this.held) return null
    const data = this.held.join('')
    this.held = null
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.redraw()
    return { data, cols: this.cols, rows: this.rows }
  }

  /** Neuzeichnen erzwingen: eine Zeile kleiner, dann zurück. Mit Abstand, sonst sieht das Programm keine Änderung. */
  private redraw(): void {
    if (this.redrawTimer || this.id === null || this.rows < 2) return
    const id = this.id
    this.host.connection?.resize(id, this.cols, this.rows - 1)
    this.redrawTimer = setTimeout(() => {
      this.redrawTimer = null
      if (!this.ended) this.host.connection?.resize(id, this.cols, this.rows)
    }, 150)
    this.redrawTimer.unref?.()
  }

  /** Gesammeltes ohne Abholer doch weiterreichen */
  private release(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer)
    const held = this.held
    this.held = null
    if (held?.length) this.dataCbs.forEach((cb) => cb(held.join('')))
  }

  private emitData(text: string): void {
    if (!this.held) return this.dataCbs.forEach((cb) => cb(text))
    this.held.push(text)
    this.heldLen += text.length
    // zu viel ohne Abholer: das Älteste fällt weg (der Host hat ohnehin nur seinen Ringpuffer)
    while (this.heldLen > HOLD_MAX && this.held.length > 1) this.heldLen -= this.held.shift()!.length
  }
}

export interface PtyHostOptions {
  /** vibedesk-ptyd.exe aus den App-Ressourcen */
  source: string
  /** Ordner für die laufende Kopie (userData/bin): Aus dem Installationsordner beendete ihn das nächste Update */
  binDir: string
  /** Port-Datei (userData/ptyd.json) – darüber findet der nächste Start den Host wieder */
  portFile: string
  logFile?: string
  /** Name im HELLO, z. B. "VibeDesk 2.1.0" */
  client: string
  /** node-pty: Rückfall für alles, was der Host nicht kann */
  nodeSpawn: SpawnFn
  log?: (msg: string, e?: unknown) => void
  /** Wartezeit auf den Start des Hosts */
  startTimeoutMs?: number
}

/** Host finden (Port-Datei + PID + Token) oder starten. null = node-pty für alles. */
async function findOrStart(o: PtyHostOptions): Promise<HostConnection | null> {
  // Erst prüfen, dann verbinden: Unter Windows dauert ein abgelehnter Connect sonst bis zu 2 s
  const known = readPortFile(o.portFile)
  if (known && pidAlive(known.pid)) {
    try {
      return await HostConnection.connect(known, o.client)
    } catch (e) {
      o.log?.('Terminal-Host antwortet nicht – starte einen neuen', e)
    }
  }
  if (!fs.existsSync(o.source)) return null
  const exe = installBridge(o.source, o.binDir, PTYD_FILE)
  const env: Record<string, string> = { ...(process.env as Record<string, string>) }
  delete env.ELECTRON_RUN_AS_NODE
  // --detach: Der Host startet sich selbst noch einmal ohne geerbte Handles und endet gleich (Node gäbe ihm alle
  // vererbbaren Handles der App mit – nach einem Absturz hielte er sonst z. B. die Sperre gegen eine zweite Instanz).
  // Seinen Nachfolger erkennen wir an der Kennung in der Port-Datei.
  const launch = randomBytes(8).toString('hex')
  const args = ['serve', '--port-file', o.portFile, '--launch', launch, '--detach', ...(o.logFile ? ['--log', o.logFile] : [])]
  const child = spawnProcess(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: o.binDir, env })
  child.unref()
  let failed = false
  child.once('exit', (code) => (failed ||= code !== 0))
  child.once('error', () => (failed = true))
  const until = Date.now() + (o.startTimeoutMs ?? 4000)
  while (Date.now() < until && !failed) {
    const info = readPortFile(o.portFile)
    if (info?.launch === launch) return HostConnection.connect(info, o.client)
    await new Promise((r) => setTimeout(r, 15))
  }
  // kommt er doch noch hoch, beendet er sich ohne Client nach kurzer Zeit selbst
  throw new Error(failed ? 'Terminal-Host startet nicht' : 'Terminal-Host meldet sich nicht')
}

export class PtyHost {
  private conn: HostConnection | null = null
  private ptys = new Map<number, HostPty>()
  private quitting = false
  /** PID des Hosts, mit dem diese App spricht */
  readonly pid: number
  readonly version: string

  private constructor(
    private readonly o: PtyHostOptions,
    conn: HostConnection
  ) {
    this.pid = conn.info.pid
    this.version = conn.hostVersion
    this.use(conn)
  }

  /** Host finden oder starten; null, wenn das nicht geht – dann läuft alles über node-pty */
  static async open(o: PtyHostOptions): Promise<PtyHost | null> {
    try {
      const conn = await findOrStart(o)
      return conn ? new PtyHost(o, conn) : null
    } catch (e) {
      o.log?.('Terminal-Host startet nicht – node-pty übernimmt', e)
      return null
    }
  }

  get connection(): HostConnection | null {
    return this.conn
  }

  private use(conn: HostConnection): void {
    this.conn = conn
    conn.events = {
      output: (id, offset, bytes) => this.ptys.get(id)?.deliver(offset, bytes),
      exit: (id, code) => {
        const p = this.ptys.get(id)
        this.ptys.delete(id)
        p?.finish(code)
      },
      close: () => this.lost(conn)
    }
  }

  /** SpawnFn für SessionManager/ShellManager: im Host, sonst wie bisher node-pty */
  spawn: SpawnFn = (file, args, opts) => {
    const conn = this.conn
    // was node-pty ablehnen würde (Datei fehlt), lehnt es auch hier ab – mit derselben Meldung
    if (!conn || !resolvable(file)) return this.o.nodeSpawn(file, args, opts)
    const p = new HostPty(this, opts.cols, opts.rows)
    const req = { cmdline: argsToCommandLine(file, args), cwd: path.resolve(opts.cwd), env: opts.env, cols: opts.cols, rows: opts.rows, meta: opts.meta ? JSON.stringify(opts.meta) : '' }
    conn.spawn(req, (err, id) => {
      if (err) {
        this.o.log?.('Terminal-Host: Session startet nicht – node-pty übernimmt', err)
        return p.fallBack(() => this.o.nodeSpawn(file, args, opts))
      }
      this.ptys.set(id, p)
      p.started(id, opts.cols, opts.rows)
    })
    return p
  }

  list(): Promise<HostSession[]> {
    return this.conn ? this.conn.list() : Promise.resolve([])
  }

  /** Session aus dem Host übernehmen: Ausgabe sammeln, bis das Fenster sie abholt; `attach` startet den Strom */
  adopt(s: HostSession): HostPty {
    const p = new HostPty(this, s.cols, s.rows)
    p.id = s.id
    p.hold()
    this.ptys.set(s.id, p)
    return p
  }

  attach(p: HostPty): void {
    if (p.id !== null) this.conn?.attach(p.id, p.received)
  }

  /** beendet eine Session im Host (oder vergisst eine beendete) */
  kill(id: number): void {
    this.ptys.delete(id)
    this.conn?.kill(id)
  }

  /** läuft dieses Terminal im Host? (für stopAll beim Update) */
  owns(p: PtyLike): boolean {
    return p instanceof HostPty && p.inHost
  }

  /** VibeDesk endet: siehe sessionsSurviveQuit */
  quit(reason: QuitReason): void {
    this.quitting = true
    const conn = this.conn
    if (!conn) return
    // Update: nur trennen, die Sessions laufen weiter. Sonst beendet der Host alles und sich selbst – SHUTDOWN steht
    // im Socket, bevor der Prozess endet, das Betriebssystem stellt es noch zu.
    if (sessionsSurviveQuit(reason)) conn.close()
    else void conn.shutdown()
  }

  /** Verbindung weg: Lebt der Host noch, wieder verbinden und ab der letzten Stelle anhängen – sonst sind seine
   *  Sessions mit ihm beendet */
  private lost(conn: HostConnection): void {
    if (this.conn !== conn) return
    this.conn = null
    if (this.quitting) return
    void (async () => {
      const info = readPortFile(this.o.portFile)
      if (info && info.pid === this.pid && pidAlive(info.pid)) {
        try {
          const next = await HostConnection.connect(info, this.o.client)
          this.use(next)
          for (const p of this.ptys.values()) {
            this.attach(p)
            p.flush()
          }
          this.o.log?.('Terminal-Host: Verbindung wiederhergestellt')
          return
        } catch (e) {
          this.o.log?.('Terminal-Host: neu verbinden scheitert', e)
        }
      }
      this.o.log?.('Terminal-Host ist weg – seine Sessions sind beendet, neue starten mit node-pty')
      const ptys = [...this.ptys.values()]
      this.ptys.clear()
      ptys.forEach((p) => p.finish(HOST_LOST))
    })()
  }
}

/** Gespeicherte Meta-Daten einer Session aus dem Host prüfen – sie stammen aus einem anderen Prozess */
export function parsePtyMeta(raw: string): PtyMeta | null {
  let v: { kind?: unknown; info?: Record<string, unknown> }
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  const i = v?.info
  const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length < 4096
  if (!i || !str(i.id) || !/^[0-9a-f-]{8,64}$/i.test(i.id) || !str(i.projectId) || !str(i.name) || !str(i.cwd)) return null
  if (v.kind === 'session') return { kind: 'session', info: i as unknown as SessionInfo }
  if (v.kind === 'shell' && str(i.kind)) return { kind: 'shell', info: i as unknown as ShellInfo }
  return null
}

/**
 * Nach einem Neustart von VibeDesk: Sessions und Shells, die im Host weiterliefen, wieder übernehmen. Beendete und
 * solche, die niemand kennt, räumt der Host weg. Liefert die übernommenen Terminals nach Session-/Shell-ID – ihr
 * Replay holt das Fenster mit sessions:replay bzw. shells:replay ab.
 */
export async function adoptOrphans(host: PtyHost, to: { session(info: SessionInfo, p: PtyLike): boolean; shell(info: ShellInfo, p: PtyLike): boolean }): Promise<Map<string, HostPty>> {
  const adopted = new Map<string, HostPty>()
  for (const s of await host.list().catch(() => [])) {
    const meta = s.alive ? parsePtyMeta(s.meta) : null
    if (!meta) {
      host.kill(s.id)
      continue
    }
    const p = host.adopt(s)
    const ok = meta.kind === 'session' ? to.session(meta.info, p) : to.shell(meta.info, p)
    if (!ok) {
      host.kill(s.id)
      continue
    }
    host.attach(p)
    adopted.set(meta.info.id, p)
  }
  return adopted
}
