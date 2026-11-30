//! Ende zu Ende: ein echter Host-Prozess (so gestartet wie von VibeDesk: abgekoppelt, ohne Konsole) und echte
//! ConPTYs mit cmd.exe. Jeder Test startet seinen eigenen Host mit eigener Port-Datei.
#![cfg(windows)]

use serde_json::{Value, json};
use std::io::{BufReader, ErrorKind, Read, Write};
use std::net::TcpStream;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

struct Host {
    child: Child,
    port_file: PathBuf,
}

impl Host {
    fn start(idle_ms: u64) -> Host {
        Host::start_with(idle_ms, &[])
    }

    fn start_with(idle_ms: u64, extra: &[&str]) -> Host {
        let dir = std::env::temp_dir().join(format!("vd-ptyd-test-{}-{}", std::process::id(), rand_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let port_file = dir.join("ptyd.json");
        // wie VibeDesk (Node, detached): DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP – Letzteres schaltet Strg+C ab
        let child = Command::new(env!("CARGO_BIN_EXE_vibedesk-ptyd"))
            .args(["serve", "--port-file", port_file.to_str().unwrap(), "--idle-ms", &idle_ms.to_string(), "--log", dir.join("ptyd.log").to_str().unwrap()])
            .args(extra)
            .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let h = Host { child, port_file };
        let t0 = Instant::now();
        while h.info().is_none() {
            assert!(t0.elapsed() < Duration::from_secs(10), "Port-Datei erscheint nicht");
            std::thread::sleep(Duration::from_millis(10));
        }
        h
    }

    fn info(&self) -> Option<Value> {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&self.port_file).ok()?).ok()?;
        (v["pid"].as_u64() == Some(u64::from(self.child.id()))).then_some(v)
    }

    fn connect(&self) -> Conn {
        self.connect_with(self.info().unwrap()["token"].as_str().unwrap()).expect("HELLO_OK")
    }

    fn connect_with(&self, token: &str) -> Option<Conn> {
        connect(self.info().unwrap()["port"].as_u64().unwrap() as u16, token)
    }

    fn token(&self) -> String {
        self.info().unwrap()["token"].as_str().unwrap().to_string()
    }

    /// Verbindung ohne Anmeldung, zum Bauen eigener (kaputter) Rahmen
    fn raw(&self) -> TcpStream {
        let s = TcpStream::connect(("127.0.0.1", self.info().unwrap()["port"].as_u64().unwrap() as u16)).unwrap();
        s.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        s
    }

