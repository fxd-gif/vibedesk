// Schlanker Discord-RPC-Client über die lokale Named Pipe – ohne Fremdbibliothek.
import { t } from '../../shared/i18n'
import net from 'net'
import { randomUUID } from 'crypto'
import type { Activity } from '../../shared/presence'
import type { DiscordAppInfo, DiscordStatus } from '../../shared/types'

export type { DiscordAppInfo, DiscordStatus }
import { decodeFrames, encodeFrame, OP, pipeNames } from './frame'

const RETRY_MS = 15_000
const RECONNECT_MS = 3_000
const MIN_GAP_MS = 5_000 // Discord erlaubt 5 Updates pro 20 s
const ACK_MS = 15_000
/** CLOSE-Codes, die an der Einstellung liegen (App-ID, Protokoll) – ein neuer Versuch bringt nichts */
const FATAL_CLOSE = new Set([4000, 4004, 4005])

export interface RpcOptions {
  pipes?: () => string[]
  /** Discord läuft nicht → so lange bis zum nächsten Versuch */
  retryMs?: number
  /** eine stehende Verbindung riss ab → so lange bis zum nächsten Versuch */
  reconnectMs?: number
  minGapMs?: number
  /** keine Antwort auf SET_ACTIVITY in dieser Zeit → Verbindung gilt als tot und wird neu aufgebaut */
  ackMs?: number
  /** echte Probleme (abgelehnte Aktivität, keine Antwort, App-ID ungültig) – landen im Fehlerprotokoll */
  log?: (msg: string) => void
}

export class DiscordRpc {
  /**
   * Die eine Verbindung – auch schon während des Aufbaus. Jede andere Socket ist veraltet und wird geschlossen.
   * Früher konnten zwei entstehen (Main und Fenster rufen configure beim Start beide auf, während Discord noch
   * nicht lief). Discord zeigt dann dauerhaft den Stand der älteren, und die blieb beim ersten „bereit“ stehen.
   */
  private sock: net.Socket | null = null
  private clientId = ''
  private enabled = false
  private ready = false
  private buf: Buffer = Buffer.alloc(0)
  private retry: ReturnType<typeof setTimeout> | null = null
  private activity: Activity | null = null
  private lastSent = 0
  private sendTimer: ReturnType<typeof setTimeout> | null = null
  private ackTimer: ReturnType<typeof setTimeout> | null = null
  private pendingNonce = ''
  private lastJson = ''
  private o: Required<Omit<RpcOptions, 'log'>> & Pick<RpcOptions, 'log'>

  constructor(
    private onStatus: (s: DiscordStatus) => void,
    o: RpcOptions = {}
  ) {
    this.o = {
      pipes: o.pipes ?? pipeNames,
      retryMs: o.retryMs ?? RETRY_MS,
      reconnectMs: o.reconnectMs ?? RECONNECT_MS,
      minGapMs: o.minGapMs ?? MIN_GAP_MS,
      ackMs: o.ackMs ?? ACK_MS,
      log: o.log
    }
  }

  configure(enabled: boolean, clientId: string): void {
    const changed = clientId !== this.clientId
    this.enabled = enabled
    this.clientId = clientId
    if (!enabled || !/^\d{15,22}$/.test(clientId)) {
      this.disconnect()
      this.onStatus(enabled ? { state: 'unavailable', reason: t('Ungültige App-ID') } : { state: 'off' })
      return
    }
    if (changed) this.disconnect()
    // nie eine zweite Verbindung: nicht, solange eine aufgebaut wird, steht oder ein neuer Versuch schon geplant ist
    if (!this.sock && !this.retry) this.connect(0)
  }

  setActivity(a: Activity | null): void {
    this.activity = a
    this.schedule()
  }

