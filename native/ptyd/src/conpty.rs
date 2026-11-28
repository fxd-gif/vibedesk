//! ConPTY direkt über kernel32 – dieselben Aufrufe wie node-pty, ohne winapi/windows-sys (unter windows-gnu ohne
//! MinGW-binutils baut windows-sys ≥ 0.61 nicht, siehe native/README.md; mehr als diese Handvoll braucht es nicht).

#![allow(clippy::upper_case_acronyms)]

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use std::sync::{Mutex, MutexGuard};

type HANDLE = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct COORD {
    x: i16,
    y: i16,
}

#[repr(C)]
struct STARTUPINFOW {
    cb: u32,
    reserved: *mut u16,
    desktop: *mut u16,
    title: *mut u16,
    x: u32,
    y: u32,
    x_size: u32,
    y_size: u32,
    x_count_chars: u32,
    y_count_chars: u32,
    fill_attribute: u32,
    flags: u32,
    show_window: u16,
    reserved2_len: u16,
    reserved2: *mut u8,
    std_input: HANDLE,
    std_output: HANDLE,
    std_error: HANDLE,
}

#[repr(C)]
struct STARTUPINFOEXW {
    si: STARTUPINFOW,
    attributes: *mut c_void,
}

#[repr(C)]
struct PROCESS_INFORMATION {
    process: HANDLE,
    thread: HANDLE,
    pid: u32,
    tid: u32,
}

const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
const INFINITE: u32 = 0xFFFF_FFFF;
const WAIT_OBJECT_0: u32 = 0;
const PROCESS_TERMINATE: u32 = 0x0001;
const CTRL_C_EVENT: u32 = 0;
const CTRL_BREAK_EVENT: u32 = 1;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const ERROR_ACCESS_DENIED: i32 = 5;
/// Puffer der Ausgabe-Pipe – größer als der Standard, damit conhost bei viel Ausgabe seltener wartet
const OUTPUT_PIPE: u32 = 128 * 1024;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreatePipe(read: *mut HANDLE, write: *mut HANDLE, attributes: *const c_void, size: u32) -> i32;
    fn CreatePseudoConsole(size: COORD, input: HANDLE, output: HANDLE, flags: u32, pc: *mut HANDLE) -> i32;
    fn ResizePseudoConsole(pc: HANDLE, size: COORD) -> i32;
    fn ClosePseudoConsole(pc: HANDLE);
    fn InitializeProcThreadAttributeList(list: *mut c_void, count: u32, flags: u32, size: *mut usize) -> i32;
    fn UpdateProcThreadAttribute(list: *mut c_void, flags: u32, attribute: usize, value: *const c_void, size: usize, previous: *mut c_void, returned: *mut usize) -> i32;
    fn DeleteProcThreadAttributeList(list: *mut c_void);
    fn CreateProcessW(
        application: *const u16,
        command_line: *mut u16,
        process_attributes: *const c_void,
        thread_attributes: *const c_void,
        inherit_handles: i32,
        flags: u32,
        environment: *const c_void,
        current_directory: *const u16,
        startup_info: *const STARTUPINFOW,
        process_information: *mut PROCESS_INFORMATION,
    ) -> i32;
    fn WaitForSingleObject(handle: HANDLE, ms: u32) -> u32;
    fn GetExitCodeProcess(process: HANDLE, code: *mut u32) -> i32;
    fn TerminateProcess(process: HANDLE, code: u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> HANDLE;
    fn CloseHandle(handle: HANDLE) -> i32;
    fn AttachConsole(pid: u32) -> i32;
    fn FreeConsole() -> i32;
    fn GetConsoleProcessList(list: *mut u32, count: u32) -> u32;
    fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
}

/// Ein Schloss für alles, was die Konsole des Hosts berührt: Prozesse starten, sich kurz an die Konsole einer Session
/// hängen (Prozessliste beim Beenden) und Pseudokonsolen schließen. Hinge der Host gerade an einer Konsole, die
/// schließt, bekäme er ihr CTRL_CLOSE_EVENT – und Windows beendete ihn samt allen Sessions.
static CONSOLE: Mutex<()> = Mutex::new(());

