//! Binärrahmen zwischen VibeDesk und dem Terminal-Host.
//!
//! Rahmen: `[Länge u32 LE][Typ u8][Nutzdaten]`, Länge = 1 + Länge der Nutzdaten.
//! Steuerbefehle (HELLO, SPAWN, LIST, Fehler) tragen JSON. Ein- und Ausgabe sind rohe Bytes mit der
//! Session-ID (u32 LE) davor, die Ausgabe zusätzlich mit ihrer Stelle im Ausgabestrom (u64 LE): So kann ein
//! Client nach einer Unterbrechung genau dort weiterlesen, wo er war, und doppelte Stücke verwerfen.

use std::io::{self, ErrorKind, Read};

/// Version des Protokolls. Neue Befehle dürfen dazukommen, die bestehenden bleiben, wie sie sind.
pub const PROTOCOL: u32 = 1;
/// größter erlaubter Rahmen – Ausgabe geht in Stücken ≤ 64 KB, ein Replay ist höchstens so groß wie der Ringpuffer
pub const MAX_FRAME: usize = 32 << 20;

// Client → Host
/// `{"token", "protocol", "client"}` – muss der erste Rahmen sein, höchstens `HELLO_MAX` groß und binnen der
/// Handshake-Frist. Statt `token` kann `{"cleanupToken", …}` kommen („nur aufräumen“): Ist kein Client verbunden,
/// beendet der Host Sessions und sich selbst wie bei SHUTDOWN, sonst schließt er die Verbindung. Ein älterer Host
/// kennt `cleanupToken` nicht, sieht kein `token` und lehnt ab – er tut also nichts.
pub const HELLO: u8 = 0x01;
/// größter Rahmen vor der Anmeldung (der HELLO ist wenige hundert Bytes groß)
pub const HELLO_MAX: usize = 4096;
/// `{"req", "cmdline", "cwd", "env": {…}, "cols", "rows", "meta", "ring"}`
pub const SPAWN: u8 = 0x02;
/// `[id u32][Bytes]` – Eingabe
pub const WRITE: u8 = 0x03;
/// `[id u32][cols u16][rows u16]`
pub const RESIZE: u8 = 0x04;
/// `[id u32]` – alles beenden, was an der Konsole der Session hängt
pub const KILL: u8 = 0x05;
/// `{"req"}`
pub const LIST: u8 = 0x06;
/// `[id u32][ab u64]` – Antwort: REPLAY, danach laufende Ausgabe
pub const ATTACH: u8 = 0x07;
/// `[id u32]` – keine Ausgabe mehr an diesen Client, die Session läuft weiter
pub const DETACH: u8 = 0x08;
/// leer – alle Sessions beenden, dann endet der Host
pub const SHUTDOWN: u8 = 0x09;

// Host → Client
/// `{"protocol", "version", "pid", "sessions"}`
pub const HELLO_OK: u8 = 0x81;
/// `{"req", "id", "pid"}`
pub const SPAWNED: u8 = 0x82;
/// `[id u32][Stelle u64][Bytes]` – laufende Ausgabe
pub const DATA: u8 = 0x83;
/// `[id u32][Code u32]` – kommt nach der letzten Ausgabe. Der Code wie von GetExitCodeProcess (so meldet ihn auch
/// node-pty); `UNKNOWN` für eine Session, die der Host nicht kennt
pub const EXIT: u8 = 0x84;
pub const UNKNOWN: u32 = u32::MAX;
/// `{"req", "sessions": […]}`
pub const LISTED: u8 = 0x86;
/// `[id u32][Stelle u64][Bytes]` – Antwort auf ATTACH: der Ringpuffer ab der gewünschten Stelle (auch leer)
pub const REPLAY: u8 = 0x87;
/// leer – Antwort auf SHUTDOWN, kurz bevor der Host endet
pub const BYE: u8 = 0x89;
/// `{"req", "message", "code"}`
pub const ERROR: u8 = 0x8F;

/// Rahmen mit beliebigen Nutzdaten
pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(5 + payload.len());
    f.extend_from_slice(&(payload.len() as u32 + 1).to_le_bytes());
    f.push(kind);
    f.extend_from_slice(payload);
    f
}

/// Rahmen mit JSON
pub fn json(kind: u8, v: &serde_json::Value) -> Vec<u8> {
    frame(kind, v.to_string().as_bytes())
}

/// Ausgabe einer Session ab Stelle `offset` – derselbe Aufbau für DATA und REPLAY
pub fn output(kind: u8, id: u32, offset: u64, bytes: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(17 + bytes.len());
    f.extend_from_slice(&((13 + bytes.len()) as u32).to_le_bytes());
    f.push(kind);
    f.extend_from_slice(&id.to_le_bytes());
    f.extend_from_slice(&offset.to_le_bytes());
    f.extend_from_slice(bytes);
    f
}

pub fn exit(id: u32, code: u32) -> Vec<u8> {
    let mut p = [0u8; 8];
    p[..4].copy_from_slice(&id.to_le_bytes());
    p[4..].copy_from_slice(&code.to_le_bytes());
    frame(EXIT, &p)
}

