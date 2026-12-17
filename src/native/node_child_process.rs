//! `node:child_process` native bridge.
//!
//! Children are spawned with `async-process` (which uses the same `async-io`
//! reactor and reaper as the rest of nanojs). Only owned payloads cross task
//! boundaries: pipes stay in this module's per-context state, and the event
//! loop delivers bytes, exit records, and I/O errors as JavaScript values.
//!
//! Each spawned child is moved into the future returned by `wait()`. The
//! command is configured with `kill_on_drop(true)`, so dropping the event loop
//! (for example after `process.exit()` or a fatal error) terminates the child
//! and lets async-process reap it. Pipes are dropped separately so a child
//! blocked on I/O is not kept alive by its own descriptors.

use super::handle::HandleTable;
use std::cell::{Cell, RefCell};
use std::io::{self, Read, Write};
#[cfg(not(windows))]
use std::pin::Pin;
use std::process::{Child as StdChild, Command as StdCommand};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(not(windows))]
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(windows)]
use super::windows::child_pipe::Reader as Pipe;
#[cfg(unix)]
use async_io::Async;
use async_process::{Child, Command, Stdio};
#[cfg(not(windows))]
use async_process::{ChildStderr, ChildStdin, ChildStdout};
#[cfg(not(windows))]
use futures_lite::AsyncRead;
use futures_lite::{AsyncReadExt, AsyncWriteExt};
use rquickjs::{Array, Ctx, Exception, FromJs, IntoJs, Object, Result, TypedArray, Value};
#[cfg(windows)]
use std::io::PipeWriter as ChildStdin;

use crate::engine::event_loop::TaskDelivery;

const READ_CHUNK: usize = 64 * 1024;

const STDIO_PIPE: i32 = 0;
const STDIO_IGNORE: i32 = 1;
const STDIO_INHERIT: i32 = 2;

mod ipc;
mod signals;
mod spawn;
mod stdio;
mod sync;
use ipc::*;
use signals::*;
use spawn::*;
use stdio::*;
use sync::*;
#[cfg(not(windows))]
enum Pipe {
    Stdout(ChildStdout),
    Stderr(ChildStderr),
}

#[cfg(not(windows))]
impl AsyncRead for Pipe {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buffer: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Pipe::Stdout(stream) => Pin::new(stream).poll_read(cx, buffer),
            Pipe::Stderr(stream) => Pin::new(stream).poll_read(cx, buffer),
        }
    }
}

struct ChildHandle {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    process: std::os::windows::io::OwnedHandle,
    #[cfg(windows)]
    termination: Cell<Option<i32>>,
    exited: Cell<bool>,
    child: RefCell<Option<Child>>,
    stdin: RefCell<Option<ChildStdin>>,
    stdin_busy: Cell<bool>,
    stdin_closed: Cell<bool>,
    #[cfg(windows)]
    read_cancels: [super::handle::CancelToken; 2],
    stdout: RefCell<Option<Pipe>>,
    stdout_busy: Cell<bool>,
    stdout_eof: Cell<bool>,
    stderr: RefCell<Option<Pipe>>,
    stderr_busy: Cell<bool>,
    stderr_eof: Cell<bool>,
    /// Event-loop task that waits for the child. `ChildProcess.ref()` and
    /// `unref()` flip its liveness just like Node's process handle.
    wait_task: Cell<u64>,
    refed: Cell<bool>,
    ipc: Option<Rc<IpcChannel>>,
}

type PipeSlot<'a> = (&'a RefCell<Option<Pipe>>, &'a Cell<bool>, &'a Cell<bool>);

impl ChildHandle {
    #[cfg(windows)]
    fn read_cancel(&self, which: i32) -> &super::handle::CancelToken {
        &self.read_cancels[(which - 1) as usize]
    }
    fn pipe_slot(&self, which: i32) -> Option<PipeSlot<'_>> {
        match which {
            1 => Some((&self.stdout, &self.stdout_busy, &self.stdout_eof)),
            2 => Some((&self.stderr, &self.stderr_busy, &self.stderr_eof)),
            _ => None,
        }
    }
}

