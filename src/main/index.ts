import { app, BrowserWindow, dialog, Menu, net, protocol, session, shell } from 'electron'
import { pathToFileURL } from 'url'
import { errorLogFile, installErrorLog, logError, registerDiagnosticsIpc, registerErrorIpc } from './errorLog'
import '../shared/i18n/en'
import { resolveLang, setLang, t } from '../shared/i18n'
import { registerSceneIpc, SCENE_SCHEME, sceneFile } from './scenes'
import { musicFile, registerMusicIpc, serveMusic } from './localMusic'
import { MUSIC_SCHEME } from '../shared/localMusic'
import { LivingStore } from './livingScenes'
import { isSandboxFrameUrl } from '../shared/apps'
import { AppStore } from './appStore'
import { createAppTools } from './appTools'
import { createLivingTools } from './livingTools'
import { TrayService } from './trayService'
import { BudgetService } from './budgetService'
import { createDeskSessionTools } from './deskSessionTools'
import { cleanBudget } from '../shared/budget'
import { ADDON_SCHEME, addonPathFromArgv, AddonStore } from './addonStore'
import { registerAddonIpc } from './addonIpc'
import { sniffAsset } from '../shared/addonValidate'
import fs from 'fs'
import { join } from 'path'
import { ProjectStore } from './projectStore'
import { DEFAULT_SETTINGS, SettingsStore } from './settingsStore'
import { registerCoreIpc, registerFileIpc, registerNotesIpc, registerSessionIpc, registerSkillIpc } from './ipc'
import { FileService, FileWatcher } from './fileService'
import { CLAUDE_DOCS_URL, checkTools, installTool, NODE_DOWNLOAD_URL } from './toolSetup'
import { NotesStore } from './notesStore'
import { BRIDGE_FILE, prepareBridge } from './nativeBridge'
import { bridgeRunsHooks, type NativeBridge } from './hookSettings'
import { DiscordRpc, fetchAppInfo, type DiscordStatus } from './discord/rpc'
import { postWebhook, shouldSend, type WebhookKind } from './discord/webhook'
import { discordRunning } from './discord/running'
import { setupUpdater } from './updater'
import { showInstallBridge, SplashWindow } from './splashWindow'
import { createSplashGate, splashView } from './splashGate'
import { SkillStore } from './skillStore'
import { localDate, StatsHistory, StatsService } from './statsService'
import os from 'os'
import { registerRunAlias } from './runAlias'
import { claudeOnPath, claudeVersion, claudeVersions } from './sessionManager'
import { ipcMain, powerMonitor, powerSaveBlocker } from 'electron'
import { randomBytes } from 'crypto'
import * as pty from '@lydell/node-pty'
import { HookServer, type BrainResult } from './hookServer'
import { SessionManager, type PtyLike, type SpawnFn } from './sessionManager'
import { adoptOrphans, cleanupOrphanHost, PTYD_FILE, PtyHost, ptyMode, sessionsSurviveQuit, type HostPty, type QuitReason } from './ptyHost'
import { OutputBatcher } from './outputBatcher'
import { OverlayServer } from './overlayServer'
import { basename } from 'path'
import { BrainService, projectOfDir, registerBrainIpc } from './brainService'
import { ExternalSessions } from './externalSessions'
import { ShellManager } from './shellManager'
import { registerTerminalIpc } from './terminalIpc'
import { openDictation } from './dictate'
import type { SessionInfo } from '../shared/types'
import { writeJsonAtomic } from './jsonFile'
import { GitService } from './gitService'
import { registerGitIpc } from './gitIpc'
import { registerWrapUpIpc } from './wrapUpIpc'
import { registerSpotifyIpc, SpotifyService } from './spotify'
import { registerMergeIpc } from './mergeIpc'
import { MergeService } from './mergeService'
import { PermissionBroker } from './permissionBroker'
import { setupCompanion } from './companionIpc'
import { fontFaceRules, setCompanionFonts } from './companionPage'
import { parseRateLimits, type PlanLimits } from '../shared/limits'
import { deskDone, parseDeskCommand, type DeskCommand } from '../shared/desk'
import { QuickPrompt, type QuickTarget } from './quickPrompt'
import { VibeLog } from './vibeLog'
import { UsagePing } from './usagePing'
import { SecondScreen } from './secondScreen'
import { SECOND_CHANNELS } from '../shared/secondScreen'
import { captureCard } from './vibeCapture'

