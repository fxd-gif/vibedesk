// Terminal-Weg: Terminals laufen im Rust-Host (vibedesk-ptyd) oder wie bisher über node-pty. Der Weg wird beim Start
// gewählt – hier die Begriffe dafür, ohne Electron, damit Einstellungen, Über-Fenster und Tests dasselbe sagen.

export type TerminalMode = 'native' | 'node'

/** Was beim Start gewünscht war und was gerade wirklich läuft (Host nicht erreichbar → 'node') */
export interface TerminalState {
  started: TerminalMode
  running: TerminalMode
}

/** 'rust' = Terminal-Host, 'node' = node-pty, 'fallback' = Host gewünscht, aber node-pty läuft */
export type TerminalWay = 'rust' | 'node' | 'fallback'

export function terminalWay(s: TerminalState): TerminalWay {
  if (s.running === 'native') return 'rust'
  return s.started === 'native' ? 'fallback' : 'node'
}

/** Wirkt die Einstellung erst nach einem Neustart? Ja, sobald sie vom gewählten Start-Modus abweicht. */
export function restartPending(setting: unknown, started: TerminalMode): boolean {
  return (setting === 'native' ? 'native' : 'node') !== started
}

/** Zeile fürs Issue (deutsch, wie der übrige Bericht) */
export function terminalWayReport(s: TerminalState): string {
  const way = terminalWay(s)
  return way === 'rust' ? 'Rust-Host (vibedesk-ptyd)' : way === 'fallback' ? 'node-pty (Rückfall, Host gewünscht)' : 'node-pty'
}
