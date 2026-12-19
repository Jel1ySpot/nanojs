//! Console state belongs to the context that enabled raw input.
use std::io;
use std::os::windows::io::{AsRawHandle, OwnedHandle, RawHandle};
use windows_sys::Win32::System::Console::{
    GetConsoleMode, GetConsoleScreenBufferInfo, GetNumberOfConsoleInputEvents, SetConsoleMode,
    CONSOLE_SCREEN_BUFFER_INFO, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT,
    ENABLE_PROCESSED_OUTPUT, ENABLE_VIRTUAL_TERMINAL_INPUT, ENABLE_VIRTUAL_TERMINAL_PROCESSING,
};

pub(in crate::native) fn window_size(fd: i32) -> io::Result<(u16, u16)> {
    let output = descriptor(if fd == 0 { 1 } else { fd })?;
    let handle = output.as_raw_handle();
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

pub(in crate::native) fn descriptor(fd: i32) -> io::Result<OwnedHandle> {
    use std::os::windows::io::AsHandle;
    match fd {
        0 => io::stdin().as_handle().try_clone_to_owned(),
        1 => io::stdout().as_handle().try_clone_to_owned(),
        2 => io::stderr().as_handle().try_clone_to_owned(),
        _ => super::super::fs::handles::duplicate(fd as u32).map(Into::into),
    }
}

fn mode(handle: RawHandle) -> io::Result<u32> {
    let mut flags = 0;
    // SAFETY: the caller keeps the handle alive and flags is writable.
    if unsafe { GetConsoleMode(handle, &mut flags) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(flags)
    }
}

pub(in crate::native) fn terminal(fd: i32) -> bool {
    descriptor(fd).and_then(|h| mode(h.as_raw_handle())).is_ok()
}

fn direction(handle: RawHandle, input: bool) -> bool {
    // GetConsoleMode accepts both kinds of handles; the mode bits overlap.
    // SAFETY: both calls query a borrowed handle with writable output storage.
    unsafe {
        if input {
            GetNumberOfConsoleInputEvents(handle, &mut 0) != 0
        } else {
            GetConsoleScreenBufferInfo(handle, &mut CONSOLE_SCREEN_BUFFER_INFO::default()) != 0
        }
    }
}
pub(in crate::native) fn input(fd: i32) -> bool {
    !matches!(fd, 1 | 2) && descriptor(fd).is_ok_and(|h| direction(h.as_raw_handle(), true))
}
pub(in crate::native) struct ConsoleMode(OwnedHandle, Option<u32>);
impl ConsoleMode {
    pub(in crate::native) fn enable(fd: i32, raw: bool) -> io::Result<Self> {
        let handle = descriptor(fd)?;
        let h = handle.as_raw_handle();
        if !direction(h, raw) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let previous = mode(h)?;
        let base = if raw {
            previous & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT)
        } else {
            previous | ENABLE_PROCESSED_OUTPUT
        };
        let vt = if raw {
            ENABLE_VIRTUAL_TERMINAL_INPUT
        } else {
            ENABLE_VIRTUAL_TERMINAL_PROCESSING
        };
        // stdout and stderr may share a screen buffer. Only the guard
        // that actually changes the mode is responsible for restoring it.
        if base | vt == previous {
            return Ok(Self(handle, None));
        }
        // SAFETY: both mode changes target the same owned console handle.
        // Older console hosts reject VT flags but can still provide raw input.
        if unsafe { SetConsoleMode(h, base | vt) } == 0
            && (!raw || unsafe { SetConsoleMode(h, base) } == 0)
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(handle, Some(previous)))
    }
}
impl Drop for ConsoleMode {
    fn drop(&mut self) {
        // SAFETY: self retains the duplicate until after restoration.
        if let Some(original) = self.1 {
            unsafe { SetConsoleMode(self.0.as_raw_handle(), original) };
        }
    }
}
