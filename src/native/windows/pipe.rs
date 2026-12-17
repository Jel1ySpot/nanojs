//! Bridge mio's overlapped named pipes to the runtime's futures. The IOCP
//! thread only wakes tasks. All JS delivery stays on the owning event loop.
mod frame;
use futures_lite::io::{AsyncRead, AsyncWrite};
use futures_util::task::AtomicWaker;
use mio::{windows::NamedPipe, Events, Interest, Registry, Token};
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    net::Shutdown,
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle},
    },
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, LazyLock, Mutex, OnceLock, Weak,
    },
    task::{Context, Poll},
};
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE, Storage::FileSystem::*, System::Pipes::*,
};

// Construct the security descriptor before publishing a new instance.
// FILE_GENERIC_WRITE includes FILE_CREATE_PIPE_INSTANCE. Grant data
// access individually so clients cannot create a competing server.
#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct Access {
    read: bool,
    write: bool,
}
struct Security(windows_sys::Win32::Security::SECURITY_ATTRIBUTES);
impl Drop for Security {
    fn drop(&mut self) {
        // SAFETY: ConvertStringSecurityDescriptor allocates with LocalAlloc.
        unsafe {
            windows_sys::Win32::Foundation::LocalFree(self.0.lpSecurityDescriptor);
        }
    }
}
impl Access {
    fn security(self) -> io::Result<Option<Security>> {
        use windows_sys::Win32::Security::{Authorization::*, SECURITY_ATTRIBUTES};
        if !self.read && !self.write {
            return Ok(None);
        }
        let mut mask = 0x0012_0000u32; // SYNCHRONIZE | READ_CONTROL
        if self.read {
            mask |= FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_READ_EA;
        }
        if self.write {
            mask |= FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA;
        }
        let sddl: Vec<_> = format!("D:P(A;;FA;;;SY)(A;;FA;;;OW)(A;;0x{mask:x};;;WD)")
            .encode_utf16()
            .chain([0])
            .collect();
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            ..Default::default()
        };
        // SAFETY: the UTF-16 descriptor is terminated. The output pointer
        // is owned by Security until CreateNamedPipeW returns.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut attributes.lpSecurityDescriptor,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Some(Security(attributes)))
    }
}
#[derive(Default)]
struct Ready {
    read: AtomicWaker,
    write: AtomicWaker,
    connected: AtomicBool,
    writing: AtomicBool,
}

struct Driver {
    registry: Registry,
    slots: Arc<Mutex<HashMap<Token, Arc<Ready>>>>,
}

static DRIVER: LazyLock<io::Result<Driver>> = LazyLock::new(|| {
    let mut poll = mio::Poll::new()?;
    let driver = Driver {
        registry: poll.registry().try_clone()?,
        slots: Default::default(),
    };
    let slots = driver.slots.clone();
    std::thread::Builder::new()
        .name("nanojs-pipes".into())
        .spawn(move || {
            let mut events = Events::with_capacity(128);
            loop {
                if let Err(error) = poll.poll(&mut events, None) {
                    if error.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    panic!("named pipe completion port: {error}");
                }
                for event in events.iter() {
                    let slot = slots.lock().unwrap().get(&event.token()).cloned();
                    if let Some(slot) = slot {
                        if event.is_writable() || event.is_error() {
                            slot.connected.store(true, Ordering::Release);
                            slot.writing.store(false, Ordering::Release);
                            slot.write.wake();
                            slot.read.wake();
                        }
                        if event.is_readable() || event.is_error() {
                            slot.read.wake();
                        }
                    }
                }
            }
        })?;
    Ok(driver)
});

// Win32 has no pipe half-close. For two local endpoints we can deliver
// EOF out of band once the peer consumes all bytes preceding shutdown.
// Only the pending listener instance is eligible, never private IPC pipes.
// Windows keeps the name alive while accepted instances exist. Track
// their lifetime separately from the exclusive right to listen.
#[derive(Default)]
struct Endpoint {
    pending: Weak<Registration>,
    listening: bool,
    accepted: usize,
    access: Access,
}
static ENDPOINTS: LazyLock<Mutex<HashMap<String, Endpoint>>> = LazyLock::new(Default::default);
fn pipe_key(name: &str) -> String {
    name[9..].to_ascii_lowercase()
}

