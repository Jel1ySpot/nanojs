//! Console state belongs to the context that enabled raw input.
use std::io;
use std::os::windows::io::AsRawHandle;
use windows_sys::Win32::System::Console::{
    GetConsoleMode, GetConsoleScreenBufferInfo, SetConsoleMode, CONSOLE_SCREEN_BUFFER_INFO,
    ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT,
};

pub(in crate::native) fn window_size(fd: i32) -> io::Result<(u16, u16)> {
    let handle = match fd {
        0 | 1 => io::stdout().as_raw_handle(),
        2 => io::stderr().as_raw_handle(),
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    };
    let mut info = CONSOLE_SCREEN_BUFFER_INFO::default();
    // SAFETY: the process owns the standard handle and info is writable.
    if unsafe { GetConsoleScreenBufferInfo(handle, &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let rect = info.srWindow;
    Ok((
        (rect.Right - rect.Left + 1) as u16,
        (rect.Bottom - rect.Top + 1) as u16,
    ))
}

#[derive(Default)]
pub(in crate::native) struct InputMode(Option<u32>);

impl InputMode {
    pub(in crate::native) fn set_raw(&mut self, enabled: bool) -> io::Result<()> {
        if enabled == self.0.is_some() {
            return Ok(());
        }
        let input = io::stdin().as_raw_handle();
        let mut mode = 0;
        // SAFETY: the process owns stdin and mode is writable for this call.
        if unsafe { GetConsoleMode(input, &mut mode) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let next = self
            .0
            .unwrap_or(mode & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT));
        // SAFETY: use the same borrowed console handle and preserve unrelated flags.
        if unsafe { SetConsoleMode(input, next) } == 0 {
            return Err(io::Error::last_os_error());
        }
        self.0 = enabled.then_some(mode);
        Ok(())
    }
}

impl Drop for InputMode {
    fn drop(&mut self) {
        let _ = self.set_raw(false);
    }
}