#[derive(Default)]
struct ChildData {
    handles: RefCell<HandleTable<Rc<ChildHandle>>>,
    child_ipc: RefCell<Option<Rc<IpcChannel>>>,
    #[cfg(unix)]
    pipes: RefCell<std::collections::HashMap<RawFd, OwnedFd>>,
    #[cfg(windows)]
    pipes: RefCell<std::collections::HashMap<i32, super::windows::pipe::Pipe>>,
}

fn lookup(ctx: &Ctx, id: f64) -> Result<Rc<ChildHandle>> {
    if !id.is_finite() || id < 1.0 {
        return Err(Exception::throw_type(ctx, "invalid child process handle"));
    }
    let all = super::state::<ChildData>(ctx);
    let found = all.handles.borrow().get(&(id as u64)).cloned();
    found.ok_or_else(|| Exception::throw_type(ctx, "child process handle is closed"))
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    #[cfg(unix)]
    super::state::<ChildData>(ctx)
        .child_ipc
        .replace(take_child_ipc());
    #[cfg(windows)]
    super::state::<ChildData>(ctx)
        .child_ipc
        .replace(take_child_ipc().map_err(|e| {
            crate::native::fs::throw(ctx, crate::native::fs::SysError::io("ipc", "", e))
        })?);
    #[cfg(windows)]
    if let Ok(descriptors) = std::env::var("NANOJS_IPC_PIPES") {
        std::env::remove_var("NANOJS_IPC_PIPES");
        if child_ipc(ctx).is_some() {
            let pipes = inherited_pipes(&descriptors).map_err(|e| {
                crate::native::fs::throw(ctx, crate::native::fs::SysError::io("pipe", "", e))
            })?;
            super::state::<ChildData>(ctx).pipes.replace(pipes);
        }
    }
    #[cfg(unix)]
    if let Ok(descriptors) = std::env::var("NANOJS_IPC_PIPES") {
        std::env::remove_var("NANOJS_IPC_PIPES");
        if child_ipc(ctx).is_some() {
            let state = super::state::<ChildData>(ctx);
            for fd in descriptors
                .split(',')
                .filter_map(|s| s.parse::<u16>().ok())
                .filter(|fd| *fd >= 3)
                .map(i32::from)
            {
                let Some(pipe) = take_inherited_socket(fd) else {
                    break;
                };
                state.pipes.borrow_mut().insert(fd, pipe);
            }
        }
    }
    let child_process = Object::new(ctx.clone())?;
    child_process.set("spawn", js_spawn)?;
    child_process.set("spawnSync", js_spawn_sync)?;
    child_process.set("wait", js_wait)?;
    child_process.set("read", js_read)?;
    child_process.set("write", js_write)?;
    child_process.set("endStdin", js_end_stdin)?;
    child_process.set("closeStdin", js_close_stdin)?;
    child_process.set("closeRead", js_close_read)?;
    child_process.set("kill", js_kill)?;
    child_process.set("setRef", js_set_ref)?;
    child_process.set("release", js_release)?;
    child_process.set("forkSupported", js_fork_supported)?;
    child_process.set("execPath", js_exec_path)?;
    child_process.set("ipcRead", js_ipc_read)?;
    child_process.set("ipcWrite", js_ipc_write)?;
    child_process.set("ipcClose", js_ipc_close)?;
    child_process.set("ipcSetRef", js_ipc_set_ref)?;
    child_process.set("ipcChildAvailable", js_ipc_child_available)?;
    child_process.set("ipcChildRead", js_ipc_child_read)?;
    child_process.set("ipcChildWrite", js_ipc_child_write)?;
    child_process.set("ipcChildClose", js_ipc_child_close)?;
    child_process.set("ipcChildSetRef", js_ipc_child_set_ref)?;
    child_process.set("installProcessIpc", js_install_process_ipc)?;
    Ok(child_process)
}

