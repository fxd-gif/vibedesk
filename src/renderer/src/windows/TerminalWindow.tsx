import { useEffect, useState } from 'react'
import { api } from '../api'
import '@xterm/xterm/css/xterm.css'
import { GlassWindow } from '../desktop/GlassWindow'
import { Icon } from '../desktop/icons'
import { confirm } from '../store/dialogStore'
import { termWin, useSessions } from '../store/sessionStore'
import { attachedShell, useShells } from '../store/shellStore'
import { useSettings } from '../store/settingsStore'
import { useUi } from '../store/uiStore'
import { useWorkflow } from '../store/workflowStore'
import { doingOf } from '../store/workflowReducer'
import type { SessionInfo } from '../../../shared/types'
import { HOST_LOST, sessionExitText } from '../../../shared/setupHints'
import { agentName, agentOf } from '../../../shared/agents'
import { openSetup } from './ToolSetup'
import { shortUrl, usePreview } from '../store/previewStore'
import { TermPane } from '../terminal/TermPane'
import { dictateInto } from '../store/terminals'
import { TermSettings } from '../terminal/TermSettings'
import { toggleZen } from '../desktop/calm'
import type { DevScript } from '../../../shared/devScript'
import { TermStatus } from '../terminal/TermStatus'
import { QueueChip, TermQueue } from './TermQueue'
import { AttachButton, TermAttach } from './TermAttach'
import { cancelResume, fmtTime, useResume } from '../store/resumeStore'
import { t } from '../../../shared/i18n'
import { canWrapUp, openWrapUp, useWrapUp } from '../store/wrapUpStore'
import { waitingLabel } from '../../../shared/waiting'

type WfStatus = 'idle' | 'working' | 'waiting' | 'done' | 'error'

/** Statustext in der gewählten Sprache */
export function statusText(s: WfStatus): string {
  switch (s) {
    case 'idle':
      return t('bereit')
    case 'working':
      return t('arbeitet')
    case 'waiting':
      return t('wartet auf dich')
    case 'done':
      return t('fertig')
    case 'error':
      return t('Fehler')
  }
}

/** Für bestehende Aufrufer: STATUS_TEXT[s] übersetzt erst beim Zugriff (Getter), nicht schon beim Import */
export const STATUS_TEXT: Record<WfStatus, string> = {
  get idle() {
    return statusText('idle')
  },
  get working() {
    return statusText('working')
  },
  get waiting() {
    return statusText('waiting')
  },
  get done() {
    return statusText('done')
  },
  get error() {
    return statusText('error')
  }
}

/**
 * Status in der Titelleiste; wartet die Session, steht dort „wartet · 3 min“.
 * Zählt nur alle 30 s weiter und nur, solange sie wartet – eigenes Bauteil, damit nicht das ganze Fenster neu rendert.
 */
function StatusLabel({ status, since, sessionId, claude }: { status: WfStatus; since?: number; sessionId: string; claude: boolean }): React.JSX.Element {
  const [, setTick] = useState(0)
  // „liest Code“, „schaut im Gehirn nach“ … – Text statt Objekt, damit nur bei einem Wechsel neu gerendert wird
  const doing = useWorkflow((s) => (claude && status === 'working' ? doingOf(s.sessions[sessionId]) : ''))
  const waiting = status === 'waiting' && !!since
  useEffect(() => {
    if (!waiting) return
    const iv = setInterval(() => setTick((n) => n + 1), 30_000)
    return () => clearInterval(iv)
  }, [waiting, since])
  return <>{status === 'waiting' ? waitingLabel(since) : doing || statusText(status)}</>
}

