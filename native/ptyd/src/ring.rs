//! Ringpuffer für die letzte Ausgabe einer Session. Daraus bekommt eine neu gestartete App, was sie verpasst hat.
//! Er zählt alle Bytes mit (`end`), damit ein Client genau dort weiterlesen kann, wo er aufgehört hat.

use std::collections::VecDeque;

/// so weit sucht `since` nach einer Zeilengrenze, wenn der Anfang fehlt
const LINE_SEARCH: usize = 4096;

pub struct Ring {
    buf: VecDeque<u8>,
    cap: usize,
    /// Stelle hinter dem letzten Byte, gezählt seit dem Start der Session
    end: u64,
}

impl Ring {
    pub fn new(cap: usize) -> Self {
        Self { buf: VecDeque::new(), cap: cap.max(1), end: 0 }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.end += data.len() as u64;
        let data = &data[data.len().saturating_sub(self.cap)..];
        let over = (self.buf.len() + data.len()).saturating_sub(self.cap);
        self.buf.drain(..over);
        self.buf.extend(data);
    }

    pub fn end(&self) -> u64 {
        self.end
    }

    /// Stelle des ältesten Bytes, das noch da ist
    pub fn start(&self) -> u64 {
        self.end - self.buf.len() as u64
    }

    /// Alles ab Stelle `from` samt der Stelle, an der es beginnt. Ist `from` schon aus dem Puffer gefallen, beginnt es
    /// an der ersten Zeilengrenze – sonst stünde vorn ein halbes Steuerzeichen oder ein halbes UTF-8-Zeichen.
    pub fn since(&self, from: u64) -> (u64, Vec<u8>) {
        let start = self.start();
        let skip = if from < start { clean_start(&self.buf) } else { (from - start).min(self.buf.len() as u64) as usize };
        let (a, b) = self.buf.as_slices();
        let mut out = Vec::with_capacity(self.buf.len() - skip);
        if skip < a.len() {
            out.extend_from_slice(&a[skip..]);
            out.extend_from_slice(b);
        } else {
            out.extend_from_slice(&b[skip - a.len()..]);
        }
        (start + skip as u64, out)
    }
}

/// Wie viele Bytes vorn wegfallen: bis hinter die erste Zeilengrenze, ohne Zeilengrenze nur angeschnittene UTF-8-Zeichen
fn clean_start(buf: &VecDeque<u8>) -> usize {
    if let Some(nl) = buf.iter().take(LINE_SEARCH).position(|&b| b == b'\n') {
        return nl + 1;
    }
    buf.iter().take(3).take_while(|&&b| b & 0xC0 == 0x80).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn haelt_alles_solange_es_passt() {
        let mut r = Ring::new(16);
        r.push(b"hallo ");
        r.push(b"welt");
        assert_eq!((r.start(), r.end()), (0, 10));
        assert_eq!(r.since(0), (0, b"hallo welt".to_vec()));
        assert_eq!(r.since(6), (6, b"welt".to_vec()));
        assert_eq!(r.since(10), (10, vec![]));
        // ein Client, der schon weiter ist, bekommt nichts doppelt
        assert_eq!(r.since(99), (10, vec![]));
    }

    #[test]
    fn uebergelaufen_beginnt_das_replay_an_einer_zeilengrenze() {
        let mut r = Ring::new(12);
        r.push(b"eins\nzwei\ndrei\nvier");
        assert_eq!((r.start(), r.end()), (7, 19));
        // verlangt ab 0, da ist aber nur noch "ei\ndrei\nvier": erst ab "drei"
        assert_eq!(r.since(0), (10, b"drei\nvier".to_vec()));
        // eine Stelle, die noch da ist, kommt genau
        assert_eq!(r.since(8), (8, b"i\ndrei\nvier".to_vec()));
    }

    #[test]
    fn grosses_stueck_behaelt_nur_das_ende() {
        let mut r = Ring::new(4);
        r.push(b"x");
        r.push(b"abcdefgh");
        assert_eq!((r.start(), r.end()), (5, 9));
        assert_eq!(r.since(5), (5, b"efgh".to_vec()));
    }

    #[test]
    fn ohne_zeilengrenze_kein_halbes_utf8_zeichen() {
        let mut r = Ring::new(4);
        r.push("aaä€".as_bytes()); // 2 + 2 + 3 Bytes → übrig: das zweite Byte von ä und das ganze €
        let (at, bytes) = r.since(0);
        assert_eq!(String::from_utf8(bytes).unwrap(), "€");
        assert_eq!(at, 4);
    }

    #[test]
    fn ueber_die_naht_des_rings_hinweg() {
        let mut r = Ring::new(8);
        for chunk in [&b"0123"[..], b"4567", b"89", b"ab"] {
            r.push(chunk);
        }
        assert_eq!(r.since(4), (4, b"456789ab".to_vec()));
        assert_eq!(r.since(9), (9, b"9ab".to_vec()));
    }
}
