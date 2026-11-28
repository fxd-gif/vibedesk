//! Der Server: nimmt Verbindungen auf 127.0.0.1 an, hält die Sessions in ConPTYs und reicht Ein- und Ausgabe durch.
//!
//! Immer nur ein Client (die laufende App). Meldet sich ein neuer mit dem richtigen Token, übernimmt er: Der alte
//! wird getrennt, die Sessions laufen weiter und schreiben in ihre Ringpuffer, bis der neue sie wieder anhängt
//! (ATTACH, mit Replay). Ohne Client und ohne laufende Session endet der Host nach `idle` von selbst.
//!
//! Threads: einer nimmt Verbindungen an, je Client einer liest Befehle und einer schreibt Rahmen, je Session einer
//! liest die Ausgabe, einer schreibt die Eingabe und einer wartet auf das Ende des Prozesses.

use crate::conpty::{self, Pty};
use crate::proto;
use crate::ring::Ring;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, SyncSender, channel, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// so viele Rahmen dürfen auf einen langsamen Client warten, dann wartet die Ausgabe der Session (wie ein Terminal)
const CLIENT_QUEUE: usize = 256;
const READ_CHUNK: usize = 64 * 1024;
const DEFAULT_RING: usize = 1 << 20;
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// Nach dem Ende des Prozesses zeichnet conhost noch das letzte Bild – so lange Ruhe abwarten, höchstens `DRAIN_MAX`
const QUIET: Duration = Duration::from_millis(60);
const DRAIN_MAX: Duration = Duration::from_secs(1);
/// Beendete Sessions ohne Client bleiben so lange abholbar (Replay + Exit-Code), dann vergisst sie der Host
const KEEP_EXITED: Duration = Duration::from_secs(600);
const STACK: usize = 256 * 1024;

pub struct Config {
    pub port_file: PathBuf,
    pub idle: Duration,
    pub token: String,
    /// Kennung aus `--launch`: Daran erkennt die App den Host, den sie gerade gestartet hat
    pub launch: String,
}

struct Host {
    cfg: Config,
    sessions: Mutex<BTreeMap<u32, Arc<Session>>>,
    next_session: AtomicU32,
    client: Mutex<Option<Arc<Client>>>,
    next_client: AtomicU64,
}

struct Client {
    id: u64,
    tx: SyncSender<Vec<u8>>,
    stream: Arc<TcpStream>,
    /// false, sobald der Client getrennt oder übernommen ist – dann hängt ihm keine Session mehr an
    alive: AtomicBool,
}

impl Client {
    /// false: Der Client ist weg
    fn send(&self, frame: Vec<u8>) -> bool {
        self.alive() && self.tx.send(frame).is_ok()
    }

    fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
}

struct Session {
    id: u32,
    meta: String,
    started: u64,
    pty: Pty,
    input: Mutex<Option<Sender<Vec<u8>>>>,
    state: Mutex<State>,
}

struct State {
    ring: Ring,
    attached: Option<Arc<Client>>,
    cols: u16,
    rows: u16,
    last_output: Instant,
    /// Exit-Code, sobald der Prozess beendet und seine Ausgabe gelesen ist
    exit: Option<u32>,
    exited_at: Option<Instant>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn spawn_thread(name: &str, f: impl FnOnce() + Send + 'static) {
    let _ = thread::Builder::new().name(name.into()).stack_size(STACK).spawn(f);
}

pub fn run(cfg: Config) -> io::Result<()> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = listener.local_addr()?.port();
    write_port_file(&cfg, port)?;
    crate::log(&format!("bereit auf 127.0.0.1:{port}, pid {}", std::process::id()));
    let host = Arc::new(Host { cfg, sessions: Mutex::default(), next_session: AtomicU32::new(1), client: Mutex::default(), next_client: AtomicU64::new(1) });
    let h = host.clone();
    spawn_thread("watchdog", move || h.watchdog());
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let h = host.clone();
        spawn_thread("client", move || h.serve(stream));
    }
    Ok(())
}