fn console() -> MutexGuard<'static, ()> {
    CONSOLE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Strg+C für die Sessions wie bei node-pty. Node startet den Host mit CREATE_NEW_PROCESS_GROUP, und das schaltet
/// Strg+C für den Host ab – das erbten sonst alle Sessions, und Strg+C hielte in einer Shell nichts mehr an. Der
/// Host selbst ignoriert Strg+C weiter über einen eigenen Handler (der wird nicht vererbt): Er hängt beim Beenden
/// einer Session kurz an deren Konsole.
pub fn setup_ctrl_handling() {
    unsafe extern "system" fn ignore(ctrl: u32) -> i32 {
        (ctrl == CTRL_C_EVENT || ctrl == CTRL_BREAK_EVENT) as i32
    }
    unsafe {
        SetConsoleCtrlHandler(None, 0);
        SetConsoleCtrlHandler(Some(ignore), 1);
    }
}

/// Handle der Pseudokonsole – darf zwischen Threads wandern, Zugriff nur über das Mutex in `Pty`
struct Hpcon(HANDLE);
unsafe impl Send for Hpcon {}

/// Eine Pseudokonsole mit dem Prozess darin
pub struct Pty {
    con: Mutex<Option<Hpcon>>,
    process: OwnedHandle,
    pub pid: u32,
}

pub struct Spawned {
    pub pty: Pty,
    /// Eingabe der Konsole (Tastatur)
    pub input: File,
    /// Ausgabe der Konsole (VT-Sequenzen)
    pub output: File,
}

/// Startet `command_line` in einer neuen Pseudokonsole – wie node-pty: CreateProcessW ohne Programmnamen (Windows
/// sucht das Programm aus der Befehlszeile), ohne vererbte Handles, Standard-Handles leer.
pub fn spawn(command_line: &str, cwd: Option<&str>, env: &[(String, String)], cols: u16, rows: u16) -> io::Result<Spawned> {
    let (in_read, in_write) = pipe(0)?;
    let (out_read, out_write) = pipe(OUTPUT_PIPE)?;
    let mut pc: HANDLE = null_mut();
    let hr = unsafe { CreatePseudoConsole(size(cols, rows), in_read.as_raw_handle(), out_write.as_raw_handle(), 0, &mut pc) };
    // conhost hat seine Enden jetzt selbst – unsere Kopien müssen zu, sonst endet das Lesen der Ausgabe nie
    drop(in_read);
    drop(out_write);
    if hr != 0 {
        return Err(io::Error::other(format!("CreatePseudoConsole: HRESULT 0x{:08X}", hr as u32)));
    }
    let con = Hpcon(pc);
    match start_process(&con, command_line, cwd, env) {
        Ok((process, pid)) => Ok(Spawned { pty: Pty { con: Mutex::new(Some(con)), process, pid }, input: in_write.into(), output: out_read.into() }),
        Err(e) => {
            let _g = console();
            unsafe { ClosePseudoConsole(con.0) };
            Err(e)
        }
    }
}

