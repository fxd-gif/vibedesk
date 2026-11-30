//! vibedesk-ptyd – der Terminal-Host von VibeDesk (Planke 3 der Rust-Umstellung, siehe native/README.md).
//!
//! Ein langlebiger Prozess hält die ConPTYs der Sessions, VibeDesk verbindet sich über 127.0.0.1 und ein Token
//! (Binärrahmen, siehe proto.rs). So überleben Sessions ein Update (die App startet neu) und einen Absturz von
//! Electron: Die neue App findet den Host über die Port-Datei, hängt sich wieder an die Sessions und bekommt die
//! letzte Ausgabe aus dem Ringpuffer. Ob der Host beim normalen Beenden von VibeDesk mit endet, entscheidet die App.
//!
//! Aufruf: vibedesk-ptyd serve --port-file <datei> [--log <datei>] [--idle-ms <ms>] [--hello-ms <ms>] [--launch <kennung>] [--detach]
//!         vibedesk-ptyd --version
//!
//! `--detach`: sich selbst ohne geerbte Handles neu starten und gleich enden (so startet VibeDesk den Host).
//! `--launch`: Kennung, die in die Port-Datei kommt – daran erkennt die App ihren gerade gestarteten Host.

mod proto;
mod ring;

#[cfg(windows)]
mod conpty;
#[cfg(windows)]
mod host;

use std::io::Write;
use std::sync::Mutex;

/// Ohne Client und ohne Sessions endet der Host nach dieser Zeit
const DEFAULT_IDLE_MS: u64 = 10_000;
/// Protokoll-Datei: beim Start gekürzt, wenn sie größer ist
const LOG_MAX: u64 = 512 * 1024;

static LOG: Mutex<Option<std::fs::File>> = Mutex::new(None);

/// Eine Zeile ins Protokoll (nur mit --log)
pub fn log(line: &str) {
    let mut f = LOG.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(f) = f.as_mut() {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let _ = writeln!(f, "{t} [{}] {line}", std::process::id());
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") => serve(&args[1..]),
        Some("--version" | "-V" | "version") => println!("vibedesk-ptyd {}", env!("CARGO_PKG_VERSION")),
        _ => {
            eprintln!("vibedesk-ptyd {} – Aufruf: vibedesk-ptyd serve --port-file <datei> [--log <datei>] [--idle-ms <ms>]", env!("CARGO_PKG_VERSION"));
            std::process::exit(2)
        }
    }
}

fn arg<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str)
}

#[cfg(windows)]
fn serve(args: &[String]) {
    let Some(port_file) = arg(args, "--port-file") else {
        eprintln!("vibedesk-ptyd serve: --port-file fehlt");
        std::process::exit(2)
    };
    // Erste Stufe: Node gibt einem Kindprozess alle vererbbaren Handles der App mit. Ein Host, der die App überlebt,
    // hielte sie fest – etwa die Sperre gegen eine zweite Instanz: Nach einem Absturz startete VibeDesk dann nicht mehr.
    if args.iter().any(|a| a == "--detach") {
        let rest: Vec<String> = args.iter().filter(|a| *a != "--detach").cloned().collect();
        let mut full = vec!["serve".to_string()];
        full.extend(rest);
        std::process::exit(match conpty::relaunch_detached(&full) {
            Ok(_) => 0,
            Err(e) => {
                eprintln!("vibedesk-ptyd: Neustart ohne Handles scheitert: {e}");
                1
            }
        })
    }
    if let Some(path) = arg(args, "--log") {
        if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_MAX) {
            let _ = std::fs::remove_file(path);
        }
        *LOG.lock().unwrap_or_else(|e| e.into_inner()) = std::fs::OpenOptions::new().create(true).append(true).open(path).ok();
    }
    let idle = arg(args, "--idle-ms").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_IDLE_MS);
    conpty::setup_ctrl_handling();
    let launch = arg(args, "--launch").unwrap_or("").to_string();
    // --hello-ms: Frist fürs Handshake, nur für Tests kürzer als die üblichen 5 s
    let hello = arg(args, "--hello-ms").and_then(|v| v.parse().ok()).map_or(host::HELLO_TIMEOUT, std::time::Duration::from_millis);
    let cfg = host::Config { port_file: port_file.into(), idle: std::time::Duration::from_millis(idle), token: token(), launch, hello };
    if let Err(e) = host::run(cfg) {
        log(&format!("Start fehlgeschlagen: {e}"));
        std::process::exit(1)
    }
}

#[cfg(not(windows))]
fn serve(_args: &[String]) {
    eprintln!("vibedesk-ptyd läuft nur unter Windows (ConPTY)");
    std::process::exit(2)
}

/// 24 Zufallsbytes als Hex – vom Zufallsgenerator des Systems
#[cfg(windows)]
fn token() -> String {
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(algorithm: *mut std::ffi::c_void, buf: *mut u8, len: u32, flags: u32) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut b = [0u8; 24];
    if unsafe { BCryptGenRandom(std::ptr::null_mut(), b.as_mut_ptr(), b.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG) } != 0 {
        log("kein Zufall vom System");
        std::process::exit(1)
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}