#[derive(Default)]
struct HalfClose {
    peer: OnceLock<Weak<Registration>>,
    sent: AtomicU64,
    received: AtomicU64,
    end: OnceLock<u64>,
}
impl HalfClose {
    fn eof(&self) -> bool {
        self.end
            .get()
            .is_some_and(|end| self.received.load(Ordering::Acquire) >= *end)
    }
}
struct Registration {
    accepted: OnceLock<String>,
    half: HalfClose,
    pipe: NamedPipe,
    token: Token,
    ready: Arc<Ready>,
    closed: AtomicBool,
    peeked: Mutex<Option<u8>>,
}
impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(key) = self.accepted.get() {
            let mut endpoints = ENDPOINTS.lock().unwrap();
            if let Some(entry) = endpoints.get_mut(key) {
                entry.accepted -= 1;
                if entry.accepted == 0 && !entry.listening {
                    endpoints.remove(key);
                }
            }
        }
        if let Ok(driver) = &*DRIVER {
            driver.slots.lock().unwrap().remove(&self.token);
            let _ = driver.registry.deregister(&mut self.pipe);
        }
    }
}

#[derive(Clone)]
pub(in crate::native) struct Pipe(Arc<Registration>);

fn validate(name: &str) -> io::Result<()> {
    if name.contains('\0')
        || !name.get(..9).is_some_and(|prefix| {
            prefix.eq_ignore_ascii_case(r"\\.\pipe\") || prefix.eq_ignore_ascii_case(r"\\?\pipe\")
        })
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

impl Pipe {
    fn register(mut pipe: NamedPipe, server: bool) -> io::Result<Self> {
        static NEXT: AtomicUsize = AtomicUsize::new(1);
        let driver = DRIVER.as_ref().map_err(|e| io::Error::from(e.kind()))?;
        let token = Token(NEXT.fetch_add(1, Ordering::Relaxed));
        let ready = Arc::new(Ready::default());
        driver.slots.lock().unwrap().insert(token, ready.clone());
        if let Err(error) =
            driver
                .registry
                .register(&mut pipe, token, Interest::READABLE | Interest::WRITABLE)
        {
            driver.slots.lock().unwrap().remove(&token);
            return Err(error);
        }
        let result = Self(Arc::new(Registration {
            pipe,
            ready,
            token,
            accepted: Default::default(),
            half: Default::default(),
            peeked: Default::default(),
            closed: AtomicBool::new(false),
        }));
        if server {
            match result.0.pipe.connect() {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(result),
                Err(e) => return Err(e),
            }
        }
        result.0.ready.connected.store(true, Ordering::Release);
        Ok(result)
    }

    fn create(name: &str, first: bool, access: Access) -> io::Result<Self> {
        let handle = Self::server_handle(name, first, access)?;
        // SAFETY: mio takes exclusive ownership of the overlapped server.
        Self::register(
            unsafe { NamedPipe::from_raw_handle(handle.into_raw_handle()) },
            true,
        )
    }
    fn server_handle(name: &str, first: bool, access: Access) -> io::Result<OwnedHandle> {
        validate(name)?;
        let wide: Vec<_> = std::ffi::OsStr::new(name)
            .encode_wide()
            .chain([0])
            .collect();
        let flags = PIPE_ACCESS_DUPLEX
            | FILE_FLAG_OVERLAPPED
            | if first {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
        let security = access.security()?;
        // SAFETY: a NUL-terminated local name, live optional ACL and no inheritance.
        // Each successful handle is transferred to mio exactly once.
        let handle = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                flags,
                PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                security.as_ref().map_or(std::ptr::null(), |s| &s.0),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            let e = io::Error::last_os_error();
            if first && e.raw_os_error() == Some(5) {
                return Err(io::ErrorKind::AddrInUse.into());
            }
            return Err(e);
        }
        // SAFETY: CreateNamedPipeW transferred a valid owned handle.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    fn client_handle(name: &str) -> io::Result<OwnedHandle> {
        validate(name)?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_OVERLAPPED)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(name)?;
        Ok(file.into())
    }

    fn connect(name: &str) -> io::Result<Self> {
        Self::connected(Self::client_handle(name)?)
    }

    pub(in crate::native) fn connected(handle: OwnedHandle) -> io::Result<Self> {
        // SAFETY: each connected overlapped endpoint is registered with
        // exactly one completion port, in the process that uses it.
        Self::register(
            unsafe { NamedPipe::from_raw_handle(handle.into_raw_handle()) },
            false,
        )
    }

    pub(in crate::native) fn pair(name: &str) -> io::Result<(Self, OwnedHandle)> {
        // Opening the client before ConnectNamedPipe is a valid connection.
        // Keep it unregistered so the child can bind it to its own IOCP.
        let server = Self::server_handle(name, true, Access::default())?;
        let client = Self::client_handle(name)?;
        let mut pid = 0;
        // SAFETY: the server and output pointer remain live for this query.
        if unsafe { GetNamedPipeClientProcessId(server.as_raw_handle(), &mut pid) } == 0
            || pid != std::process::id()
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok((Self::connected(server)?, client))
    }

    fn listen_instance(
        name: &str,
        first: bool,
        access: Access,
        accepted: Option<&Self>,
    ) -> io::Result<Self> {
        validate(name)?;
        let key = pipe_key(name);
        let mut endpoints = ENDPOINTS.lock().unwrap();
        let mut exclusive = first;
        if let Some(entry) = endpoints.get(&key) {
            // The kernel reuses the DACL of the first instance. Never
            // join a live name with a different access policy.
            if entry.access != access || (accepted.is_none() && entry.listening) {
                return Err(io::ErrorKind::AddrInUse.into());
            }
            exclusive = false;
        }
        let pipe = Self::create(name, exclusive, access)?;
        let entry = endpoints.entry(key.clone()).or_default();
        entry.access = access;
        entry.pending = Arc::downgrade(&pipe.0);
        entry.listening = true;
        if let Some(previous) = accepted {
            if previous.0.accepted.set(key).is_ok() {
                entry.accepted += 1;
            }
        }
        Ok(pipe)
    }
    fn connect_instance(name: &str) -> io::Result<Self> {
        if let Err(error) = validate(name) {
            if name.contains('\0') || name.replace('/', "\\").starts_with(r"\\") {
                return Err(error);
            }
            // A regular filesystem entry is not a named pipe. Never open it
            // as a transport or probe arbitrary UNC shares and device paths.
            std::fs::symlink_metadata(name)?;
            return Err(io::Error::from_raw_os_error(10038));
        }
        let mut pending = ENDPOINTS.lock().unwrap();
        let pipe = Self::connect(name)?;
        if let Some(listener) = pending
            .get_mut(&pipe_key(name))
            .and_then(|entry| std::mem::take(&mut entry.pending).upgrade())
        {
            pipe.verify_server(std::process::id())?;
            let _ = listener.half.peer.set(Arc::downgrade(&pipe.0));
            let _ = pipe.0.half.peer.set(Arc::downgrade(&listener));
        }
        Ok(pipe)
    }
    pub(in crate::native) async fn connect_local(name: String) -> io::Result<Self> {
        match Self::connect_instance(&name) {
            Err(e) if e.raw_os_error() == Some(231) => {
                // Another client acquired the current instance. Wait on the
                // kernel notification off the JS thread, with a single deadline.
                blocking::unblock(move || {
                    let wide: Vec<_> = std::ffi::OsStr::new(&name)
                        .encode_wide()
                        .chain([0])
                        .collect();
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
                    loop {
                        let ms = deadline
                            .saturating_duration_since(std::time::Instant::now())
                            .as_millis();
                        if ms == 0 {
                            return Err(io::ErrorKind::TimedOut.into());
                        }
                        // SAFETY: the validated, terminated name lives for the call.
                        if unsafe { WaitNamedPipeW(wide.as_ptr(), ms as u32) } == 0 {
                            let error = io::Error::last_os_error();
                            return Err(if error.raw_os_error() == Some(121) {
                                io::ErrorKind::TimedOut.into()
                            } else {
                                error
                            });
                        }
                        match Self::connect_instance(&name) {
                            Err(e) if e.raw_os_error() == Some(231) => continue,
                            result => return result,
                        }
                    }
                })
                .await
            }
            result => result,
        }
    }

    // mio prefetches pipe bytes into its own read buffer. Peek through
    // that buffer, retaining the byte for the next AsyncRead call.
    pub(in crate::native) fn peek(&self) -> io::Result<Option<usize>> {
        if self.0.half.eof() {
            return Ok(Some(0));
        }
        let mut saved = self.0.peeked.lock().unwrap();
        if saved.is_some() {
            return Ok(Some(1));
        }
        let mut byte = [0];
        match (&self.0.pipe).read(&mut byte) {
            Ok(0) => Ok(Some(0)),
            Ok(_) => {
                *saved = Some(byte[0]);
                Ok(Some(1))
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(Some(0)),
            Err(e) => Err(e),
        }
    }

    pub(in crate::native) fn verify_server(&self, parent: u32) -> io::Result<()> {
        let mut pid = 0;
        // SAFETY: mio owns a live pipe and pid is a writable DWORD.
        if unsafe { GetNamedPipeServerProcessId(self.0.pipe.as_raw_handle(), &mut pid) } == 0
            || parent == 0
            || pid != parent
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(())
    }

    pub(in crate::native) fn poll_connected(&self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let ready = &self.0.ready;
        if !ready.connected.load(Ordering::Acquire) {
            ready.write.register(cx.waker());
            if !ready.connected.load(Ordering::Acquire) && !self.0.closed.load(Ordering::Acquire) {
                return Poll::Pending;
            }
        }
        if self.0.closed.load(Ordering::Acquire) {
            return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
        }
        match self.0.pipe.take_error()? {
            Some(e) => Poll::Ready(Err(e)),
            None => Poll::Ready(Ok(())),
        }
    }

    pub(in crate::native) fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        if how == Shutdown::Write {
            if let Some(peer) = self.0.half.peer.get().and_then(Weak::upgrade) {
                let _ = peer.half.end.set(self.0.half.sent.load(Ordering::Acquire));
                peer.ready.read.wake();
                return Ok(());
            }
        }
        self.0.closed.store(true, Ordering::Release);
        self.0.ready.read.wake();
        self.0.ready.write.wake();
        Ok(())
    }
}

impl AsyncRead for Pipe {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        self.0.ready.read.register(cx.waker());
        if self.0.closed.load(Ordering::Acquire) || self.0.half.eof() {
            return Poll::Ready(Ok(0));
        }
        if !self.0.ready.connected.load(Ordering::Acquire) {
            return Poll::Pending;
        }
        if !buf.is_empty() {
            if let Some(byte) = self.0.peeked.lock().unwrap().take() {
                buf[0] = byte;
                self.0.half.received.fetch_add(1, Ordering::Release);
                return Poll::Ready(Ok(1));
            }
        }
        match (&self.0.pipe).read(buf) {
            Ok(n) => {
                self.0.half.received.fetch_add(n as u64, Ordering::Release);
                Poll::Ready(Ok(n))
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Poll::Pending,
            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Poll::Ready(Ok(0)),
            result => Poll::Ready(result),
        }
    }
}
impl AsyncWrite for Pipe {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.0.ready.write.register(cx.waker());
        std::task::ready!(self.poll_connected(cx))?;
        // mio buffers one overlapped write. Its next writable event
        // signals completion, which must precede the IPC send callback.
        self.0.ready.writing.store(true, Ordering::Release);
        match (&self.0.pipe).write(buf) {
            Ok(n) => {
                self.0.half.sent.fetch_add(n as u64, Ordering::Release);
                Poll::Ready(Ok(n))
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Poll::Pending,
            result => Poll::Ready(result),
        }
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.0.ready.write.register(cx.waker());
        if self.0.closed.load(Ordering::Acquire) {
            return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
        }
        if self.0.ready.writing.load(Ordering::Acquire) {
            return Poll::Pending;
        }
        Poll::Ready((&self.0.pipe).flush())
    }
    fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(self.shutdown(Shutdown::Both))
    }
}

