//! IPC callbacks need the result of this write. mio's NamedPipe::flush
//! is a no-op and a failed overlapped write surfaces on the *next* write.
use super::Pipe;
use std::cell::UnsafeCell;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use windows_sys::Win32::{
    Foundation::ERROR_IO_PENDING,
    Storage::FileSystem::WriteFile,
    System::{
        Threading::CreateEventW,
        IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
    },
};

struct Write<'a> {
    pipe: &'a Pipe,
    data: &'a [u8],
    event: OwnedHandle,
    op: Box<UnsafeCell<OVERLAPPED>>,
    pending: bool,
}

impl Drop for Write<'_> {
    fn drop(&mut self) {
        if self.pending {
            let mut n = 0;
            // SAFETY: the operation, event and input remain alive until
            // cancellation or a racing completion has been acknowledged.
            unsafe {
                let pipe = self.pipe.0.pipe.as_raw_handle();
                CancelIoEx(pipe, self.op.get());
                GetOverlappedResult(pipe, self.op.get(), &mut n, 1);
            }
        }
    }
}

impl Pipe {
    pub(in crate::native) async fn send_frame(&self, data: &[u8]) -> io::Result<()> {
        // SAFETY: no name or attributes, and one owned manual-reset event.
        let event = unsafe {
            let handle = CreateEventW(null(), 1, 0, null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            OwnedHandle::from_raw_handle(handle)
        };
        // The low bit requests event-only completion. mio must never see
        // a completion packet containing an OVERLAPPED it does not own.
        let mut op = OVERLAPPED::default();
        op.hEvent = event.as_raw_handle().map_addr(|p| p | 1);
        let mut request = Write {
            pipe: self,
            data,
            event,
            op: Box::new(UnsafeCell::new(op)),
            pending: false,
        };
        let pipe = self.0.pipe.as_raw_handle();
        let mut n = 0;
        // SAFETY: a channel serializes sends. The input is frame-size
        // bounded and the boxed OVERLAPPED never moves during the operation.
        if unsafe {
            WriteFile(
                pipe,
                request.data.as_ptr(),
                request.data.len() as u32,
                &mut n,
                request.op.get(),
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
            request.pending = true;
            super::super::wait::signaled(&request.event).await?;
            // SAFETY: the event is unique to the operation and signaled.
            let ok = unsafe { GetOverlappedResult(pipe, request.op.get(), &mut n, 0) };
            request.pending = false;
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        if n as usize != data.len() {
            return Err(io::ErrorKind::WriteZero.into());
        }
        Ok(())
    }
}