#[derive(Clone, Debug)]
struct ChildError {
    code: &'static str,
    message: String,
    errno: Option<i32>,
    syscall: &'static str,
    path: Option<String>,
}

impl ChildError {
    fn from_io(syscall: &'static str, path: Option<&str>, error: io::Error) -> Self {
        let code = error_code(&error);
        #[cfg(windows)]
        let code = if matches!(syscall, "spawn" | "spawnSync") && error.raw_os_error() == Some(267)
        {
            "ENOENT"
        } else {
            code
        };
        #[cfg(windows)]
        let (message, errno) = (
            super::windows::errno::message(code).to_owned(),
            Some(-super::windows::errno::number(code)),
        );
        #[cfg(not(windows))]
        let (message, errno) = (error.to_string(), error.raw_os_error());
        Self {
            code,
            message,
            errno,
            syscall,
            path: path.map(str::to_string),
        }
    }

    fn to_js_value<'js>(&self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let exception = Exception::from_message(
            ctx.clone(),
            &format!("{}{}: {}", self.syscall, error_target(self), self.message),
        )?;
        let object = exception.as_object();
        object.set("code", self.code)?;
        object.set("syscall", self.syscall)?;
        object.set("message", self.message.as_str())?;
        match self.errno {
            Some(value) => object.set("errno", value)?,
            None => object.set("errno", Value::new_null(ctx.clone()))?,
        }
        match &self.path {
            Some(path) => object.set("path", path.as_str())?,
            None => object.set("path", Value::new_null(ctx.clone()))?,
        }
        Ok(object.clone().into_value())
    }
}

fn error_target(error: &ChildError) -> String {
    match &error.path {
        Some(path) => format!(" '{}'", path),
        None => String::new(),
    }
}

fn error_code(error: &io::Error) -> &'static str {
    #[cfg(windows)]
    if let Some(code) = crate::native::windows::errno::code(error) {
        return code;
    }
    #[cfg(unix)]
    if let Some(raw) = error.raw_os_error() {
        let code = match raw {
            libc::EPERM => "EPERM",
            libc::ENOENT => "ENOENT",
            libc::EINTR => "EINTR",
            libc::EIO => "EIO",
            libc::ENXIO => "ENXIO",
            libc::E2BIG => "E2BIG",
            libc::ENOEXEC => "ENOEXEC",
            libc::EBADF => "EBADF",
            libc::ECHILD => "ECHILD",
            libc::EAGAIN => "EAGAIN",
            libc::ENOMEM => "ENOMEM",
            libc::EACCES => "EACCES",
            libc::EFAULT => "EFAULT",
            libc::ENOTDIR => "ENOTDIR",
            libc::EISDIR => "EISDIR",
            libc::EINVAL => "EINVAL",
            libc::ENFILE => "ENFILE",
            libc::EMFILE => "EMFILE",
            libc::ENOSPC => "ENOSPC",
            libc::EPIPE => "EPIPE",
            libc::ECONNRESET => "ECONNRESET",
            libc::ENOTCONN => "ENOTCONN",
            libc::ENAMETOOLONG => "ENAMETOOLONG",
            libc::ELOOP => "ELOOP",
            _ => "EIO",
        };
        return code;
    }

    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::InvalidData => "EINVAL",
        io::ErrorKind::BrokenPipe => "EPIPE",
        io::ErrorKind::Unsupported => "ENOTSUP",
        io::ErrorKind::WriteZero => "EIO",
        io::ErrorKind::UnexpectedEof => "EIO",
        io::ErrorKind::WouldBlock => "EAGAIN",
        _ => "EIO",
    }
}

fn reject_io(syscall: &'static str, path: Option<String>, error: io::Error) -> TaskDelivery {
    let error = ChildError::from_io(syscall, path.as_deref(), error);
    TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
}

