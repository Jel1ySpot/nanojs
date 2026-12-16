use std::ffi::{c_char, c_int, CStr};
use std::sync::OnceLock;

static ARGS: OnceLock<(usize, usize)> = OnceLock::new();

// glibc passes the original argument vector to executable constructors.
#[used]
#[link_section = ".init_array"]
static CAPTURE: unsafe extern "C" fn(c_int, *const *mut c_char, *const *mut c_char) = capture;

unsafe extern "C" fn capture(argc: c_int, argv: *const *mut c_char, _: *const *mut c_char) {
    if argc <= 0 {
        return;
    }
    let start = *argv as usize;
    let mut end = start;
    for i in 0..argc as usize {
        let arg = *argv.add(i);
        if arg as usize != end {
            break;
        }
        end += CStr::from_ptr(arg).to_bytes_with_nul().len();
    }
    let _ = ARGS.set((start, end - start));
}

pub(crate) fn set(mut title: String) -> String {
    let Some(&(start, len)) = ARGS.get() else {
        return title;
    };
    let mut end = title.find('\0').unwrap_or(title.len()).min(len - 1);
    while !title.is_char_boundary(end) {
        end -= 1;
    }
    title.truncate(end);
    // SAFETY: only the main thread writes the captured, writable argv span.
    // CLI parsing has finished; workers read their owned copy of argv.
    unsafe {
        let ptr = start as *mut u8;
        std::ptr::copy_nonoverlapping(title.as_ptr(), ptr, end);
        std::ptr::write_bytes(ptr.add(end), 0, len - end);
        libc::prctl(libc::PR_SET_NAME, ptr, 0, 0, 0);
    }
    title
}