#[derive(Clone)]
pub(in crate::native) struct Listener {
    name: String,
    access: Access,
    pending: std::rc::Rc<std::cell::RefCell<Pipe>>,
}
impl Drop for Listener {
    fn drop(&mut self) {
        if std::rc::Rc::strong_count(&self.pending) == 1 {
            let mut endpoints = ENDPOINTS.lock().unwrap();
            let key = pipe_key(&self.name);
            if let Some(entry) = endpoints.get_mut(&key) {
                entry.listening = false;
                entry.pending = Weak::new();
                if entry.accepted == 0 {
                    endpoints.remove(&key);
                }
            }
        }
    }
}
impl Listener {
    pub(in crate::native) fn raw_handle(&self) -> std::os::windows::io::RawHandle {
        self.pending.borrow().0.pipe.as_raw_handle()
    }
    pub(in crate::native) fn bind(name: String) -> io::Result<Self> {
        Self::bind_access(name, false, false, true)
    }
    pub(in crate::native) fn bind_access(
        name: String,
        read: bool,
        write: bool,
        first: bool,
    ) -> io::Result<Self> {
        let access = Access { read, write };
        let pending = std::rc::Rc::new(std::cell::RefCell::new(Pipe::listen_instance(
            &name, first, access, None,
        )?));
        Ok(Self {
            name,
            pending,
            access,
        })
    }
    pub(in crate::native) async fn accept(&self) -> io::Result<Pipe> {
        let pipe = self.pending.borrow().clone();
        std::future::poll_fn(|cx| pipe.poll_connected(cx)).await?;
        self.pending.replace(Pipe::listen_instance(
            &self.name,
            false,
            self.access,
            Some(&pipe),
        )?);
        Ok(pipe)
    }
}