fn reject_child_error(error: ChildError) -> TaskDelivery {
    TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
}

fn env_pairs<'js>(ctx: &Ctx<'js>, options: &Object<'js>) -> Result<Option<Vec<(String, String)>>> {
    let value: Value<'js> = options.get("env")?;
    if value.is_null() || value.is_undefined() {
        return Ok(None);
    }
    let array = Array::from_js(ctx, value)
        .map_err(|_| Exception::throw_type(ctx, "env must be an array of pairs"))?;
    let mut pairs = Vec::with_capacity(array.len());
    for entry in array.iter::<Array<'js>>() {
        let entry = entry?;
        let key: String = entry.get(0)?;
        let value: String = entry.get(1)?;
        pairs.push((key, value));
    }
    Ok(Some(pairs))
}

#[rquickjs::function]
pub fn wait<'js>(ctx: Ctx<'js>, id: f64) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    let child = handle.child.borrow_mut().take();
    let Some(mut child) = child else {
        return Err(Exception::throw_type(
            &ctx,
            "child process is already being awaited",
        ));
    };

    let refed = handle.refed.get();
    let completion = handle.clone();
    let future = async move {
        match child.status().await {
            Ok(status) => {
                completion.exited.set(true);
                #[cfg(windows)]
                if let Some(ipc) = &completion.ipc {
                    ipc.child_exited();
                }
                // `status()` no longer drops stdin because it was taken out
                // of the Child at spawn time. Close the parent's end here so
                // the descriptor is released together with the exit event.
                completion.stdin.borrow_mut().take();
                completion.stdin_closed.set(true);

                #[cfg(windows)]
                let signal = completion.termination.get().map(signal_name);
                #[cfg(not(windows))]
                let signal = exit_signal(&status).map(signal_name);
                let code = status.code().filter(|_| signal.is_none());
                TaskDelivery::resolve(move |ctx| {
                    let info = Object::new(ctx.clone())?;
                    match code {
                        Some(code) => info.set("exitCode", code)?,
                        None => info.set("exitCode", Value::new_null(ctx.clone()))?,
                    }
                    match signal {
                        Some(signal) => info.set("signal", signal)?,
                        None => info.set("signal", Value::new_null(ctx.clone()))?,
                    }
                    Ok(info.into_value())
                })
            }
            Err(error) => {
                completion.exited.set(true);
                reject_io("waitpid", None, error)
            }
        }
    };

    let (promise, task) = super::promise::spawn_tracked(&ctx, refed, future)?;
    handle.wait_task.set(task);
    Ok(promise)
}

#[rquickjs::function]
pub fn fork_supported() -> bool {
    cfg!(any(unix, windows))
}

#[rquickjs::function]
pub fn exec_path<'js>(ctx: Ctx<'js>) -> Result<String> {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_EXEC_PATH",
                &format!("cannot resolve the nanojs executable path: {error}"),
            )
        })
}

pub(super) fn take_received_fd(ctx: &Ctx) -> Option<TransferHandle> {
    child_ipc(ctx)?.received.take()
}

/// Flip whether the pending `wait()` task keeps the event loop alive. Node's
/// `ChildProcess.prototype.ref()`/`unref()` control the same liveness flag.
#[rquickjs::function]
pub fn set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    handle.refed.set(refed);
    let task = handle.wait_task.get();
    if task != 0 {
        let shared = super::shared(&ctx)?;
        shared.event_loop.borrow_mut().set_task_ref(task, refed);
    }
    Ok(())
}

