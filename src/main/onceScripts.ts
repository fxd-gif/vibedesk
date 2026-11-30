// Einmal-Adressen für die Skripte abgeschotteter Rahmen (Werkzeug-Fenster, lebende Szenen).
// Die Laufzeit nimmt WebRTC aus dem window des Rahmens – ein Kind-iframe (srcdoc) wäre aber ein frischer Realm
// mit WebRTC. Lädt es das eigene Skript über vibedesk-scene: noch einmal, liefe Claudes bzw. ein fremdes
// Szenen-Skript dort ohne Laufzeit davor (stun:/turn: → DNS-Anfragen und Verbindungen nach außen).
// Darum bekommt jedes Laden der Seite ein eigenes Zeichen, und jedes Skript gibt es damit genau einmal.
import { randomBytes } from 'crypto'

/** So lange darf zwischen Seite und Skript-Anfrage höchstens vergehen */
const TTL_MS = 60_000
/** Obergrenze offener Zeichen – mehr gleichzeitig ladende Rahmen gibt es nie */
const MAX_OPEN = 500

export class OnceScripts {
  private open = new Map<string, number>()

  constructor(private now: () => number = Date.now) {}

  /** Neues Zeichen für ein Laden der Seite: jede Datei darf damit einmal abgeholt werden */
  issue(scope: string, files: readonly string[]): string {
    this.prune()
    const token = randomBytes(18).toString('base64url')
    const until = this.now() + TTL_MS
    for (const f of files) this.open.set(`${scope}\n${f}\n${token}`, until)
    return token
  }

  /** Abholen: true nur beim ersten Mal und nur mit dem passenden Zeichen */
  take(scope: string, file: string, token: string | null): boolean {
    if (!token) return false
    const key = `${scope}\n${file}\n${token}`
    const until = this.open.get(key)
    if (until === undefined) return false
    this.open.delete(key)
    return until >= this.now()
  }

  private prune(): void {
    const t = this.now()
    for (const [k, until] of this.open) if (until < t) this.open.delete(k)
    // Notbremse: die ältesten zuerst weg (Map behält die Einfügereihenfolge)
    while (this.open.size >= MAX_OPEN) this.open.delete(this.open.keys().next().value as string)
  }
}

/** Zeichen aus der Skript-Adresse (?t=…) */
export function scriptToken(url: string): string | null {
  try {
    return new URL(url).searchParams.get('t')
  } catch {
    return null
  }
}

/** Gemeinsame Kopfzeilen: nosniff, damit z. B. app.css nie als Skript läuft (sonst ginge das Einmal-Skript daran vorbei) */
export const NOSNIFF = { 'x-content-type-options': 'nosniff' } as const