/// Port-Datei: Port, Token und PID – darüber findet eine neu gestartete App den Host wieder
fn write_port_file(cfg: &Config, port: u16) -> io::Result<()> {
    let body = json!({ "port": port, "token": cfg.token, "pid": std::process::id(), "version": env!("CARGO_PKG_VERSION"), "protocol": proto::PROTOCOL, "launch": cfg.launch });
    let tmp = cfg.port_file.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, body.to_string())?;
    std::fs::rename(&tmp, &cfg.port_file)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Vergleich ohne frühen Ausstieg – die Laufzeit verrät nicht, wie viel vom Token stimmt
fn same_token(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Host {
    fn session(&self, id: u32) -> Option<Arc<Session>> {
        lock(&self.sessions).get(&id).cloned()
    }

    fn remove(&self, id: u32) {
        lock(&self.sessions).remove(&id);
    }

    fn live_sessions(&self) -> usize {
        lock(&self.sessions).values().filter(|s| lock(&s.state).exit.is_none()).count()
    }

    /// Ende des Hosts: Port-Datei nur löschen, wenn sie noch uns gehört (ein neuer Host könnte sie schon haben)
    fn exit(&self, why: &str) -> ! {
        crate::log(&format!("Ende: {why}"));
        let ours = std::fs::read_to_string(&self.cfg.port_file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .is_some_and(|v| v["pid"].as_u64() == Some(u64::from(std::process::id())));
        if ours {
            let _ = std::fs::remove_file(&self.cfg.port_file);
        }
        std::process::exit(0)
    }

    fn watchdog(self: Arc<Self>) {
        let mut idle_since: Option<Instant> = None;
        loop {
            thread::sleep(Duration::from_millis(200));
            // beendete Sessions, die niemand abgeholt hat, irgendwann vergessen
            lock(&self.sessions).retain(|_, s| lock(&s.state).exited_at.is_none_or(|t| t.elapsed() < KEEP_EXITED));
            if lock(&self.client).is_some() || self.live_sessions() > 0 {
                idle_since = None;
                continue;
            }
            if idle_since.get_or_insert_with(Instant::now).elapsed() >= self.cfg.idle {
                self.exit("ohne Client und ohne Sessions");
            }
        }
    }

    fn serve(self: Arc<Self>, stream: TcpStream) {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(HELLO_TIMEOUT));
        // ein Socket zum Lesen und Schreiben (&TcpStream kann beides): try_clone liefert unter Windows ein vererbbares
        // Handle – ein Kindprozess hielte damit die Verbindung offen, auch wenn wir sie schließen
        let stream = Arc::new(stream);
        let mut reader = BufReader::with_capacity(64 * 1024, &*stream);
        let hello = match proto::read_frame(&mut reader) {
            Ok(Some((proto::HELLO, p))) => serde_json::from_slice::<Value>(&p).unwrap_or_default(),
            _ => {
                let _ = stream.shutdown(Shutdown::Both);
                return;
            }
        };
        if !same_token(hello["token"].as_str().unwrap_or(""), &self.cfg.token) {
            crate::log("Verbindung mit falschem Token abgelehnt");
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }
        let _ = stream.set_read_timeout(None);
        let (tx, rx) = sync_channel::<Vec<u8>>(CLIENT_QUEUE);
        let client = Arc::new(Client { id: self.next_client.fetch_add(1, Ordering::Relaxed), tx, stream: stream.clone(), alive: AtomicBool::new(true) });
        let write_half = stream.clone();
        spawn_thread("client-write", move || write_frames(rx, &write_half));
        client.send(proto::json(proto::HELLO_OK, &json!({ "protocol": proto::PROTOCOL, "version": env!("CARGO_PKG_VERSION"), "pid": std::process::id(), "sessions": self.live_sessions() })));
        self.take_over(&client, hello["client"].as_str().unwrap_or("?"));
        loop {
            match proto::read_frame(&mut reader) {
                Ok(Some((kind, payload))) => {
                    if !self.handle(&client, kind, payload) {
                        break;
                    }
                }
                _ => break,
            }
        }
        self.client_gone(&client);
    }

    /// Der neue Client übernimmt: Der alte wird getrennt, seine Sessions laufen ohne Abnehmer weiter
    fn take_over(&self, client: &Arc<Client>, name: &str) {
        let old = lock(&self.client).replace(client.clone());
        crate::log(&format!("Client {} verbunden ({name}){}", client.id, if old.is_some() { ", übernimmt" } else { "" }));
        if let Some(old) = old {
            old.alive.store(false, Ordering::SeqCst);
            let _ = old.stream.shutdown(Shutdown::Both);
            self.detach_all(old.id);
        }
    }

    fn client_gone(&self, client: &Arc<Client>) {
        // erst als getrennt markieren, dann abhängen: Wer danach anhängen will, sieht alive == false
        client.alive.store(false, Ordering::SeqCst);
        {
            let mut cur = lock(&self.client);
            if cur.as_ref().is_some_and(|c| c.id == client.id) {
                *cur = None;
                crate::log(&format!("Client {} getrennt", client.id));
            }
        }
        self.detach_all(client.id);
        let _ = client.stream.shutdown(Shutdown::Both);
    }

    fn detach_all(&self, client: u64) {
        let sessions: Vec<_> = lock(&self.sessions).values().cloned().collect();
        for s in sessions {
            let mut st = lock(&s.state);
            if st.attached.as_ref().is_some_and(|c| c.id == client) {
                st.attached = None;
            }
        }
    }

    /// Ein Befehl des Clients; false beendet die Verbindung
    fn handle(self: &Arc<Self>, client: &Arc<Client>, kind: u8, p: Vec<u8>) -> bool {
        let id = proto::u32_at(&p, 0);
        match kind {
            proto::WRITE => {
                if let Some(s) = id.and_then(|id| self.session(id)) {
                    if let Some(tx) = lock(&s.input).as_ref() {
                        let _ = tx.send(p[4..].to_vec());
                    }
                }
            }
            proto::RESIZE => {
                if let (Some(s), Some(cols), Some(rows)) = (id.and_then(|id| self.session(id)), proto::u16_at(&p, 4), proto::u16_at(&p, 6)) {
                    if cols > 0 && rows > 0 && s.pty.resize(cols, rows) {
                        let mut st = lock(&s.state);
                        (st.cols, st.rows) = (cols, rows);
                    }
                }
            }
            proto::SPAWN => {
                let req = serde_json::from_slice::<Value>(&p).unwrap_or_default();
                let (h, c) = (self.clone(), client.clone());
                // eigener Thread: CreateProcess dauert einige ms, solange soll die Eingabe anderer Sessions nicht warten
                spawn_thread("spawn", move || h.spawn(&c, &req));
            }
            proto::ATTACH => {
                if let (Some(id), Some(from)) = (id, proto::u64_at(&p, 4)) {
                    self.attach(client, id, from);
                }
            }
            proto::DETACH => {
                if let Some(s) = id.and_then(|id| self.session(id)) {
                    let mut st = lock(&s.state);
                    if st.attached.as_ref().is_some_and(|c| c.id == client.id) {
                        st.attached = None;
                    }
                }
            }
            proto::KILL => {
                if let Some(s) = id.and_then(|id| self.session(id)) {
                    if lock(&s.state).exit.is_some() {
                        self.remove(s.id);
                    } else {
                        // die Prozessliste der Konsole kann kurz dauern
                        spawn_thread("kill", move || s.pty.kill());
                    }
                }
            }
            proto::LIST => {
                let req = serde_json::from_slice::<Value>(&p).unwrap_or_default();
                client.send(proto::json(proto::LISTED, &json!({ "req": req["req"], "sessions": self.list() })));
            }
            proto::SHUTDOWN => self.shutdown(client),
            _ => {
                crate::log(&format!("unbekannter Befehl 0x{kind:02X}"));
                return false;
            }
        }
        true
    }

    fn list(&self) -> Vec<Value> {
        let sessions: Vec<_> = lock(&self.sessions).values().cloned().collect();
        sessions
            .iter()
            .map(|s| {
                let st = lock(&s.state);
                json!({
                    "id": s.id, "pid": s.pty.pid, "meta": s.meta, "cols": st.cols, "rows": st.rows,
                    "alive": st.exit.is_none(), "exitCode": st.exit, "startedAt": s.started,
                    "bytes": st.ring.end(), "attached": st.attached.is_some(),
                })
            })
            .collect()
    }

    fn spawn(self: &Arc<Self>, client: &Arc<Client>, req: &Value) {
        let rq = req["req"].clone();
        let cmdline = req["cmdline"].as_str().unwrap_or("");
        let cwd = req["cwd"].as_str();
        let env: Vec<(String, String)> = req["env"].as_object().map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default();
        let dim = |k: &str, d: u16| req[k].as_u64().map_or(d, |v| v.clamp(1, 32767) as u16);
        let (cols, rows) = (dim("cols", 80), dim("rows", 24));
        let ring = req["ring"].as_u64().map_or(DEFAULT_RING, |v| (v as usize).clamp(4 * 1024, 64 << 20));
        let spawned = match conpty::spawn(cmdline, cwd, &env, cols, rows) {
            Ok(s) => s,
            Err(e) => {
                crate::log(&format!("Start fehlgeschlagen: {e}"));
                client.send(proto::json(proto::ERROR, &json!({ "req": rq, "message": e.to_string(), "code": e.raw_os_error() })));
                return;
            }
        };
        let id = self.next_session.fetch_add(1, Ordering::Relaxed);
        let (in_tx, in_rx) = channel::<Vec<u8>>();
        let s = Arc::new(Session {
            id,
            meta: req["meta"].as_str().unwrap_or("").to_string(),
            started: now_ms(),
            pty: spawned.pty,
            input: Mutex::new(Some(in_tx)),
            state: Mutex::new(State { ring: Ring::new(ring), attached: None, cols, rows, last_output: Instant::now(), exit: None, exited_at: None }),
        });
        lock(&self.sessions).insert(id, s.clone());
        crate::log(&format!("Session {id} gestartet (pid {})", s.pty.pid));
        attach_if_alive(&mut lock(&s.state), client);
        // Antwort vor der ersten Ausgabe: SPAWNED steht in der Schlange, bevor das Lesen beginnt
        client.send(proto::json(proto::SPAWNED, &json!({ "req": rq, "id": id, "pid": s.pty.pid })));
        let input = spawned.input;
        spawn_thread("input", move || write_input(in_rx, input));
        let (h, s2, output) = (self.clone(), s.clone(), spawned.output);
        let reader = thread::Builder::new().name("output".into()).stack_size(STACK).spawn(move || read_output(&s2, output));
        spawn_thread("wait", move || h.watch(&s, reader.ok()));
    }

    /// Auf das Ende des Prozesses warten, die letzte Ausgabe abholen, dann EXIT melden
    fn watch(&self, s: &Arc<Session>, reader: Option<thread::JoinHandle<()>>) {
        let code = s.pty.wait(None).unwrap_or(proto::UNKNOWN);
        let t0 = Instant::now();
        while lock(&s.state).last_output.elapsed() < QUIET && t0.elapsed() < DRAIN_MAX {
            thread::sleep(Duration::from_millis(15));
        }
        s.pty.close();
        if let Some(r) = reader {
            let _ = r.join();
        }
        *lock(&s.input) = None;
        crate::log(&format!("Session {} beendet (Code {code})", s.id));
        let client = {
            let mut st = lock(&s.state);
            st.exit = Some(code);
            st.exited_at = Some(Instant::now());
            st.attached.take()
        };
        // zugestellt → vergessen; sonst bleibt sie abholbar, bis ein Client sie anhängt oder beendet
        if client.is_some_and(|c| c.send(proto::exit(s.id, code))) {
            self.remove(s.id);
        }
    }

    /// Replay ab `from`, danach laufende Ausgabe. Unter dem Schloss der Session, damit nichts dazwischenrutscht.
    fn attach(&self, client: &Arc<Client>, id: u32, from: u64) {
        let Some(s) = self.session(id) else {
            // unbekannt = längst vorbei
            client.send(proto::exit(id, proto::UNKNOWN));
            return;
        };
        let mut st = lock(&s.state);
        let (offset, bytes) = st.ring.since(from);
        client.send(proto::output(proto::REPLAY, id, offset, &bytes));
        if let Some(code) = st.exit {
            drop(st);
            if client.send(proto::exit(id, code)) {
                self.remove(id);
            }
        } else {
            attach_if_alive(&mut st, client);
        }
    }

    /// Beim normalen Beenden von VibeDesk: alle Sessions beenden, dann endet der Host
    fn shutdown(&self, client: &Arc<Client>) -> ! {
        let sessions: Vec<_> = lock(&self.sessions).values().cloned().collect();
        crate::log(&format!("Shutdown mit {} Sessions", sessions.len()));
        for s in &sessions {
            s.pty.kill();
        }
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(2) && sessions.iter().any(|s| lock(&s.state).exit.is_none()) {
            thread::sleep(Duration::from_millis(20));
        }
        client.send(proto::frame(proto::BYE, &[]));
        // dem Schreib-Thread einen Moment für BYE lassen
        thread::sleep(Duration::from_millis(50));
        self.exit("Shutdown")
    }
}

/// Anhängen unter dem Schloss der Session – ein gerade getrennter Client bekäme sonst noch Ausgabe und Exit
fn attach_if_alive(st: &mut State, client: &Arc<Client>) {
    if client.alive() {
        st.attached = Some(client.clone());
    }
}

fn write_frames(rx: Receiver<Vec<u8>>, stream: &TcpStream) {
    let mut out = BufWriter::with_capacity(64 * 1024, stream);
    'outer: while let Ok(f) = rx.recv() {
        if out.write_all(&f).is_err() {
            break;
        }
        // was schon wartet, gleich mitnehmen – weniger Systemaufrufe bei viel Ausgabe
        while let Ok(f) = rx.try_recv() {
            if out.write_all(&f).is_err() {
                break 'outer;
            }
        }
        if out.flush().is_err() {
            break;
        }
    }
    let _ = out.get_ref().shutdown(Shutdown::Both);
}

fn write_input(rx: Receiver<Vec<u8>>, mut input: File) {
    for chunk in rx {
        if input.write_all(&chunk).is_err() {
            break;
        }
    }
}

fn read_output(s: &Arc<Session>, mut output: File) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        let n = match output.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let (client, offset) = {
            let mut st = lock(&s.state);
            let offset = st.ring.end();
            st.ring.push(&buf[..n]);
            st.last_output = Instant::now();
            (st.attached.clone(), offset)
        };
        // außerhalb des Schlosses senden: ein langsamer Client hält so nur diese Session auf
        if let Some(c) = client {
            if !c.send(proto::output(proto::DATA, s.id, offset, &buf[..n])) {
                let mut st = lock(&s.state);
                if st.attached.as_ref().is_some_and(|a| a.id == c.id) {
                    st.attached = None;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_vergleich() {
        assert!(same_token("abc123", "abc123"));
        assert!(!same_token("abc123", "abc124"));
        assert!(!same_token("abc", "abc123"));
        assert!(!same_token("", "x"));
    }
}