export function TerminalWindow({ session }: { session: SessionInfo }): React.JSX.Element {
  const id = termWin(session.id)
  const agent = agentOf(session)
  const claude = agent === 'claude'
  const status = useWorkflow((s) => s.sessions[session.id]?.status ?? 'idle')
  const waitingSince = useWorkflow((s) => s.sessions[session.id]?.waitingSince)
  const tending = useWorkflow((s) => !!s.sessions[session.id]?.tending && s.sessions[session.id]?.status === 'working')
  // Abschluss erst, wenn Claude fertig ist – nicht mitten in der Arbeit
  const wrapReady = useWrapUp((s) => canWrapUp(s.turns[session.id]))
  const wrapOn = useSettings((s) => s.s?.wrapUp !== false)
  const wrap = wrapReady && wrapOn && status !== 'working'
  const exitCode = useSessions((s) => s.exited[session.id])
  const isTop = useUi((s) => s.open[s.open.length - 1] === id)
  const zenMe = useUi((s) => s.zen === id)
  const [dev, setDev] = useState<DevScript | null>(null)
  useEffect(() => {
    let alive = true
    void api.sessions.devScript(session.id).then((d) => alive && setDev(d))
    return () => {
      alive = false
    }
    // nach jeder Runde neu prüfen – Claude legt package.json oft erst während der Session an
  }, [session.id, status !== 'working'])
  const urls = usePreview((s) => s.urls[session.id])
  const shell = useShells((s) => attachedShell(s.shells, session.id))
  const shellExit = useShells((s) => (shell ? s.exited[shell.id] : undefined))
  const statusBar = useSettings((s) => s.s?.terminal?.statusBar ?? true)
  const resumeAt = useResume((s) => s.plans[session.id])
  // unten ist Platz für eine Leiste: Warteschlange oder Anhänge
  const [panel, setPanel] = useState<'queue' | 'attach' | null>(null)
  const queueOpen = panel === 'queue'
  const togglePanel = (p: 'queue' | 'attach'): void => setPanel((v) => (v === p ? null : p))
  const [settingsOpen, setSettingsOpen] = useState(false)
  // welche Hälfte zuletzt angeklickt wurde – die bekommt den Fokus, wenn das Fenster nach vorn kommt
  const [active, setActive] = useState<'claude' | 'shell'>('claude')
  const [startedAt] = useState(Date.now())

  const close = async (): Promise<void> => {
    const running = exitCode === undefined
    if (running && !(await confirm({ title: t('Session „{name}“ beenden?', { name: session.name }), message: claude ? t('Claude Code wird in diesem Fenster gestoppt.') : t('{agent} wird in diesem Fenster gestoppt.', { agent: agentName(agent) }), confirmLabel: t('Beenden'), danger: true })))
      return
    if (shell) await useShells.getState().close(shell.id)
    useSessions.getState().close(session.id)
  }

  /** Dev-Server in der Shell daneben starten – die Vorschau erkennt die URL dann von selbst */
  const startDev = async (): Promise<void> => {
    if (!dev) return
    const open = shell ?? (await useShells.getState().open(session.projectId, session.id))
    if (!open) return
    setActive('shell')
    api.shells.write(open.id, dev.shellCommand + '\r')
  }

  const toggleShell = async (): Promise<void> => {
    if (shell) {
      await useShells.getState().close(shell.id)
      setActive('claude')
    } else if (await useShells.getState().open(session.projectId, session.id)) setActive('shell')
  }

  // Unten Platz für Warteschlange und Statuszeile lassen
  const bottom = (panel === 'attach' ? 162 : panel ? 120 : 6) + (statusBar ? 22 : 0)

  return (
    <GlassWindow
      id={id}
      solid
      minW={420}
      minH={220}
      onClose={close}
      className={status === 'working' ? 'claude-working' : undefined}
      title={
        <>
          <span className={`dot ${status}`} />
          <span>{session.name}</span>
          {!claude && (
            <span className="agent-chip" title={t('{agent} (Beta): Terminal und einfacher Status – ohne Freigabe-Karten, Plan, Abschluss, Kosten und Gehirn', { agent: agentName(agent) })} data-testid="agent-chip">
              {agentName(agent)} · Beta
            </span>
          )}
          {/* Status als Pille in Mono – Farbe heißt Status, wie auf der Website */}
          <span className={`st-chip ${status}`}>{tending ? t('pflegt Gehirn …') : <StatusLabel status={status} since={waitingSince} sessionId={session.id} claude={claude} />}</span>
          {urls?.slice(0, 2).map((u) => (
            <button key={u} className="url-chip" title={t('Vorschau: {url}', { url: u })} onClick={() => usePreview.getState().openPreview(u)} data-testid="url-chip">
              ▸ {shortUrl(u)}
            </button>
          ))}
          {dev && !urls?.length && (
            <button className="url-chip dev-chip" title={t('{command} in einer Shell daneben starten – die Vorschau öffnet sich, sobald der Server läuft', { command: dev.command })} onClick={() => void startDev()} data-testid="dev-chip">
              ▶ {t('Dev-Server')}
            </button>
          )}
          {wrap && (
            <button className="url-chip wrap-chip" title={t('Zusammenfassung, Änderungen und Commit dieser Runde')} onClick={() => openWrapUp(session.id)} data-testid="wrap-chip">
              ✓ {t('Abschluss')}
            </button>
          )}
          <QueueChip sessionId={session.id} open={queueOpen} onToggle={() => togglePanel('queue')} />
          {resumeAt && (
            <button className="resume-chip" title={t('Claude hat das Nutzungslimit erreicht. Danach geht es von selbst weiter – klicken zum Abbrechen.')} onClick={() => cancelResume(session.id)} data-testid="resume-chip">
              ⏰ {t('weiter um {time}', { time: fmtTime(resumeAt) })} ✕
            </button>
          )}
          <span className="term-tools" onPointerDown={(e) => e.stopPropagation()}>
            <button className="term-tool" title={t('Diktieren – sprich, statt zu tippen (Windows-Spracheingabe, Win+H)')} onClick={() => dictateInto(session.id)} data-testid="term-dictate">
              <Icon name="mic" size={13} />
            </button>
            <AttachButton sessionId={session.id} open={panel === 'attach'} onToggle={() => togglePanel('attach')} />
            <button className={`term-tool${shell ? ' on' : ''}`} title={shell ? t('Shell schließen') : t('Shell daneben öffnen (PowerShell im Projektordner)')} onClick={() => void toggleShell()} data-testid="term-split">
              <Icon name="terminal" size={13} />
            </button>
            <button className={`term-tool${zenMe ? ' on' : ''}`} title={zenMe ? t('Alles zeigen (Strg+.)') : t('Nur diese Session – Zen-Modus (Strg+.)')} onClick={() => toggleZen(id)} data-testid="term-zen">
              <Icon name="eye" size={13} />
            </button>
            <button className={`term-tool${settingsOpen ? ' on' : ''}`} title={t('Terminal-Einstellungen')} onClick={() => setSettingsOpen((v) => !v)} data-testid="term-settings-btn">
              <Icon name="gear" size={13} />
            </button>
          </span>
        </>
      }
    >
      <div className={`term-panes${shell ? ' split' : ''}`} style={{ bottom }}>
        <div className="term-slot" onPointerDown={() => setActive('claude')}>
          <TermPane id={session.id} testId={`terminal-${session.name}`} focused={isTop && active === 'claude'} label={shell ? (claude ? 'Claude' : agentName(agent)) : undefined} />
        </div>
        {shell && (
          <div className="term-slot" onPointerDown={() => setActive('shell')}>
            <TermPane id={shell.id} testId={`shell-${session.name}`} focused={isTop && active === 'shell'} label={shellExit !== undefined ? t('Shell (beendet)') : 'Shell'} />
          </div>
        )}
      </div>
      {queueOpen && <TermQueue sessionId={session.id} />}
      {panel === 'attach' && <TermAttach sessionId={session.id} />}
      {statusBar && <TermStatus sessionId={session.id} startedAt={startedAt} claude={claude} />}
      {settingsOpen && <TermSettings onClose={() => setSettingsOpen(false)} />}
      {exitCode !== undefined && (
        <div className="term-overlay" data-testid="term-exit">
          <span className="dim" style={{ maxWidth: 420 }}>
            {sessionExitText(exitCode, agent)}
          </span>
          {exitCode !== 0 && exitCode !== HOST_LOST && claude && (
            <button className="btn" onClick={openSetup}>
              {t('Einrichtung')}
            </button>
          )}
          <button className="btn primary" onClick={() => useSessions.getState().restart(session.id)}>
            <Icon name="restart" size={15} /> {t('Neu starten')}
          </button>
        </div>
      )}
    </GlassWindow>
  )
}