#[rquickjs::function]
pub fn release(ctx: Ctx<'_>, id: f64) -> Result<()> {
    if !id.is_finite() || id < 1.0 {
        return Ok(());
    }
    let all = super::state::<ChildData>(&ctx);
    let removed = all.handles.borrow_mut().remove(&(id as u64));
    if let Some(handle) = removed {
        handle.stdin_closed.set(true);
        handle.stdin.borrow_mut().take();
        #[cfg(windows)]
        for cancel in &handle.read_cancels {
            cancel.close();
        }
        handle.stdout_eof.set(true);
        handle.stdout.borrow_mut().take();
        handle.stderr_eof.set(true);
        handle.stderr.borrow_mut().take();
        if let Some(ipc) = &handle.ipc {
            ipc.shutdown();
        }
    }
    Ok(())
}

pub(super) fn throw_with_code<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let object = exception.as_object();
            let _ = object.set("code", code);
            ctx.throw(object.clone().into_value())
        }
        Err(error) => error,
    }
}

#[cfg(windows)]
type ExtraPipe = super::windows::pipe::Pipe;
#[cfg(unix)]
type ExtraPipe = OwnedFd;
pub(super) fn take_pipe(ctx: &Ctx, fd: i32) -> Option<ExtraPipe> {
    super::state::<ChildData>(ctx)
        .pipes
        .borrow_mut()
        .remove(&fd)
}

pub(super) fn received_socket(ctx: &Ctx, id: Option<f64>) -> Result<TransferHandle> {
    let fd = match id {
        Some(id) => lookup(ctx, id)?
            .ipc
            .as_ref()
            .and_then(|channel| channel.received.take()),
        None => take_received_fd(ctx),
    };
    fd.ok_or_else(|| Exception::throw_type(ctx, "missing IPC descriptor"))
}

// Win32 can implicitly invoke the command interpreter for a batch file.
// Check the resolved executable after explicit shell wrapping, before spawn.
#[cfg(windows)]
fn validate_executable(file: &str, options: &Object) -> Result<io::Result<()>> {
    for key in ["uid", "gid"] {
        let value: Value = options.get(key)?;
        if !value.is_undefined() && !value.is_null() {
            return Ok(Err(io::Error::from_raw_os_error(50)));
        }
    }
    if file
        .trim_end_matches([' ', '.'])
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
    {
        return Ok(Err(io::ErrorKind::InvalidInput.into()));
    }
    Ok(Ok(()))
}

fn command<'js>(ctx: &Ctx<'js>, file: &str, options: &Object<'js>) -> Result<StdCommand> {
    #[cfg(windows)]
    super::windows::child_pipe::isolate_stdio().map_err(|e| {
        crate::native::fs::throw(ctx, crate::native::fs::SysError::io("spawn", file, e))
    })?;
    let mut cmd = StdCommand::new(file);
    let args: Array = options.get("args")?;
    #[cfg(windows)]
    let verbatim = {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, DETACHED_PROCESS,
        };
        if options.get::<_, bool>("detached")? {
            cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        } else if options.get::<_, bool>("windowsHide")? {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        options.get::<_, bool>("windowsVerbatimArguments")?
    };
    for arg in args.iter::<String>() {
        #[cfg(windows)]
        if verbatim {
            use std::os::windows::process::CommandExt;
            cmd.raw_arg(arg?);
            continue;
        }
        cmd.arg(arg?);
    }
    if let Some(cwd) = options.get::<_, Option<String>>("cwd")? {
        cmd.current_dir(cwd);
    }
    if let Some(pairs) = env_pairs(ctx, options)? {
        cmd.env_clear();
        cmd.envs(pairs);
    }
    #[cfg(unix)]
    {
        if let Some(arg) = options.get::<_, Option<String>>("argv0")? {
            cmd.arg0(arg);
        }
        if let Some(uid) = options.get::<_, Option<i32>>("uid")? {
            cmd.uid(uid as u32);
        }
        if let Some(gid) = options.get::<_, Option<i32>>("gid")? {
            cmd.gid(gid as u32);
        }
        if options.get::<_, bool>("detached")? {
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        } else {
            cmd.process_group(0);
        }
    }
    Ok(cmd)
}
