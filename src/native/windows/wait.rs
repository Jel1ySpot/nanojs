//! Cancellable thread-pool wait shared by child processes and IPC writes.
use std::ffi::c_void;
use std::io;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use windows_sys::Win32::System::Threading::*;

pub(super) async fn signaled(handle: &OwnedHandle) -> io::Result<()> {
    let (sender, receiver) = async_channel::bounded::<()>(1);
    let sender = Box::new(sender);
    // SAFETY: this registration borrows the handle and sender. The
    // guard disarms and joins its callback before either can be dropped,
    // including when the event loop cancels this future.
    let registration = unsafe {
        let wait = CreateThreadpoolWait(
            Some(ready),
            std::ptr::from_ref(&*sender).cast_mut().cast(),
            null(),
        );
        if wait == 0 {
            return Err(io::Error::last_os_error());
        }
        SetThreadpoolWait(wait, handle.as_raw_handle(), null());
        Registration(wait)
    };
    receiver
        .recv()
        .await
        .map_err(|_| io::ErrorKind::BrokenPipe)?;
    drop(registration);
    Ok(())
}

struct Registration(PTP_WAIT);

unsafe extern "system" fn ready(
    _: PTP_CALLBACK_INSTANCE,
    context: *mut c_void,
    _: PTP_WAIT,
    _: u32,
) {
    // SAFETY: signaled keeps the sender alive through WaitForThreadpoolWaitCallbacks.
    let sender = unsafe { &*context.cast::<async_channel::Sender<()>>() };
    let _ = sender.try_send(());
}

impl Drop for Registration {
    fn drop(&mut self) {
        // SAFETY: one registration owns each wait. The callback never blocks.
        unsafe {
            SetThreadpoolWait(self.0, null_mut(), null());
            WaitForThreadpoolWaitCallbacks(self.0, 1);
            CloseThreadpoolWait(self.0);
        }
    }
}