if (process.env.VIBEDESK_USERDATA) app.setPath('userData', process.env.VIBEDESK_USERDATA)
installErrorLog(app.getPath('userData'))
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
protocol.registerSchemesAsPrivileged([
  { scheme: SCENE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: ADDON_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: MUSIC_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

let mainWindow: BrowserWindow | null = null
/** Zweiter Bildschirm (Beta) – ohne zweiten Monitor bleibt sein Fenster zu */
let secondScreen: SecondScreen | null = null
// Update-Fensterchen beim Start – nur in der installierten App (oder VIBEDESK_SPLASH=1 zum Ausprobieren)
let splash: SplashWindow | null = null
// Per Doppelklick geöffnete .vibeaddon-Datei, bis der Renderer sie abholt
let pendingAddon: string | null = addonPathFromArgv(process.argv)

// Nur eine Instanz: ein zweites "vibe" holt das bestehende Fenster nach vorne
// Ohne feste App-ID zeigt Windows keine Benachrichtigungen (im Installer setzt electron-builder dieselbe).
// Test- und Entwicklerinstanzen (electron.exe aus node_modules) bekommen eine eigene: Gibt es im Startmenü eine
// Verknüpfung auf electron.exe mit der ID der App, zeigt Windows deren Meldungen sonst unter „Electron“ statt „VibeDesk“
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'dev.vibedesk.app' : 'dev.vibedesk.app.dev')

// Eine zweite Instanz darf nichts starten – sie würde endpoint.json mit ihrem Port überschreiben und Hooks/Gehirn kappen
const primary = app.requestSingleInstanceLock()
if (!primary) app.exit(0)
app.on('second-instance', (_e, argv) => {
  const addon = addonPathFromArgv(argv)
  if (addon) {
    if (mainWindow) send('addon:open', addon)
    else pendingAddon = addon
  }
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    frame: false,
    fullscreen: !process.env.VIBEDESK_WINDOWED,
    width: 1440,
    height: 900,
    backgroundColor: '#07090d',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      webviewTag: true
    }
  })
  // Mit Update-Fensterchen entscheidet das Gate, wann das Hauptfenster erscheint
  if (!splash) win.once('ready-to-show', () => win.show())
  // Externe Links nie im App-Fenster öffnen
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // Das Hauptfenster navigiert nie weg – sonst bekäme eine hineingezogene Seite oder ein Link das Preload samt window.api
  const page = (u: string): string => u.replace(/[?#].*$/, '')
  const stay = (ev: Electron.Event, url: string): void => {
    // Neuladen der eigenen Seite (Sprachwechsel, Strg+R) ist erlaubt
    if (page(url) === page(win.webContents.getURL())) return
    ev.preventDefault()
    if (/^https?:/.test(url)) shell.openExternal(url)
  }
  win.webContents.on('will-navigate', stay)
  // Lebende Szenen bleiben in ihrem Rahmen: Ein (auch fremdes) Szenen-Skript darf sein iframe nicht auf eine
  // Webseite umleiten – sonst könnte es Daten in der Adresse hinausschicken. Gilt auch für Rahmen darin.
  const livingFrames = new Set<number>()
  win.webContents.on('will-frame-navigate', (ev) => {
    const f = ev.frame
    if (ev.isMainFrame || !f) return
    let top = f
    while (top.parent?.parent) top = top.parent
    if (top.frameTreeNodeId === f.frameTreeNodeId && isSandboxFrameUrl(ev.url)) livingFrames.add(f.frameTreeNodeId)
    else if (livingFrames.has(top.frameTreeNodeId)) ev.preventDefault()
  })
  // Abgestürzter Renderer: neu laden statt leeres Vollbild – die Sessions in Main laufen weiter und werden wieder angehängt
  win.webContents.on('render-process-gone', (_e, d) => {
    logError('Renderer', d.reason)
    if (d.reason !== 'clean-exit' && !win.isDestroyed()) win.reload()
  })
  win.on('unresponsive', () => logError('Renderer', 'reagiert nicht'))
  win.webContents.on('will-redirect', stay)
  loadRenderer(win)
  return win
}

/** derselbe Renderer – das Zweitfenster bekommt #second und zeigt dann nur die herübergeholten Werkzeug-Fenster */
function loadRenderer(win: BrowserWindow, hash?: string): void {
  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'] + (hash ? '#' + hash : ''))
  else win.loadFile(join(__dirname, '../renderer/index.html'), hash ? { hash } : undefined)
}

const send = (ch: string, ...args: unknown[]): void => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(ch, ...args)
  if (SECOND_CHANNELS.has(ch)) secondScreen?.toSecond(ch, ...args)
}

let gate: ReturnType<typeof createSplashGate> | null = null
let tray: TrayService | null = null
/** echtes Beenden (Tray-Menü, Update) – sonst versteckt Schließen das Fenster, wenn so eingestellt */
let quitting = false
app.on('before-quit', () => {
  quitting = true
  tray?.stop()
})

app.whenReady().then(async () => {
  if (!primary) return
  Menu.setApplicationMenu(null)
  // Sprache vor dem ersten sichtbaren Fenster festlegen – auch das Update-Fensterchen spricht sie
  const userData = app.getPath('userData')
  // Rust-Brücke statt node + JS-Skripten (native/README.md). Bis sie bereitsteht, starten Sessions über den JS-Weg.
  let bridge: NativeBridge | null = null
  const bridgeSource = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'bin', BRIDGE_FILE)
  const bridgeReady = prepareBridge(bridgeSource, join(userData, 'bin')).then((b) => (bridge = b))
  // Claude-Code-Version gleich mit ermitteln (~110 ms): ab 2.1.139 laufen Hooks ohne Shell. Höchstens 3 s darauf warten.
  const versionKnown = process.env.VIBEDESK_CLAUDE_CMD ? Promise.resolve() : Promise.race([claudeVersion(), new Promise((r) => setTimeout(r, 3000))])
  const settings = new SettingsStore(join(userData, 'settings.json'), DEFAULT_SETTINGS(app.getPath('documents')))
  // Terminal-Host (Rust, Planke 3): Sessions überleben Updates und Abstürze. Vorerst nur mit ptyHost: 'native' bzw.
  // VIBEDESK_PTY=native; startet der Host nicht oder bricht er weg, laufen Terminals wie bisher über node-pty.
  const nodeSpawn: SpawnFn = (file, args, o) => pty.spawn(file, args, { name: 'xterm-256color', cwd: o.cwd, env: o.env, cols: o.cols, rows: o.rows })
  let ptyHost: PtyHost | null = null
  const ptyStarted = ptyMode(process.env.VIBEDESK_PTY, settings.get().ptyHost)
  const ptyHostReady =
    ptyStarted === 'native'
      ? PtyHost.open({
          source: join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'bin', PTYD_FILE),
          binDir: join(userData, 'bin'),
          portFile: join(userData, 'ptyd.json'),
          logFile: join(userData, 'ptyd.log'),
          client: `VibeDesk ${app.getVersion()}`,
          nodeSpawn,
          log: (msg, e) => logError('Terminal-Host', e ? `${msg}: ${e instanceof Error ? e.message : String(e)}` : msg)
        }).then((h) => (ptyHost = h))
      : Promise.resolve(null)
  // Modus node-pty, aber ein Host aus einem früheren Beta-Lauf lebt noch: aufräumen, damit er nicht unsichtbar weiterläuft.
  // Der Host tut das nur, wenn kein Client an ihm hängt – die Sessions einer laufenden VibeDesk-Instanz bleiben unberührt.
  if (ptyStarted === 'node') {
    void cleanupOrphanHost(join(userData, 'ptyd.json'), `VibeDesk ${app.getVersion()}`)
      .then((r) => {
        if (r === 'cleaned') logError('Terminal-Host', 'übrig gebliebener Host beendet (Modus node-pty)')
      })
      .catch(() => {})
  }
  const spawnPty: SpawnFn = (file, args, o) => (ptyHost ? ptyHost.spawn(file, args, o) : nodeSpawn(file, args, o))
  /** Update-Neustart oder normales Beenden – entscheidet, ob Sessions im Host weiterlaufen (sessionsSurviveQuit) */
  let quitReason: QuitReason = 'quit'
  const keepPty = (): ((p: PtyLike) => boolean) | undefined => (ptyHost && sessionsSurviveQuit(quitReason) ? (p) => !!ptyHost?.owns(p) : undefined)
  let adopted: Promise<Map<string, HostPty>> = Promise.resolve(new Map())
  setLang(resolveLang(settings.get().language, app.getLocale()))
  if (app.isPackaged || process.env.VIBEDESK_SPLASH) splash = new SplashWindow()
  if (app.isPackaged) registerRunAlias(process.execPath)
  ipcMain.handle('app:claudeInstalled', () => !!process.env.VIBEDESK_CLAUDE_CMD || claudeOnPath())
  // Mit der Rust-Brücke braucht VibeDesk kein Node.js auf dem System
  ipcMain.handle('setup:check', async () => ({ ...(await checkTools()), bridge: bridgeRunsHooks(await bridgeReady) }))
  ipcMain.handle('setup:install', (_e, tool: string) => {
    if (tool !== 'node' && tool !== 'claude') return false
    return installTool(tool, (line) => send('setup:log', tool, line))
  })
  ipcMain.on('setup:openDownload', (_e, tool: string) => shell.openExternal(tool === 'node' ? NODE_DOWNLOAD_URL : CLAUDE_DOCS_URL))
  ipcMain.handle('app:claudeVersion', () => claudeVersion())
  registerErrorIpc(claudeVersion)
  const projects = new ProjectStore(
    join(userData, 'projects.json'),
    () => process.env.VIBEDESK_PROJECTS_DIR || settings.get().projectsDir,
    (p) => shell.trashItem(p)
  )
  secondScreen = new SecondScreen({
    main: () => mainWindow,
    settings,
    preload: join(__dirname, '../preload/index.js'),
    load: (w) => loadRenderer(w, 'second')
  })
  secondScreen.register()
  registerCoreIpc({ win: () => mainWindow, projects, settings, peers: () => [mainWindow, secondScreen?.window() ?? null] })
  const scenesDir = join(userData, 'scenes')
  const living = new LivingStore(join(userData, 'living'), app.isPackaged ? join(process.resourcesPath, 'living-runtime.js') : join(app.getAppPath(), 'resources', 'living-runtime.js'))
  const res = (f: string): string => (app.isPackaged ? join(process.resourcesPath, f) : join(app.getAppPath(), 'resources', f))
  const apps = new AppStore(join(userData, 'apps'), res('app-runtime.js'), res('app-runtime.css'))
  // vd.store schreibt gebündelt – beim Beenden nichts verlieren
  app.on('will-quit', () => apps.flush())
  // Handy-Begleiter: dieselben eingebetteten Schriften wie die Werkzeug-Fenster
  try {
    setCompanionFonts(fontFaceRules(fs.readFileSync(res('app-runtime.css'), 'utf8')))
  } catch {
    // ohne Schriften fällt die Seite auf die Systemschrift zurück
  }
  protocol.handle(SCENE_SCHEME, async (req) => {
    // lebende Szene: Seite, Laufzeit, Skript und Bild – mit eigener, strenger CSP
    const host = new URL(req.url).host
    if (host === 'living' || host === 'living-preview') return living.serve(req.url)
    // Werkzeug-Fenster von Claude – ebenso abgeschottet
    if (host === 'app') return apps.serve(req.url)
    const f = sceneFile(scenesDir, req.url)
    if (!f) return new Response('not found', { status: 404 })
    const res = await net.fetch(pathToFileURL(f).toString())
    return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'image/*', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' } })
  })
  registerSceneIpc(scenesDir)

  // eigene Musik: nur Audiodateien im gewählten Ordner, mit Range für Springen im Titel
  const musicDir = (): string => settings.get().localMusic?.dir ?? ''
  protocol.handle(MUSIC_SCHEME, (req) => {
    const f = musicFile(musicDir(), req.url)
    if (!f) return new Response('not found', { status: 404 })
    try {
      return serveMusic(f, req.headers.get('range'))
    } catch {
      return new Response('not found', { status: 404 })
    }
  })
  registerMusicIpc(musicDir)

  const addons = new AddonStore(join(userData, 'addons'))
  protocol.handle(ADDON_SCHEME, (req) => {
    const f = addons.assetFile(req.url)
    if (!f || !fs.existsSync(f)) return new Response('not found', { status: 404 })
    const data = fs.readFileSync(f)
    const type = sniffAsset(data)?.mime ?? 'application/octet-stream'
    return new Response(data, { headers: { 'content-type': type, 'access-control-allow-origin': '*' } })
  })
  registerAddonIpc(addons, () => mainWindow, () => {
    const p = pendingAddon
    pendingAddon = null
    return p
  })

  const token = randomBytes(24).toString('hex')
  const statsHistory = new StatsHistory(join(userData, 'stats.json'))
  // Budget pro Projekt: Verbrauch je Session dem Projekt zuschreiben, bei 75 %/100 % Bescheid geben
  const budget = new BudgetService({
    file: join(userData, 'budget.json'),
    budgets: () => settings.get().budgets ?? {},
    alert: (a) => send('budget:alert', a),
    changed: (list) => send('budget:usage', list),
    today: () => localDate(Date.now())
  })
  const stats = new StatsService({
    history: statsHistory,
    emit: (s) => send('stats:update', s),
    spent: (sessionId, tokens, cost) => {
      const p = sessions.list().find((x) => x.id === sessionId)?.projectId
      if (p) budget.add(p, tokens, cost)
    }
  })
  const setBudget = (projectId: unknown, raw: unknown): ReturnType<typeof budget.all> => {
    if (typeof projectId !== 'string' || !projectId) return budget.all()
    const next = { ...(settings.get().budgets ?? {}) }
    const b = cleanBudget(raw)
    if (b) next[projectId] = b
    else delete next[projectId]
    settings.set({ budgets: next })
    budget.reset(projectId)
    return budget.all()
  }
  ipcMain.handle('budget:all', () => budget.all())
  ipcMain.handle('budget:set', (_e, projectId: unknown, raw: unknown) => setBudget(projectId, raw))
  ipcMain.handle('stats:history', () => statsHistory.lastDays(30, localDate(Date.now())))
  // Energiesparen: Akku/Netz an den Renderer melden (Regen-Hintergrund drosselt im Akkubetrieb)
  ipcMain.handle('power:onBattery', () => powerMonitor.isOnBatteryPower())
  powerMonitor.on('on-battery', () => send('power:battery', true))
  powerMonitor.on('on-ac', () => send('power:battery', false))
  // Wochenrückblick „Vibe Wrapped“
  const vibe = new VibeLog(join(userData, 'vibe.json'))
  // Sessions aus einem früheren App-Start (z. B. vor einem Update) – der Inspector zeigt sie weiter an
  const externals = new ExternalSessions({
    known: (sid) => sessions.list().some((s) => s.id === sid),
    projectOfDir: (dir) => projectOfDir(projects.list(), dir),
    added: (info) => send('session:external', info),
    ended: (sid) => send('session:externalEnd', sid)
  })
  ipcMain.handle('sessions:externals', () => externals.list())
  const sessionInfo = (sid: string): SessionInfo | undefined => sessions.list().find((s) => s.id === sid) ?? externals.get(sid)
  const projectNameOf = (sid: string): string | undefined => {
    const info = sessionInfo(sid)
    return info ? projects.get(info.projectId)?.name : undefined
  }
  ipcMain.handle('vibe:week', () => {
    const w = vibe.week()
    return { ...w, learned: brain.learnedSince(new Date(w.from + 'T00:00:00').getTime()) }
  })
  ipcMain.on('vibe:focusDone', () => vibe.focusDone())
  ipcMain.handle('vibe:capture', (_e, r: unknown) => captureCard(mainWindow, r, process.env.VIBEDESK_PICTURES_DIR || app.getPath('pictures')))
  app.on('before-quit', () => {
    // ein Fehler hier darf das übrige Aufräumen (Sessions, Gehirn, Server) nicht abbrechen
    try {
      vibe.flush()
    } catch (e) {
      logError('vibe.flush', e)
    }
  })
  // Weiter nach dem Limit: Schläft der PC, kann VibeDesk um 1:30 nicht „mach weiter“ schicken (live gesehen am 26.10.)
  let resumeBlock: number | null = null
  ipcMain.on('app:keepAwake', (_e, on: unknown) => {
    if (on === true && resumeBlock === null) resumeBlock = powerSaveBlocker.start('prevent-app-suspension')
    if (on !== true && resumeBlock !== null) {
      powerSaveBlocker.stop(resumeBlock)
      resumeBlock = null
    }
  })
  // Diktieren: Windows-Spracheingabe (Win+H) öffnen – sie schreibt in das Feld, das gerade den Fokus hat (Claudes Eingabe)
  ipcMain.handle('app:dictate', () => openDictation())
  ipcMain.on('app:openExternal', (_e, url: string) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
  })
  const brain = new BrainService({
    activityDir: join(userData, 'brain'),
    meDir: join(userData, 'me'),
    project: (id) => projects.get(id),
    projectOfSession: (sid) => {
      const info = sessionInfo(sid)
      return info ? projects.get(info.projectId) : undefined
    },
    projectOfDir: (dir) => projectOfDir(projects.list(), dir),
    enabled: () => settings.get().brainOn,
    emit: (ch, payload) => send(ch, payload)
  })
  registerBrainIpc(brain)
  registerSpotifyIpc(new SpotifyService(join(userData, 'spotify.json')))
  const gitService = new GitService({ claudeCmd: () => process.env.VIBEDESK_CLAUDE_CMD || 'claude', trash: (p) => shell.trashItem(p) })
  registerGitIpc(gitService, projects, () => mainWindow)
  registerMergeIpc(
    new MergeService({ tmpDir: join(app.getPath('temp'), 'vibedesk', 'merge'), claudeCmd: () => process.env.VIBEDESK_CLAUDE_CMD || 'claude' }),
    gitService,
    projects,
    settings,
    () => mainWindow
  )
  // Freigaben: Karte in VibeDesk und Handy-Begleiter beantworten, was Claude sonst im Terminal fragt
  const broker = new PermissionBroker({
    enabled: () => settings.get().approvalsOn,
    emit: (list) => {
      send('permissions:list', list)
      tray?.setAsks(list)
      companion.hub.touch()
    }
  })
  const companion = setupCompanion({
    settings,
    broker,
    send,
    claudeCmd: () => process.env.VIBEDESK_CLAUDE_CMD || 'claude',
    // sessions entsteht weiter unten – aufgerufen wird erst, wenn das Handy eine Taste schickt
    writeSession: (id, data) => sessions.write(id, data),
    tmpDir: join(app.getPath('temp'), 'vibedesk', 'companion'),
    // Claude Code legt Transkripte unter CLAUDE_CONFIG_DIR bzw. ~/.claude ab – nur dort darf gelesen werden
    transcriptsDir: join(process.env.CLAUDE_CONFIG_DIR || join(os.homedir(), '.claude'), 'projects'),
    devicesFile: join(userData, 'companion.json')
  })
  /** VibeDesk als MCP: desk_*-Werkzeuge steuern den Desktop (ausgeführt im Renderer) */
  const customImageFile = (): string | null => {
    const sc = settings.get().scene
    if (!sc.startsWith('custom:')) return null
    const f = sceneFile(scenesDir, sc.slice(7))
    return f && fs.existsSync(f) ? f : null
  }
  const appTool = createAppTools({ store: apps, send, win: () => mainWindow, brainNotes: (id) => brain.notesFor(id) })
  const livingTool = createLivingTools({ store: living, send, scene: () => settings.get().scene, currentImageFile: customImageFile, win: () => mainWindow })
  const sessionTool = createDeskSessionTools({
    sessions: () => sessions.list(),
    states: () => tray?.list() ?? [],
    projectName: (id) => projects.get(id)?.name ?? id,
    prompt: (id, text, from, handoff) => send('desk:sessionPrompt', id, text, from, handoff),
    days: (n) => statsHistory.lastDays(n, localDate(Date.now())),
    limits: () => planLimits,
    budgets: () => budget.all(),
    setBudget,
    notify: (title, body) => send('desk:command', { cmd: 'notify', title, body } satisfies DeskCommand)
  })
  const deskTool = async (tool: string, args: Record<string, unknown>, sid: string): Promise<BrainResult> => {
    const lt = await livingTool(tool, args)
    if (lt) return lt
    const at = await appTool(tool, args, sid)
    if (at) return at
    const st = sessionTool(tool, args, sid)
    if (st) return st
    if (tool === 'desk_state') {
      const s = settings.get()
      const names = sessions.list().map((x) => x.name)
      const img = customImageFile()
      const livingList = living.list()
      return {
        text: [
          `Aufbau: ${s.layout}`,
          `Szene: ${s.scene} · Regen ${Math.round(s.rainIntensity * 100)} % · Unschärfe ${Math.round(s.blur * 100)} %`,
          ...(img ? [`Eigenes Hintergrundbild (zum Ansehen lesen; für desk_scene_create image: "current"): ${img}`] : []),
          `Lebende Szenen: ${livingList.length ? livingList.map((x) => `${x.id} („${x.name}“)`).join(', ') : 'keine'}`,
          `${s.musicPlayer === 'local' ? 'Eigene Musik' : 'Lofi-Radio'}: ${s.musicOn ? `an (${Math.round(s.musicVolume * 100)} %)` : 'aus'} · Regengeräusch: ${s.rainSoundOn ? 'an' : 'aus'}`,
          `Terminal-Farbschema: ${s.terminal?.theme ?? 'scene'}${s.customTheme ? ` (eigenes vorhanden: „${s.customTheme.name}“)` : ''}`,
          `Sessions: ${names.length ? names.join(', ') : 'keine'}`
        ].join('\n')
      }
    }
    const c = parseDeskCommand(tool, args)
    if ('error' in c) return { text: c.error, isError: true }
    send('desk:command', c)
    return { text: deskDone(c) }
  }

  /** zuletzt gemeldete Abo-Limits (für ein neu geladenes Fenster) */
  let planLimits: PlanLimits | null = null
  ipcMain.handle('limits:get', () => planLimits)
  const hookServer = new HookServer(
    token,
    (e) => {
      // Statuszeile: nur die Abo-Limits, kein echtes Hook-Ereignis
      if (e.name === 'StatusLine') {
        const l = parseRateLimits(e.payload.rate_limits)
        if (l) {
          planLimits = l
          send('limits:update', l)
        }
        return
      }
      // Gehirn-Autopflege: Claude macht nach diesem Stop noch kurz weiter – für Anzeige und Handy ist die Runde nicht fertig
      externals.observe(e)
      const tend = e.name === 'Stop' ? brain.stopOutput(e) : undefined
      const shown = tend ? { ...e, name: 'BrainTend' } : e
      send('hook:event', shown)
      stats.onHook(e)
      vibe.record(e, projectNameOf(e.sessionId))
      brain.onHook(e)
      broker.onHook(e)
      companion.hub.onHook(shown)
      if (tend) return tend
      if (e.name === 'SessionStart') return brain.sessionStartOutput(e.sessionId)
    },
    (sid, tool, args, cwd) => (tool.startsWith('desk_') ? deskTool(tool, args, sid) : brain.tool(sid, tool, args, cwd)),
    (e) => broker.ask(e.sessionId, e.payload)
  )
  const port = await hookServer.start()
  // Laufende Sessions überleben einen Neustart der App (Update) – über diese Datei finden sie die neue wieder
  const endpointFile = join(userData, 'endpoint.json')
  writeJsonAtomic(endpointFile, { port, token })
  const resource = (f: string): string => (app.isPackaged ? join(process.resourcesPath, f) : join(app.getAppPath(), 'resources', f))
  const forwarderPath = resource('hook-forwarder.js')
  const sessions = new SessionManager({
    spawn: spawnPty,
    tmpDir: join(app.getPath('temp'), 'vibedesk'),
    nodeExe: 'node',
    forwarderPath,
    port: () => port,
    token,
    maxSessions: () => settings.get().maxSessions,
    brain: { mcpPath: resource('brain-mcp.js'), enabled: () => settings.get().brainOn },
    statusLine: { path: resource('statusline.js'), configDir: process.env.CLAUDE_CONFIG_DIR || join(os.homedir(), '.claude') },
    endpointFile,
    native: () => bridge,
    claudeVersion: () => claudeVersions.known()
  })
  registerDiagnosticsIpc({
    claudeVersion,
    gitTools: () => gitService.tools(),
    hooks: () => hookServer.stats(),
    bridge: () => bridge?.version ?? null,
    sessions: () => sessions.list().length,
    terminal: () => ({ started: ptyStarted, running: ptyHost?.connection ? 'native' : 'node' }),
    settings: () => settings.get()
  })
  const output = new OutputBatcher((id, d) => send('session:data', id, d))
  sessions.on('data', (id, d) => output.push(id, d))
  // Gemini CLI / Codex: Status aus dem Ausgabestrom
  sessions.on('activity', (id, status) => send('session:activity', id, status))
  sessions.on('exit', (id, code) => {
    output.flush(id)
    stats.flush(id)
    stats.remove(id)
    broker.dropSession(id)
    send('session:exit', id, code)
  })
  const claudeProjectsDir = join(process.env.CLAUDE_CONFIG_DIR || join(os.homedir(), '.claude'), 'projects')
  // Sessions starten erst nach dem Probelauf der Brücke (wenige ms) und der Versionsabfrage – sonst bekäme die erste Session den JS-Weg bzw. die Shell-Form
  registerSessionIpc({ sessions, projects, claudeProjectsDir, ready: Promise.all([bridgeReady, versionKnown]), restored: () => adopted })
  registerWrapUpIpc({ sessions, git: gitService, claudeProjectsDir })
  // Eigene Shells neben Claude – gleiche Bündelung der Ausgabe, eigene Kanäle
  const shells = new ShellManager({ spawn: spawnPty, kind: () => settings.get().terminal.shell })
  const shellOutput = new OutputBatcher((id, d) => send('shell:data', id, d))
  shells.on('data', (id, d) => shellOutput.push(id, d))
  shells.on('exit', (id, code) => {
    shellOutput.flush(id)
    send('shell:exit', id, code)
  })
  // Nach einem Update oder Absturz: Sessions und Shells, die im Terminal-Host weiterliefen, wieder übernehmen.
  // Ihr Replay holt das Fenster ab, sobald es ihr Terminal angelegt hat.
  adopted = ptyHostReady.then((h) => (h ? adoptOrphans(h, { session: (i, p) => sessions.adopt(i, p), shell: (i, p) => shells.adopt(i, p) }) : new Map<string, HostPty>()))
  const takeReplay = async (id: unknown): Promise<ReturnType<HostPty['takeReplay']>> => {
    const held = await adopted
    const p = typeof id === 'string' ? held.get(id) : undefined
    if (!p) return null
    held.delete(id as string)
    return p.takeReplay()
  }
  ipcMain.handle('sessions:replay', (_e, id: unknown) => takeReplay(id))
  ipcMain.handle('shells:replay', (_e, id: unknown) => takeReplay(id))
  registerTerminalIpc({ shells, projects, pasteDir: join(app.getPath('temp'), 'vibedesk', 'paste'), restored: () => adopted })
  app.on('before-quit', () => shells.stopAll(keepPty()))
  const skills = new SkillStore(
    process.env.VIBEDESK_SKILLS_DIR || join(os.homedir(), '.claude', 'skills'),
    (id) => {
      const p = projects.get(id)
      return p ? join(p.path, '.claude', 'skills') : undefined
    },
    (p) => shell.trashItem(p)
  )
  registerSkillIpc({ skills, projects })
  registerNotesIpc(new NotesStore(join(userData, 'notes')))
  const fileWatcher = new FileWatcher((c) => send('files:change', c))
  registerFileIpc(new FileService(() => projects.list().filter((p) => !p.missing).map((p) => p.path)), fileWatcher)
  app.on('before-quit', () => fileWatcher.closeAll())

  // Schnell-Prompt von überall (Strg+Alt+Leertaste)
  const quick = new QuickPrompt((text, sessionId) => send('quick:prompt', text, sessionId))
  ipcMain.handle('quick:configure', (_e, enabled: unknown) => quick.configure(enabled === true))
  ipcMain.on('quick:targets', (_e, list: unknown) => {
    if (!Array.isArray(list)) return
    quick.setTargets(
      list
        .filter((x): x is QuickTarget => !!x && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.status === 'string')
        .map((x) => ({ id: x.id.slice(0, 80), name: x.name.slice(0, 80), status: x.status.slice(0, 20) }))
    )
  })
  ipcMain.on('quick:open', () => quick.toggle())
  app.on('will-quit', () => quick.dispose())

  let discordStatus: DiscordStatus = { state: 'off' }
  const discord = new DiscordRpc(
    (st) => {
      discordStatus = st
      send('discord:status', st)
    },
    { log: (msg) => logError('Discord', msg) }
  )
  ipcMain.on('discord:configure', (_e, enabled: boolean, clientId: string) => discord.configure(enabled, clientId))
  ipcMain.on('discord:setActivity', (_e, a) => discord.setActivity(a))
  ipcMain.handle('discord:status', () => discordStatus)
  ipcMain.handle('discord:running', () => discordRunning())
  ipcMain.handle('discord:appInfo', (_e, clientId: string) => fetchAppInfo(clientId))
  // „weg“ = VibeDesk nicht im Vordergrund oder 2 Minuten keine Eingabe
  const away = (): boolean => (!mainWindow?.isFocused() && !secondScreen?.window()?.isFocused()) || powerMonitor.getSystemIdleTime() >= 120
  ipcMain.handle('discord:webhook', async (_e, kind: WebhookKind, body: unknown) => {
    const hook = settings.get().discordHook
    if (!shouldSend(kind, hook, away)) return { ok: false, skipped: true }
    return postWebhook(hook.url, body)
  })
  const dc = settings.get().discord
  discord.configure(dc.enabled, dc.clientId)
  app.on('before-quit', () => discord.shutdown())
  app.on('before-quit', () => {
    broker.dropAll()
    void companion.stop()
    brain.flushAll()
    // Update: Sessions im Terminal-Host nur loslassen, sie laufen weiter; sonst enden sie samt Host wie bisher
    sessions.stopAll(keepPty())
    ptyHost?.quit(quitReason)
    hookServer.stop()
  })
  // Streamer-Modus: OBS-Overlay (nur localhost) + Benutzername fürs Schwärzen von Pfaden
  const overlay = new OverlayServer(() => settings.get().streamer.overlayToken)
  ipcMain.handle('streamer:configure', async (_e, enabled: boolean, port: number) => {
    if (!enabled) {
      await overlay.stop()
      return overlay.status
    }
    const p = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 17345
    return overlay.start(p)
  })
  ipcMain.on('streamer:push', (_e, state: unknown) => overlay.push(state))
  ipcMain.handle('streamer:user', () => basename(os.homedir()))
  app.on('before-quit', () => void overlay.stop())

  // anonym mitzählen – tut nichts, solange der User nicht zugestimmt hat
  new UsagePing(settings, app.getVersion()).start()

  const bridgeScript = resource('update-splash.ps1')
  setupUpdater(
    (s) => {
      send('update:status', s)
      if (splash?.open) splash.set(splashView(s))
      gate?.feed(s)
    },
    {
      checkNow: !!splash,
      auto: () => settings.get().autoUpdate !== false,
      beforeInstall: async (version) => {
        // Neustart fürs Update: Sessions im Terminal-Host laufen weiter, die neue Fassung hängt sich wieder an
        quitReason = 'update'
        // Fensterchen zeigen, Brücke für die Installer-Pause starten, dann erst beenden
        if (!splash?.open) splash = new SplashWindow()
        splash.set({ text: version ? t('Installiere Update {version} …', { version }) : t('Installiere Update …'), percent: null })
        // erst beenden, wenn das Brücken-Fensterchen steht – sonst gibt es eine Lücke ohne Fenster
        await showInstallBridge(bridgeScript, version)
      }
    }
  )
  mainWindow = createWindow()
  // Tray: Stand aller Sessions im Infobereich; Schließen kann VibeDesk dorthin verstecken
  const showMain = (sessionId?: string): void => {
    const w = mainWindow
    if (!w || w.isDestroyed()) return
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
    if (sessionId) send('tray:focus', sessionId)
  }
  tray = new TrayService({
    iconFile: app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'resources', 'icon.png'),
    win: () => mainWindow,
    show: showMain,
    answer: (id, decision) => broker.answer(id, decision),
    quit: () => app.quit()
  })
  ipcMain.on('tray:sessions', (_e, list: unknown) => {
    if (!tray) return
    if (settings.get().trayOn === false) tray.stop()
    else tray.start()
    tray.setSessions(list)
  })
  mainWindow.on('close', (e) => {
    if (quitting || !settings.get().trayOnClose || settings.get().trayOn === false) return
    e.preventDefault()
    mainWindow?.hide()
  })
  // Zweiter Bildschirm folgt dem Hauptfenster: erscheint mit ihm, versteckt sich mit ihm, geht mit ihm zu
  mainWindow.once('show', () => secondScreen?.restore())
  mainWindow.on('hide', () => secondScreen?.hide())
  mainWindow.on('show', () => secondScreen?.show())
  mainWindow.on('closed', () => secondScreen?.shutdown())
  if (splash) {
    const win = mainWindow
    let ready = false
    let released = false
    const reveal = (): void => {
      if (!ready || !released || win.isDestroyed()) return
      win.show()
      splash?.close()
    }
    win.once('ready-to-show', () => {
      ready = true
      reveal()
    })
    gate = createSplashGate(() => {
      released = true
      reveal()
    })
  }
}).catch((e) => {
  // Startfehler nie als unsichtbar hängende App enden lassen
  logError('Start', e)
  dialog.showErrorBox(t('VibeDesk konnte nicht starten'), `${e instanceof Error ? e.message : String(e)}\n\n${t('Details stehen in {file}', { file: errorLogFile() })}`)
  app.exit(1)
})

// Seiten in der Vorschau bekommen keine Kamera, kein Mikrofon, keinen Standort usw. – nur Vollbild und Zwischenablage-Schreiben
const PREVIEW_ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write'])
app.whenReady().then(() => {
  const preview = session.fromPartition('persist:vibedesk-preview')
  preview.setPermissionRequestHandler((_wc, permission, cb) => cb(PREVIEW_ALLOWED.has(permission)))
  preview.setPermissionCheckHandler((_wc, permission) => PREVIEW_ALLOWED.has(permission))
})

// Vorschau-Webviews absichern: kein Node, keine Preloads, Popups im System-Browser, nur http(s)
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (_ev, prefs, params) => {
    delete (prefs as { preload?: string }).preload
    prefs.nodeIntegration = false
    prefs.contextIsolation = true
    if (!/^https?:/.test(params.src)) _ev.preventDefault()
  })
  if (contents.getType() !== 'webview') return
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (ev, url) => {
    if (!/^https?:/.test(url)) ev.preventDefault()
  })
})

app.on('window-all-closed', () => app.quit())