fn start_process(con: &Hpcon, command_line: &str, cwd: Option<&str>, env: &[(String, String)]) -> io::Result<(OwnedHandle, u32)> {
    let mut needed = 0usize;
    unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut needed) };
    // als usize, damit die Liste ausgerichtet ist
    let mut list = vec![0usize; needed.div_ceil(size_of::<usize>())];
    let attrs = list.as_mut_ptr().cast::<c_void>();
    if unsafe { InitializeProcThreadAttributeList(attrs, 1, 0, &mut needed) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let result = (|| {
        if unsafe { UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, con.0, size_of::<HANDLE>(), null_mut(), null_mut()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut si: STARTUPINFOEXW = unsafe { zeroed() };
        si.si.cb = size_of::<STARTUPINFOEXW>() as u32;
        // leere Standard-Handles: sonst erbte der Prozess die des Hosts (NUL) statt der Konsole
        si.si.flags = STARTF_USESTDHANDLES;
        si.attributes = attrs;
        let mut cmd = wide(command_line);
        let cwd = cwd.filter(|c| !c.is_empty()).map(wide);
        let block = env_block(env);
        let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
        let ok = {
            let _g = console();
            unsafe {
                CreateProcessW(
                    null(),
                    cmd.as_mut_ptr(),
                    null(),
                    null(),
                    0,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                    block.as_ptr().cast(),
                    cwd.as_ref().map_or(null(), |c| c.as_ptr()),
                    &si.si,
                    &mut pi,
                )
            }
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        unsafe { CloseHandle(pi.thread) };
        Ok((unsafe { OwnedHandle::from_raw_handle(pi.process) }, pi.pid))
    })();
    unsafe { DeleteProcThreadAttributeList(attrs) };
    result
}

impl Pty {
    pub fn resize(&self, cols: u16, rows: u16) -> bool {
        let con = self.con.lock().unwrap_or_else(|e| e.into_inner());
        con.as_ref().is_some_and(|c| unsafe { ResizePseudoConsole(c.0, size(cols, rows)) } == 0)
    }

    /// Wartet auf das Ende des Prozesses (höchstens `ms`, None = ohne Grenze) und liefert seinen Exit-Code
    pub fn wait(&self, ms: Option<u32>) -> Option<u32> {
        let h = self.process.as_raw_handle();
        if unsafe { WaitForSingleObject(h, ms.unwrap_or(INFINITE)) } != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = 0u32;
        unsafe { GetExitCodeProcess(h, &mut code) };
        Some(code)
    }

    /// Schließt die Pseudokonsole: conhost endet, danach endet auch das Lesen der Ausgabe. Was noch an der Konsole
    /// hängt, bekommt CTRL_CLOSE_EVENT.
    pub fn close(&self) {
        let con = self.con.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(c) = con {
            let _g = console();
            unsafe { ClosePseudoConsole(c.0) };
        }
    }

    /// Beendet alles, was an der Konsole der Session hängt – wie node-pty: Prozessliste der Konsole holen, jeden
    /// Prozess beenden (Exit-Code 1), zuletzt den gestarteten.
    pub fn kill(&self) {
        let me = std::process::id();
        for pid in console_processes(self.pid) {
            if pid != me && pid != self.pid {
                terminate(pid);
            }
        }
        unsafe { TerminateProcess(self.process.as_raw_handle(), 1) };
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        self.close();
    }
}

/// Prozesse an der Konsole des Prozesses `pid`. Geht nur, solange der Host selbst keine Konsole hat (so startet ihn
/// VibeDesk); sonst bleibt die Liste leer und `kill` beendet nur den gestarteten Prozess.
fn console_processes(pid: u32) -> Vec<u32> {
    let _g = console();
    unsafe {
        if AttachConsole(pid) == 0 {
            return Vec::new();
        }
        let mut list = vec![0u32; 64];
        let mut n = GetConsoleProcessList(list.as_mut_ptr(), list.len() as u32) as usize;
        if n > list.len() {
            list.resize(n, 0);
            n = GetConsoleProcessList(list.as_mut_ptr(), list.len() as u32) as usize;
        }
        FreeConsole();
        list.truncate(n.min(list.len()));
        list
    }
}

fn terminate(pid: u32) {
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !h.is_null() {
            TerminateProcess(h, 1);
            CloseHandle(h);
        }
    }
}

/// Startet dieses Programm noch einmal mit `args`: ohne geerbte Handles, ohne Konsole und – wenn der Job es erlaubt –
/// außerhalb eines Jobs der App. Node vererbt einem Kindprozess alle vererbbaren Handles der App; ein langlebiger
/// Host hielte sie fest. Liefert die PID.
pub fn relaunch_detached(args: &[String]) -> io::Result<u32> {
    let exe = std::env::current_exe()?.to_string_lossy().into_owned();
    let command_line = std::iter::once(exe.as_str()).chain(args.iter().map(String::as_str)).map(quote_arg).collect::<Vec<_>>().join(" ");
    let application = wide(&exe);
    let mut last = io::Error::from_raw_os_error(ERROR_ACCESS_DENIED);
    for flags in [DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB, DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP] {
        let mut cmd = wide(&command_line);
        let mut si: STARTUPINFOW = unsafe { zeroed() };
        si.cb = size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
        if unsafe { CreateProcessW(application.as_ptr(), cmd.as_mut_ptr(), null(), null(), 0, flags, null(), null(), &si, &mut pi) } != 0 {
            unsafe {
                CloseHandle(pi.thread);
                CloseHandle(pi.process);
            }
            return Ok(pi.pid);
        }
        last = io::Error::last_os_error();
        // ohne Ausbruch aus dem Job nur, wenn der Job ihn verbietet
        if last.raw_os_error() != Some(ERROR_ACCESS_DENIED) {
            break;
        }
    }
    Err(last)
}

/// Ein Argument für die Befehlszeile, wie CommandLineToArgvW es zurückliest
fn quote_arg(a: &str) -> String {
    if !a.is_empty() && !a.contains([' ', '\t', '"']) {
        return a.to_string();
    }
    let mut out = String::from('"');
    let mut backslashes = 0;
    for c in a.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(c);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    out
}

fn pipe(size: u32) -> io::Result<(OwnedHandle, OwnedHandle)> {
    let (mut r, mut w): (HANDLE, HANDLE) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut r, &mut w, null(), size) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { (OwnedHandle::from_raw_handle(r), OwnedHandle::from_raw_handle(w)) })
}

