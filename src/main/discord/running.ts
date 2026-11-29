// Läuft Discord? Nur ein Blick in die Liste der Named Pipes – ohne Verbindung, Discord merkt davon nichts.
import fs from 'fs'

const PIPE = /^discord-ipc-\d+$/

export function discordRunning(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false
  try {
    return fs.readdirSync('\\\\.\\pipe\\').some((n) => PIPE.test(n))
  } catch {
    return false
  }
}