/// Liest einen Rahmen. `Ok(None)`: Die Gegenseite hat an einer Rahmengrenze sauber geschlossen.
pub fn read_frame(r: &mut impl Read) -> io::Result<Option<(u8, Vec<u8>)>> {
    read_frame_max(r, MAX_FRAME)
}

/// Wie `read_frame`, aber mit eigener Obergrenze – vor der Anmeldung darf ein Rahmen nur klein sein
pub fn read_frame_max(r: &mut impl Read, max: usize) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut len = [0u8; 4];
    if !read_or_eof(r, &mut len)? {
        return Ok(None);
    }
    let len = u32::from_le_bytes(len) as usize;
    if len == 0 || len > max.min(MAX_FRAME) {
        return Err(io::Error::new(ErrorKind::InvalidData, format!("Rahmenlänge {len}")));
    }
    let mut kind = [0u8; 1];
    r.read_exact(&mut kind)?;
    let mut payload = vec![0u8; len - 1];
    r.read_exact(&mut payload)?;
    Ok(Some((kind[0], payload)))
}

/// Füllt `buf` ganz; false, wenn die Verbindung endet, bevor das erste Byte da ist
fn read_or_eof(r: &mut impl Read, buf: &mut [u8]) -> io::Result<bool> {
    let mut got = 0;
    while got < buf.len() {
        match r.read(&mut buf[got..]) {
            Ok(0) if got == 0 => return Ok(false),
            Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

pub fn u16_at(p: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(p.get(at..at + 2)?.try_into().ok()?))
}

pub fn u32_at(p: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(p.get(at..at + 4)?.try_into().ok()?))
}

pub fn u64_at(p: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_le_bytes(p.get(at..at + 8)?.try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// liefert immer nur ein Byte – wie ein Socket, der Rahmen zerstückelt
    struct Trickle<'a>(&'a [u8]);
    impl Read for Trickle<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.0.is_empty() || buf.is_empty() {
                return Ok(0);
            }
            buf[0] = self.0[0];
            self.0 = &self.0[1..];
            Ok(1)
        }
    }

    #[test]
    fn rahmen_hin_und_zurueck_auch_zerstueckelt() {
        let mut wire = frame(SPAWN, br#"{"req":1}"#);
        wire.extend(output(DATA, 7, 1 << 40, b"hallo"));
        wire.extend(exit(7, UNKNOWN));
        wire.extend(frame(SHUTDOWN, &[]));
        let mut r = Trickle(&wire);
        assert_eq!(read_frame(&mut r).unwrap(), Some((SPAWN, br#"{"req":1}"#.to_vec())));
        let (k, p) = read_frame(&mut r).unwrap().unwrap();
        assert_eq!((k, u32_at(&p, 0), u64_at(&p, 4), &p[12..]), (DATA, Some(7), Some(1 << 40), &b"hallo"[..]));
        let (k, p) = read_frame(&mut r).unwrap().unwrap();
        assert_eq!((k, u32_at(&p, 0), u32_at(&p, 4)), (EXIT, Some(7), Some(UNKNOWN)));
        assert_eq!(read_frame(&mut r).unwrap(), Some((SHUTDOWN, vec![])));
        assert_eq!(read_frame(&mut r).unwrap(), None);
    }

    #[test]
    fn abgebrochener_rahmen_ist_ein_fehler() {
        let wire = output(DATA, 1, 0, b"abcdef");
        let err = read_frame(&mut &wire[..wire.len() - 2]).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::UnexpectedEof);
        assert_eq!(read_frame(&mut &wire[..2]).unwrap_err().kind(), ErrorKind::UnexpectedEof);
    }

    #[test]
    fn unsinnige_laengen_werden_abgelehnt() {
        assert_eq!(read_frame(&mut &[0u8, 0, 0, 0, 1][..]).unwrap_err().kind(), ErrorKind::InvalidData);
        let huge = ((MAX_FRAME + 1) as u32).to_le_bytes();
        assert_eq!(read_frame(&mut &huge[..]).unwrap_err().kind(), ErrorKind::InvalidData);
    }

    #[test]
    fn eigene_obergrenze_gilt_vor_dem_lesen_der_nutzdaten() {
        // 5000 > 4096: abgelehnt, ohne dass die Nutzdaten da sein müssen (nur der Längenkopf liegt an)
        let head = 5000u32.to_le_bytes();
        assert_eq!(read_frame_max(&mut &head[..], 4096).unwrap_err().kind(), ErrorKind::InvalidData);
        let ok = frame(HELLO, b"{}");
        assert_eq!(read_frame_max(&mut &ok[..], 4096).unwrap(), Some((HELLO, b"{}".to_vec())));
        // die Obergrenze kann MAX_FRAME nie überschreiten
        let huge = ((MAX_FRAME + 1) as u32).to_le_bytes();
        assert_eq!(read_frame_max(&mut &huge[..], usize::MAX).unwrap_err().kind(), ErrorKind::InvalidData);
    }

    #[test]
    fn felder_ausserhalb_der_nutzdaten_sind_none() {
        assert_eq!(u32_at(&[1, 2, 3], 0), None);
        assert_eq!(u16_at(&[1, 2, 3], 1), Some(0x0302));
        assert_eq!(u64_at(&[0; 9], 2), None);
    }
}
