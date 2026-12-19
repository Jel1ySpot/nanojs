//! Wait on a process object, preserving the full Windows exit code.
use std::io::{self, PipeReader, PipeWriter};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::os::windows::process::ExitStatusExt;
use std::process::ExitStatus;
use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::*;

pub struct Child {
    // Unregister the job before releasing the process handle that pins its PID.
    pub(super) _group: Option<super::Group>,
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
        super::super::wait::signaled(&self.process).await?;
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