  shutdown(): void {
    this.enabled = false
    const s = this.sock
    if (s && this.ready) s.write(encodeFrame(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: null }, nonce: randomUUID() }))
    this.disconnect(true)
  }

  private schedule(): void {
    if (!this.ready || this.sendTimer) return
    const wait = Math.max(0, this.lastSent + this.o.minGapMs - Date.now())
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null
      const json = JSON.stringify(this.activity)
      if (json === this.lastJson || !this.ready) return
      this.lastJson = json
      this.lastSent = Date.now()
      this.sendActivity()
    }, wait)
  }

  private connect(i: number): void {
    if (!this.enabled) return
    const pipes = this.o.pipes()
    if (i >= pipes.length) {
      this.onStatus({ state: 'unavailable', reason: t('Discord läuft nicht') })
      this.later(this.o.retryMs)
      return
    }
    if (i === 0) this.onStatus({ state: 'connecting' })
    const sock = net.connect(pipes[i])
    this.sock = sock
    let opened = false
    sock.on('connect', () => {
      if (this.sock !== sock) return void sock.destroy()
      opened = true
      this.buf = Buffer.alloc(0)
      sock.write(encodeFrame(OP.HANDSHAKE, { v: 1, client_id: this.clientId }))
    })
    sock.on('data', (d: Buffer) => {
      if (this.sock === sock) this.onData(d)
      else sock.destroy()
    })
    // Nach jedem Fehler kommt 'close' – aufgeräumt wird nur dort, damit kein Zustand hängen bleibt
    sock.on('error', () => {})
    sock.on('close', () => {
      if (this.sock !== sock) return
      const was = this.ready
      this.drop()
      if (!this.enabled) return
      // Pipe gibt es nicht → die nächste probieren. Sonst riss eine Verbindung ab (auch vor READY, z. B. beim Discord-Start).
      if (!opened) return this.connect(i + 1)
      this.onStatus({ state: 'connecting' })
      this.later(was ? this.o.reconnectMs : this.o.retryMs)
    })
  }

  private later(ms: number): void {
    if (this.retry) clearTimeout(this.retry)
    this.retry = setTimeout(() => {
      this.retry = null
      if (!this.sock) this.connect(0)
    }, ms)
  }

  private onData(d: Buffer): void {
    const { frames, rest } = decodeFrames(Buffer.concat([this.buf, d]))
    this.buf = rest
    for (const f of frames) {
      if (f.op === OP.PING) this.sock?.write(encodeFrame(OP.PONG, f.data))
      else if (f.op === OP.CLOSE) {
        const code = Number(f.data?.code)
        const reason = String(f.data?.message ?? t('Verbindung abgelehnt'))
        if (FATAL_CLOSE.has(code)) {
          this.o.log?.(`Discord lehnt die Verbindung ab (${code}): ${reason}`)
          this.enabled = false
          this.disconnect()
          this.onStatus({ state: 'unavailable', reason })
        } else this.sock?.destroy() // → 'close' → neuer Versuch
        return
      } else if (f.data?.evt === 'READY') {
        this.ready = true
        const u = f.data.data?.user ?? {}
        this.onStatus({ state: 'connected', user: { id: String(u.id ?? ''), username: u.username ?? '', globalName: u.global_name ?? null, avatar: u.avatar ?? null } })
        this.schedule()
      } else if (f.data?.evt === 'ERROR') {
        this.o.log?.(`Discord lehnt die Anzeige ab: ${f.data.data?.message ?? '?'}`)
        if (f.data.nonce && f.data.nonce === this.pendingNonce) this.acked()
      } else if (f.data?.nonce && f.data.nonce === this.pendingNonce) this.acked()
    }
  }

  /** Schickt die aktuelle Aktivität und erwartet eine Antwort – bleibt sie aus, wird die Verbindung neu aufgebaut. */
  private sendActivity(): void {
    const sock = this.sock
    if (!sock) return
    const nonce = randomUUID()
    sock.write(encodeFrame(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: this.activity }, nonce }))
    this.pendingNonce = nonce
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null
      if (this.sock !== sock) return
      this.o.log?.('Discord antwortet nicht – Verbindung wird neu aufgebaut')
      sock.destroy()
    }, this.o.ackMs)
  }

  private acked(): void {
    this.pendingNonce = ''
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = null
  }

  /** Zustand einer Verbindung vergessen (ohne die Socket anzufassen) */
  private drop(): void {
    if (this.sendTimer) clearTimeout(this.sendTimer)
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.sendTimer = null
    this.ackTimer = null
    this.pendingNonce = ''
    this.sock = null
    this.ready = false
    this.lastJson = ''
  }

  /** gentle: erst zu Ende schreiben (beim Beenden, damit „Aktivität leeren“ noch ankommt) */
  private disconnect(gentle = false): void {
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    const s = this.sock
    this.drop()
    if (gentle) s?.end()
    else s?.destroy()
  }
}


/** Öffentliche Infos einer Discord-App (Name, Icon, hochgeladene Rich-Presence-Bilder). */
export async function fetchAppInfo(clientId: string): Promise<DiscordAppInfo | null> {
  if (!/^\d{15,22}$/.test(clientId)) return null
  try {
    const [app, assets] = await Promise.all([
      fetch(`https://discord.com/api/v10/applications/${clientId}/rpc`).then((r) => (r.ok ? r.json() : null)),
      fetch(`https://discord.com/api/v10/oauth2/applications/${clientId}/assets`).then((r) => (r.ok ? r.json() : []))
    ])
    if (!app) return null
    return {
      name: app.name ?? 'App',
      icon: app.icon ? `https://cdn.discordapp.com/app-icons/${clientId}/${app.icon}.png?size=128` : null,
      assets: (Array.isArray(assets) ? assets : []).map((a: { id: string; name: string }) => ({
        id: a.id,
        name: a.name,
        url: `https://cdn.discordapp.com/app-assets/${clientId}/${a.id}.png`
      }))
    }
  } catch {
    return null
  }
}
