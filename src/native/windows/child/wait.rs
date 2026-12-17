//! Wait on a process object, preserving the full Windows exit code.
use std::ffi::c_void;
use std::io::{self, PipeReader, PipeWriter};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::os::windows::process::ExitStatusExt;
use std::process::ExitStatus;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::*;

pub struct Child {
    pub process: OwnedHandle,
    pub(super) pid: u32,
    pub stdin: Option<PipeWriter>,
    pub stdout: Option<PipeReader>,
    pub stderr: Option<PipeReader>,
    pub(super) terminate: bool,
}

impl Child {
    pub fn id(&self) -> u32 {
        self.pid
    }

    pub fn kill(&self) -> io::Result<()> {
        // SAFETY: self owns this process handle until after the call.
        if unsafe { TerminateProcess(self.process.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn exit(&mut self) -> io::Result<ExitStatus> {
        self.terminate = false;
        let mut code = 0;
        // SAFETY: the process object is signaled, so even STILL_ACTIVE
        // is a legitimate exit code. The output is initialized on success.
        if unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(ExitStatus::from_raw(code))
    }

    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        // SAFETY: borrow the handle for this nonblocking check.
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => self.exit().map(Some),
            WAIT_TIMEOUT => Ok(None),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        // SAFETY: the child owns the handle for this synchronous wait.
        if unsafe { WaitForSingleObject(self.process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        self.exit()
    }

    pub async fn status(&mut self) -> io::Result<ExitStatus> {
        if let Some(status) = self.try_wait()? {
            return Ok(status);
        }
        let (sender, receiver) = async_channel::bounded::<()>(1);
        let sender = Box::new(sender);
        // SAFETY: this registration borrows the process and sender. The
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
            SetThreadpoolWait(wait, self.process.as_raw_handle(), null());
            Registration(wait)
        };
        receiver
            .recv()
            .await
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        drop(registration);
        self.exit()
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        if self.terminate {
            let _ = self.kill();
        }
    }
}

struct Registration(PTP_WAIT);

unsafe extern "system" fn ready(
    _: PTP_CALLBACK_INSTANCE,
    context: *mut c_void,
    _: PTP_WAIT,
    _: u32,
) {
    // SAFETY: status keeps the sender alive through WaitForThreadpoolWaitCallbacks.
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
