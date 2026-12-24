//! Batch glibc heap scans across engines, including compilation workers.
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

const BATCH: usize = 16 * 1024 * 1024;

fn due(pending: &AtomicUsize, bytes: usize) -> bool {
    // Only the counter is shared. One large release requires just one scan.
    let mut previous = pending.load(Relaxed);
    loop {
        let total = previous.saturating_add(bytes);
        let next = if total >= BATCH { 0 } else { total };
        match pending.compare_exchange_weak(previous, next, Relaxed, Relaxed) {
            Ok(_) => return total >= BATCH,
            Err(current) => previous = current,
        }
    }
}

pub(super) fn released(bytes: usize) {
    static PENDING: AtomicUsize = AtomicUsize::new(0);
    if due(&PENDING, bytes) {
        // SAFETY: glibc accepts zero padding and synchronizes its own arenas.
        // The code map has already been freed. Returning pages is best effort.
        unsafe { libc::malloc_trim(0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_small_releases_and_resets_after_large_ones() {
        let pending = AtomicUsize::new(0);
        assert!(!due(&pending, BATCH - 1));
        assert!(due(&pending, 1));
        assert!(!due(&pending, 1));
        assert!(due(&pending, usize::MAX));
        assert_eq!(pending.load(Relaxed), 0);
    }

    #[test]
    fn reports_code_only_after_the_last_owner_drops() {
        static RELEASED: AtomicUsize = AtomicUsize::new(0);
        let mut config = wasmi::Config::default();
        config.on_code_release(|bytes| {
            RELEASED.fetch_add(bytes, Relaxed);
        });
        let engine = wasmi::Engine::new(&config);
        let bytes = b"\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x0a\x04\x01\x02\0\x0b";
        let module = wasmi::Module::new(&engine, bytes).unwrap();
        drop(engine);
        assert_eq!(RELEASED.load(Relaxed), 0);
        drop(module);
        assert!(RELEASED.load(Relaxed) > 0);
    }
}
