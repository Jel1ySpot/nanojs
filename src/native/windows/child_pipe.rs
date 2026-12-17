//! Anonymous stdio pipes must remain synchronous for Windows redirection.
//! A blocked child read cannot occupy the shared filesystem pool: a write
//! to stdin on that same pool may be the only way to make progress.
use std::io::{self, PipeReader, Read};
use std::os::windows::io::AsRawHandle;
use std::thread::JoinHandle;

pub(in crate::native) struct Reader {
    pipe: PipeReader,
    pump: Option<Pump>,
}

struct Pump {
    rx: async_channel::Receiver<io::Result<Vec<u8>>>,
    thread: JoinHandle<()>,
}

impl Reader {
    pub(in crate::native) fn new(pipe: PipeReader) -> Self {
        Self { pipe, pump: None }
    }
    pub(in crate::native) fn try_clone(&self) -> io::Result<PipeReader> {
        self.pipe.try_clone()
    }

    pub(in crate::native) async fn read(&mut self, size: usize) -> io::Result<Vec<u8>> {
        if self.pump.is_none() {
            let mut input = self.pipe.try_clone()?;
            let (tx, rx) = async_channel::bounded(1);
            let thread = std::thread::Builder::new()
                .name("nanojs-child-read".into())
                .stack_size(256 * 1024)
                .spawn(move || {
                    while !tx.is_closed() {
                        let mut buffer = vec![0; size];
                        let result = match input.read(&mut buffer) {
                            Ok(n) => {
                                buffer.truncate(n);
                                Ok(buffer)
                            }
                            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                            Err(e) => Err(e),
                        };
                        let eof = !matches!(&result,Ok(b) if !b.is_empty());
                        if tx.send_blocking(result).is_err() || eof {
                            break;
                        }
                    }
                })?;
            self.pump = Some(Pump { rx, thread });
        }
        self.pump
            .as_ref()
            .unwrap()
            .rx
            .recv()
            .await
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))?
    }
}

impl Drop for Pump {
    fn drop(&mut self) {
        self.rx.close();
        // SAFETY: this thread belongs exclusively to the reader. Its
        // JoinHandle stays live until after cancellation. No JS crosses threads.
        unsafe {
            windows_sys::Win32::System::IO::CancelSynchronousIo(self.thread.as_raw_handle());
        }
    }
}