fn size(cols: u16, rows: u16) -> COORD {
    COORD { x: cols.clamp(1, 32767) as i16, y: rows.clamp(1, 32767) as i16 }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// Umgebungsblock für CreateProcessW: `NAME=Wert\0…\0`, nach Namen sortiert ohne Rücksicht auf Groß-/Kleinschreibung
/// (verlangt Windows), doppelte Namen einmal – der spätere gewinnt.
pub fn env_block(env: &[(String, String)]) -> Vec<u16> {
    let mut vars: Vec<(String, &str, &str)> = Vec::with_capacity(env.len());
    for (k, v) in env {
        // "=C:" usw. sind erlaubt, ein = mitten im Namen oder NUL nicht
        if k.is_empty() || k.chars().skip(1).any(|c| c == '=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        let upper = k.to_uppercase();
        vars.retain(|(u, _, _)| *u != upper);
        vars.push((upper, k, v));
    }
    vars.sort_by(|a, b| a.0.cmp(&b.0));
    let mut block = Vec::new();
    for (_, k, v) in vars {
        block.extend(k.encode_utf16());
        block.push(u16::from(b'='));
        block.extend(v.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(block: &[u16]) -> String {
        String::from_utf16(block).unwrap().replace('\0', "|")
    }

    #[test]
    fn umgebung_sortiert_ohne_doppelte_namen() {
        let env = [("Path", "a"), ("ComSpec", "c"), ("PATH", "b"), ("bad=name", "x"), ("=C:", "C:\\")].map(|(k, v)| (k.to_string(), v.to_string()));
        assert_eq!(text(&env_block(&env)), "=C:=C:\\|ComSpec=c|PATH=b||");
        assert_eq!(text(&env_block(&[])), "||");
    }

    #[test]
    fn argumente_fuer_die_befehlszeile() {
        assert_eq!(quote_arg("serve"), "serve");
        assert_eq!(quote_arg(r"C:\Users\Mein Name\ptyd.json"), r#""C:\Users\Mein Name\ptyd.json""#);
        assert_eq!(quote_arg(""), r#""""#);
        assert_eq!(quote_arg(r#"a"b"#), r#""a\"b""#);
        assert_eq!(quote_arg(r"ende mit\"), r#""ende mit\\""#);
    }
}