    /// Wartet, bis der Host-Prozess beendet ist
    fn wait_gone(&mut self, within: Duration) -> bool {
        let t0 = Instant::now();
        while t0.elapsed() < within {
            if self.child.try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }
}

fn connect(port: u16, token: &str) -> Option<Conn> {
    {
        let s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut c = Conn { w: s.try_clone().unwrap(), r: BufReader::new(s), out: Default::default(), exits: Default::default() };
        c.send_json(0x01, json!({ "token": token, "protocol": 1, "client": "test" }));
        match c.frame() {
            Some((0x81, p)) => {
                assert_eq!(serde_json::from_slice::<Value>(&p).unwrap()["protocol"], 1);
                Some(c)
            }
            _ => None,
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        // nur den eigenen Host, per Handle
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(dir) = self.port_file.parent() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// eindeutig je Test – die Uhr allein reicht nicht, parallele Tests starten in derselben Millisekunde
fn rand_id() -> String {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("{t}-{}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

struct Conn {
    w: TcpStream,
    r: BufReader<TcpStream>,
    out: std::collections::HashMap<u32, Vec<u8>>,
    exits: std::collections::HashMap<u32, u32>,
}

impl Conn {
    fn send(&mut self, kind: u8, payload: &[u8]) {
        let mut f = ((payload.len() + 1) as u32).to_le_bytes().to_vec();
        f.push(kind);
        f.extend_from_slice(payload);
        self.w.write_all(&f).unwrap();
    }

    fn send_json(&mut self, kind: u8, v: Value) {
        self.send(kind, v.to_string().as_bytes());
    }

    fn send_id(&mut self, kind: u8, id: u32, rest: &[u8]) {
        let mut p = id.to_le_bytes().to_vec();
        p.extend_from_slice(rest);
        self.send(kind, &p);
    }

    /// nächster Rahmen; None bei Ende der Verbindung oder Zeitüberschreitung
    fn frame(&mut self) -> Option<(u8, Vec<u8>)> {
        let mut len = [0u8; 4];
        if let Err(e) = self.r.read_exact(&mut len) {
            assert!(matches!(e.kind(), ErrorKind::UnexpectedEof | ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::TimedOut | ErrorKind::WouldBlock), "{e}");
            return None;
        }
        let mut f = vec![0u8; u32::from_le_bytes(len) as usize];
        self.r.read_exact(&mut f).ok()?;
        let kind = f.remove(0);
        // Ausgabe und Exit gleich einsortieren
        let id = || u32::from_le_bytes(f[..4].try_into().unwrap());
        match kind {
            0x83 | 0x87 => self.out.entry(id()).or_default().extend_from_slice(&f[12..]),
            0x84 => {
                self.exits.insert(id(), u32::from_le_bytes(f[4..8].try_into().unwrap()));
            }
            _ => {}
        }
        Some((kind, f))
    }

    fn spawn(&mut self, cmdline: &str, cols: u16, rows: u16, meta: &str) -> u32 {
        let env: serde_json::Map<String, Value> = std::env::vars().map(|(k, v)| (k, Value::String(v))).collect();
        let cwd = std::env::temp_dir();
        self.send_json(0x02, json!({ "req": 7, "cmdline": cmdline, "cwd": cwd, "env": env, "cols": cols, "rows": rows, "meta": meta }));
        loop {
            let (k, p) = self.frame().expect("SPAWNED");
            if k == 0x82 {
                let v: Value = serde_json::from_slice(&p).unwrap();
                assert_eq!(v["req"], 7);
                return v["id"].as_u64().unwrap() as u32;
            }
            assert_ne!(k, 0x8F, "Fehler: {}", String::from_utf8_lossy(&p));
        }
    }

    fn text(&self, id: u32) -> String {
        String::from_utf8_lossy(self.out.get(&id).map_or(&[][..], |v| v)).into_owned()
    }

    /// liest, bis die Ausgabe von `id` `needle` enthält
    fn until(&mut self, id: u32, needle: &str) -> String {
        let t0 = Instant::now();
        while !self.text(id).contains(needle) {
            assert!(t0.elapsed() < Duration::from_secs(15), "„{needle}“ kommt nicht, bisher: {:?}", self.text(id));
            assert!(self.frame().is_some(), "Verbindung zu, bisher: {:?}", self.text(id));
        }
        self.text(id)
    }

    fn exit_code(&mut self, id: u32) -> u32 {
        let t0 = Instant::now();
        while !self.exits.contains_key(&id) {
            assert!(t0.elapsed() < Duration::from_secs(15), "kein Exit, Ausgabe: {:?}", self.text(id));
            assert!(self.frame().is_some(), "Verbindung zu");
        }
        self.exits[&id]
    }

    fn write(&mut self, id: u32, text: &str) {
        self.send_id(0x03, id, text.as_bytes());
    }

    fn list(&mut self) -> Vec<Value> {
        self.send_json(0x06, json!({ "req": 9 }));
        loop {
            let (k, p) = self.frame().expect("LISTED");
            if k == 0x86 {
                return serde_json::from_slice::<Value>(&p).unwrap()["sessions"].as_array().unwrap().clone();
            }
        }
    }
}

impl Drop for Conn {
    // ausdrücklich beenden: try_clone liefert unter Windows ein vererbbares Handle, ein parallel gestarteter
    // Prozess (anderer Test) hielte die Verbindung sonst offen
    fn drop(&mut self) {
        let _ = self.w.shutdown(std::net::Shutdown::Both);
    }
}

fn pid_alive(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

#[test]
fn ausgabe_und_exit_code() {
    let h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /c echo hallo-welt& exit 3", 100, 30, "");
    assert_eq!(c.exit_code(id), 3);
    // die letzte Ausgabe kommt vor dem Exit
    assert!(c.text(id).contains("hallo-welt"), "{:?}", c.text(id));
}

#[test]
fn eingabe_kommt_an_und_wird_ausgegeben() {
    let h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 100, 30, "");
    c.until(id, ">");
    c.write(id, "echo marke-%COMSPEC:~0,1%-123\r");
    c.until(id, "marke-C-123");
    c.write(id, "exit 5\r");
    assert_eq!(c.exit_code(id), 5);
}

#[test]
fn groesse_aendern() {
    let h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 100, 30, "");
    c.until(id, ">");
    let mut p = 57u16.to_le_bytes().to_vec();
    p.extend_from_slice(&23u16.to_le_bytes());
    c.send_id(0x04, id, &p);
    // `mode con` nennt Zeilen und Spalten (je nach Sprache anders beschriftet – die Zahlen reichen)
    c.write(id, "mode con\r");
    let out = c.until(id, "57");
    c.until(id, "23");
    assert!(out.contains("57"));
    let s = c.list().into_iter().find(|s| s["id"] == id).unwrap();
    assert_eq!((s["cols"].as_u64(), s["rows"].as_u64()), (Some(57), Some(23)));
}

#[test]
fn neuer_client_uebernimmt_und_bekommt_das_replay() {
    let h = Host::start(10_000);
    let mut a = h.connect();
    let id = a.spawn("cmd.exe /d /k", 90, 25, r#"{"kind":"session","id":"abc"}"#);
    a.until(id, ">");
    // %COMSPEC:~0,1% ist "C" – so unterscheidet sich die Ausgabe vom Echo der Eingabe
    a.write(id, "echo vorher-%COMSPEC:~0,1%1\r");
    a.until(id, "vorher-C1");
    // die App „stürzt ab“: neue Verbindung übernimmt, die alte wird getrennt
    let mut b = h.connect();
    let t0 = Instant::now();
    while a.frame().is_some() {
        assert!(t0.elapsed() < Duration::from_secs(5), "alter Client bleibt verbunden");
    }
    let list = b.list();
    assert_eq!(list.len(), 1);
    assert_eq!((list[0]["id"].as_u64(), list[0]["alive"].as_bool(), list[0]["meta"].as_str()), (Some(u64::from(id)), Some(true), Some(r#"{"kind":"session","id":"abc"}"#)));
    assert_eq!((list[0]["cols"].as_u64(), list[0]["attached"].as_bool()), (Some(90), Some(false)));
    b.send_id(0x07, id, &0u64.to_le_bytes());
    let (k, _) = b.frame().unwrap();
    assert_eq!(k, 0x87);
    assert!(b.text(id).contains("vorher-C1"), "Replay: {:?}", b.text(id));
    b.write(id, "echo nachher-%COMSPEC:~0,1%2\r");
    b.until(id, "nachher-C2");
    b.send_id(0x05, id, &[]);
    assert_eq!(b.exit_code(id), 1);
    assert!(b.list().is_empty());
}

#[test]
fn wiederanhaengen_ab_einer_stelle_ohne_doppeltes() {
    let h = Host::start(10_000);
    let mut a = h.connect();
    let id = a.spawn("cmd.exe /d /k", 90, 25, "");
    a.until(id, ">");
    let seen = a.out[&id].len() as u64;
    a.send_id(0x08, id, &[]);
    a.write(id, "echo verpasst-%COMSPEC:~0,1%7\r");
    std::thread::sleep(Duration::from_millis(500));
    let before = a.text(id);
    a.send_id(0x07, id, &seen.to_le_bytes());
    loop {
        let (k, p) = a.frame().unwrap();
        if k == 0x87 {
            assert_eq!(u64::from_le_bytes(p[4..12].try_into().unwrap()), seen);
            break;
        }
    }
    let after = a.text(id);
    assert!(!before.contains("verpasst-C7") && after.contains("verpasst-C7"), "{before:?} → {after:?}");
}

#[test]
fn beendet_waehrend_kein_client_da_ist() {
    let h = Host::start(10_000);
    let mut a = h.connect();
    let id = a.spawn("cmd.exe /d /c ping -n 2 127.0.0.1 >nul & echo spaet-fertig", 90, 25, "");
    drop(a);
    std::thread::sleep(Duration::from_millis(2500));
    let mut b = h.connect();
    let s = b.list().into_iter().find(|s| s["id"] == id).expect("beendete Session fehlt in der Liste");
    assert_eq!((s["alive"].as_bool(), s["exitCode"].as_u64()), (Some(false), Some(0)));
    b.send_id(0x07, id, &0u64.to_le_bytes());
    assert_eq!(b.exit_code(id), 0);
    assert!(b.text(id).contains("spaet-fertig"));
    assert!(b.list().is_empty());
}

#[test]
fn falsches_token_wird_abgelehnt() {
    let h = Host::start(10_000);
    assert!(h.connect_with("falsch").is_none());
    assert!(h.connect_with("").is_none());
    // der Host läuft weiter, das richtige Token geht
    let _ok = h.connect();
}

#[test]
fn ohne_client_und_sessions_endet_der_host() {
    let mut h = Host::start(300);
    assert!(h.wait_gone(Duration::from_secs(5)), "Host läuft weiter");
    assert!(!h.port_file.exists(), "Port-Datei bleibt liegen");
}

#[test]
fn laufende_session_haelt_den_host_am_leben() {
    let mut h = Host::start(300);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 80, 24, "");
    c.until(id, ">");
    drop(c);
    assert!(!h.wait_gone(Duration::from_millis(1500)), "Host endet trotz laufender Session");
    let mut c = h.connect();
    c.send_id(0x05, id, &[]);
    drop(c);
    assert!(h.wait_gone(Duration::from_secs(5)), "Host endet nach der letzten Session nicht");
}

#[test]
fn shutdown_beendet_sessions_und_host() {
    let mut h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 80, 24, "");
    c.until(id, ">");
    let pid = c.list()[0]["pid"].as_u64().unwrap() as u32;
    assert!(pid_alive(pid));
    c.send(0x09, &[]);
    let t0 = Instant::now();
    loop {
        match c.frame() {
            Some((0x89, _)) => break,
            Some(_) => {}
            None => panic!("kein BYE"),
        }
        assert!(t0.elapsed() < Duration::from_secs(5));
    }
    assert!(h.wait_gone(Duration::from_secs(5)));
    assert!(!pid_alive(pid), "Session-Prozess lebt noch");
    assert!(!h.port_file.exists());
}

#[test]
fn strg_c_erreicht_die_session() {
    // Node startet den Host mit CREATE_NEW_PROCESS_GROUP (Strg+C aus) – die Sessions dürfen das nicht erben
    let h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /c ping -n 30 127.0.0.1", 100, 30, "");
    c.until(id, "127.0.0.1");
    let t0 = Instant::now();
    c.write(id, "\x03");
    c.exit_code(id);
    assert!(t0.elapsed() < Duration::from_secs(5), "Strg+C hat ping nicht beendet ({:?})", t0.elapsed());
}

#[test]
fn kill_beendet_auch_kindprozesse_an_der_konsole() {
    let h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 80, 24, "");
    c.until(id, ">");
    // ping läuft als Kind von cmd an derselben Konsole
    c.write(id, "ping -n 60 127.0.0.1\r");
    c.until(id, "127.0.0.1:");
    let ping = Command::new("wmic").args(["process", "where", "name='PING.EXE'", "get", "ProcessId,ParentProcessId", "/format:csv"]).output();
    let cmd_pid = c.list()[0]["pid"].as_u64().unwrap();
    c.send_id(0x05, id, &[]);
    assert_eq!(c.exit_code(id), 1);
    // ohne wmic (neuere Windows) bleibt es bei der Prüfung des Exit-Codes
    if let Ok(out) = ping {
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        for line in text.lines().filter(|l| l.contains(&format!(",{cmd_pid},"))) {
            let pid: u32 = line.rsplit(',').next().unwrap().trim().parse().unwrap();
            assert!(!pid_alive(pid), "ping {pid} lebt noch");
        }
    }
}


#[test]
fn detach_startet_den_host_ohne_geerbte_handles_neu() {
    let dir = std::env::temp_dir().join(format!("vd-ptyd-test-{}-{}", std::process::id(), rand_id()));
    std::fs::create_dir_all(&dir).unwrap();
    let port_file = dir.join("ptyd.json");
    let mut first = Command::new(env!("CARGO_BIN_EXE_vibedesk-ptyd"))
        .args(["serve", "--port-file", port_file.to_str().unwrap(), "--launch", "probe-42", "--detach"])
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    // die erste Stufe endet sofort, der eigentliche Host meldet sich mit der Kennung
    assert!(first.wait().unwrap().success());
    let t0 = Instant::now();
    let info = loop {
        if let Some(v) = std::fs::read_to_string(&port_file).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
            if v["launch"] == "probe-42" {
                break v;
            }
        }
        assert!(t0.elapsed() < Duration::from_secs(10), "Port-Datei erscheint nicht");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_ne!(info["pid"].as_u64(), Some(u64::from(first.id())));
    let mut c = connect(info["port"].as_u64().unwrap() as u16, info["token"].as_str().unwrap()).expect("HELLO_OK");
    c.send(0x09, &[]);
    while let Some((k, _)) = c.frame() {
        if k == 0x89 {
            break;
        }
    }
    let t1 = Instant::now();
    while port_file.exists() {
        assert!(t1.elapsed() < Duration::from_secs(5), "Host endet nicht");
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------- Anmeldung: Größe, Frist, Limit ----------

fn raw_frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = ((payload.len() + 1) as u32).to_le_bytes().to_vec();
    f.push(kind);
    f.extend_from_slice(payload);
    f
}

/// Liest, bis die Gegenseite schließt oder `within` um ist. (geschlossen?, alles, was kam)
fn drain(s: &mut TcpStream, within: Duration) -> (bool, Vec<u8>) {
    let t0 = Instant::now();
    let mut got = Vec::new();
    let mut buf = [0u8; 4096];
    while t0.elapsed() < within {
        match s.read(&mut buf) {
            Ok(0) => return (true, got),
            Ok(n) => got.extend_from_slice(&buf[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return (true, got),
        }
    }
    (false, got)
}

const BYE_FRAME: [u8; 5] = [1, 0, 0, 0, 0x89];

fn has_bye(bytes: &[u8]) -> bool {
    bytes.windows(5).any(|w| w == BYE_FRAME)
}

#[test]
fn zu_grosser_oder_kaputter_rahmen_vor_dem_hello_schliesst_die_verbindung() {
    let h = Host::start(10_000);
    // 31 MB angekündigt: Der Host legt nichts an, sondern schließt gleich (Grenze vor der Anmeldung: 4 KB)
    let mut big = h.raw();
    big.write_all(&(31u32 << 20).to_le_bytes()).unwrap();
    big.write_all(&[0x01]).unwrap();
    assert!(drain(&mut big, Duration::from_secs(3)).0, "übergroßer Rahmen wird nicht abgelehnt");
    // genau über der Grenze
    let mut over = h.raw();
    over.write_all(&5000u32.to_le_bytes()).unwrap();
    assert!(drain(&mut over, Duration::from_secs(3)).0);
    // Länge 0
    let mut zero = h.raw();
    zero.write_all(&0u32.to_le_bytes()).unwrap();
    assert!(drain(&mut zero, Duration::from_secs(3)).0);
    // kein JSON, falscher Typ, Befehl vor dem HELLO
    for f in [raw_frame(0x01, b"{{{ kein json"), raw_frame(0x06, br#"{"req":1}"#), raw_frame(0x01, &[0xFF; 300])] {
        let mut s = h.raw();
        s.write_all(&f).unwrap();
        let (closed, got) = drain(&mut s, Duration::from_secs(3));
        assert!(closed && got.is_empty(), "kaputter Rahmen: closed={closed}, Antwort {got:?}");
    }
    // ein HELLO knapp unter der Grenze mit richtigem Token geht noch
    let mut ok = h.raw();
    let pad = "x".repeat(3000);
    ok.write_all(&raw_frame(0x01, json!({ "token": h.token(), "protocol": 1, "client": pad }).to_string().as_bytes())).unwrap();
    let (closed, got) = drain(&mut ok, Duration::from_millis(500));
    assert!(!closed && got.len() > 5 && got[4] == 0x81, "HELLO knapp unter 4 KB wird nicht angenommen");
    drop(ok);
    // der Host lebt und bedient richtige Clients
    let mut c = h.connect();
    assert!(c.list().is_empty());
}

#[test]
fn troepfelnder_client_wird_nach_der_frist_getrennt() {
    let h = Host::start_with(10_000, &["--hello-ms", "600"]);
    let mut s = h.raw();
    // Länge 400, dann ein Byte alle 150 ms: jedes Byte allein käme rechtzeitig, das Ganze nicht
    let mut wire = vec![144u8, 1, 0, 0, 0x01];
    wire.extend(std::iter::repeat(b' ').take(60));
    let t0 = Instant::now();
    let mut closed_at = None;
    for b in wire {
        if s.write_all(&[b]).is_err() {
            closed_at = Some(t0.elapsed());
            break;
        }
        let (closed, _) = drain(&mut s, Duration::from_millis(150));
        if closed {
            closed_at = Some(t0.elapsed());
            break;
        }
    }
    let at = closed_at.expect("der tröpfelnde Client bleibt verbunden");
    assert!(at >= Duration::from_millis(500) && at < Duration::from_secs(3), "getrennt nach {at:?}");
    // der Host lebt weiter
    let _ok = h.connect();
}

#[test]
fn zu_viele_unangemeldete_verbindungen_werden_sofort_geschlossen() {
    let h = Host::start_with(10_000, &["--hello-ms", "4000"]);
    // acht stumme Verbindungen belegen alle Plätze …
    let mut quiet: Vec<TcpStream> = (0..8).map(|_| h.raw()).collect();
    std::thread::sleep(Duration::from_millis(300));
    // … die neunte wird gleich geschlossen, nicht erst nach der Frist
    let mut extra = h.raw();
    let t0 = Instant::now();
    assert!(drain(&mut extra, Duration::from_secs(2)).0, "überzählige Verbindung bleibt offen");
    assert!(t0.elapsed() < Duration::from_secs(1), "nicht sofort geschlossen: {:?}", t0.elapsed());
    // die stummen werden nicht angefasst, bis ihre Frist um ist
    assert!(!drain(&mut quiet[0], Duration::from_millis(300)).0);
    // geben sie die Plätze frei, geht die Anmeldung wieder
    drop(quiet);
    let t1 = Instant::now();
    loop {
        if let Some(c) = connect_quiet(&h) {
            drop(c);
            break;
        }
        assert!(t1.elapsed() < Duration::from_secs(5), "Plätze werden nicht frei");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Anmeldung, die auch eine Ablehnung (Verbindung zu) aushält
fn connect_quiet(h: &Host) -> Option<Conn> {
    let mut s = h.raw();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    s.write_all(&raw_frame(0x01, json!({ "token": h.token(), "protocol": 1, "client": "test" }).to_string().as_bytes())).unwrap();
    let mut head = [0u8; 5];
    s.read_exact(&mut head).ok()?;
    if head[4] != 0x81 {
        return None;
    }
    let mut rest = vec![0u8; u32::from_le_bytes(head[..4].try_into().unwrap()) as usize - 1];
    s.read_exact(&mut rest).ok()?;
    Some(Conn { w: s.try_clone().unwrap(), r: BufReader::new(s), out: Default::default(), exits: Default::default() })
}

// ---------- Übernahme: nicht im Sekundentakt ----------

#[test]
fn uebernahme_kurz_nach_der_letzten_wird_abgelehnt() {
    let h = Host::start(10_000);
    let mut a = h.connect();
    let id = a.spawn("cmd.exe /d /k", 80, 24, "");
    a.until(id, ">");
    // erste Übernahme (die App „stürzt ab“, eine neue kommt): sofort erlaubt
    let mut b = h.connect();
    let t0 = Instant::now();
    while a.frame().is_some() {
        assert!(t0.elapsed() < Duration::from_secs(5), "alter Client bleibt verbunden");
    }
    assert_eq!(b.list().len(), 1);
    // der Verdrängte will gleich zurück: abgelehnt, b bleibt
    assert!(h.connect_with(&h.token()).is_none(), "zweite Übernahme binnen 2 s wird angenommen");
    assert_eq!(b.list().len(), 1, "der gültige Client wurde verdrängt");
    // nach der Wartezeit geht es wieder
    std::thread::sleep(Duration::from_millis(2200));
    let mut c = h.connect();
    assert_eq!(c.list().len(), 1);
    let t1 = Instant::now();
    while b.frame().is_some() {
        assert!(t1.elapsed() < Duration::from_secs(5), "b bleibt nach der Übernahme verbunden");
    }
}

// ---------- „Nur aufräumen“ ----------

fn cleanup_hello(h: &Host, token: &str) -> TcpStream {
    let mut s = h.raw();
    s.write_all(&raw_frame(0x01, json!({ "cleanupToken": token, "protocol": 1, "client": "aufraeumen" }).to_string().as_bytes())).unwrap();
    s
}

#[test]
fn aufraeumen_ohne_client_beendet_sessions_und_host() {
    let mut h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 80, 24, "");
    c.until(id, ">");
    let pid = c.list()[0]["pid"].as_u64().unwrap() as u32;
    drop(c);
    std::thread::sleep(Duration::from_millis(400));
    let mut s = cleanup_hello(&h, &h.token());
    let (_, got) = drain(&mut s, Duration::from_secs(8));
    assert!(has_bye(&got), "kein BYE: {got:?}");
    assert!(h.wait_gone(Duration::from_secs(5)), "Host läuft weiter");
    assert!(!pid_alive(pid), "Session-Prozess lebt noch");
    assert!(!h.port_file.exists());
}

#[test]
fn aufraeumen_mit_verbundenem_client_aendert_nichts() {
    let mut h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 80, 24, "");
    c.until(id, ">");
    let mut s = cleanup_hello(&h, &h.token());
    let (closed, got) = drain(&mut s, Duration::from_secs(3));
    assert!(closed && !has_bye(&got) && got.is_empty(), "closed={closed}, Antwort {got:?}");
    // der verbundene Client ist unberührt, die Session läuft weiter, der Host lebt
    assert!(!h.wait_gone(Duration::from_millis(600)));
    let list = c.list();
    assert_eq!((list.len(), list[0]["alive"].as_bool()), (1, Some(true)));
    c.write(id, "echo noch-da-%COMSPEC:~0,1%9\r");
    c.until(id, "noch-da-C9");
}

#[test]
fn aufraeumen_mit_falschem_token_oder_ohne_cleanup_token_tut_nichts() {
    let mut h = Host::start(10_000);
    let mut c = h.connect();
    let id = c.spawn("cmd.exe /d /k", 80, 24, "");
    c.until(id, ">");
    drop(c);
    std::thread::sleep(Duration::from_millis(400));
    // falsches cleanupToken, und ein älterer Host sähe hier gar kein `token` – beides schließt nur
    let mut wrong = cleanup_hello(&h, "falsch");
    let (closed, got) = drain(&mut wrong, Duration::from_secs(3));
    assert!(closed && got.is_empty());
    let mut no_token = h.raw();
    no_token.write_all(&raw_frame(0x01, json!({ "cleanupToken": "", "protocol": 1 }).to_string().as_bytes())).unwrap();
    assert!(drain(&mut no_token, Duration::from_secs(3)).0);
    assert!(!h.wait_gone(Duration::from_millis(600)), "Host ist trotz falschem Token beendet");
    // die Session lebt, ein richtiger Client findet sie
    let mut c = h.connect();
    let list = c.list();
    assert_eq!((list.len(), list[0]["alive"].as_bool()), (1, Some(true)));
}