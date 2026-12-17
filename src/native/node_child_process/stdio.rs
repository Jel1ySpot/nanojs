use super::*;

// async-process cannot lend a Windows pipe handle for redirection. Create
// the std pipes before spawn and retain the parent's clonable endpoints.
#[cfg(windows)]
fn pipe(ctx: &Ctx) -> Result<(std::io::PipeReader, ChildStdin)> {
    std::io::pipe()
        .map_err(|e| crate::native::fs::throw(ctx, crate::native::fs::SysError::io("pipe", "", e)))
}

#[cfg(windows)]
pub(super) fn pipe_input(
    ctx: &Ctx,
    input: Stdio,
    piped: bool,
) -> Result<(Stdio, Option<ChildStdin>)> {
    if !piped {
        return Ok((input, None));
    }
    let (reader, writer) = pipe(ctx)?;
    Ok((Stdio::from(reader), Some(writer)))
}

#[cfg(windows)]
pub(super) fn pipe_output(ctx: &Ctx, output: Stdio, piped: bool) -> Result<(Stdio, Option<Pipe>)> {
    if !piped {
        return Ok((output, None));
    }
    let (reader, writer) = pipe(ctx)?;
    Ok((Stdio::from(writer), Some(Pipe::new(reader))))
}

pub(super) fn stdio_from_mode(ctx: &Ctx, mode: Value) -> Result<(Stdio, bool)> {
    #[cfg(unix)]
    if let Some(obj) = mode.as_object() {
        if let Some(id) = obj.get::<_, Option<u64>>("socket")? {
            return Ok((
                Stdio::from(crate::native::node_net::duplicate_socket(ctx, id, false)?),
                false,
            ));
        }
        let handle = lookup(ctx, obj.get("child")?)?;
        let which: i32 = obj.get("which")?;
        let stdin = handle.stdin.borrow();
        let stdout = handle.stdout.borrow();
        let stderr = handle.stderr.borrow();
        let fd = match which {
            0 => stdin.as_ref().map(AsRawFd::as_raw_fd),
            1 | 2 => if which == 1 {
                stdout.as_ref()
            } else {
                stderr.as_ref()
            }
            .map(|pipe| match pipe {
                Pipe::Stdout(stream) => stream.as_raw_fd(),
                Pipe::Stderr(stream) => stream.as_raw_fd(),
            }),
            _ => None,
        }
        .ok_or_else(|| Exception::throw_type(ctx, "Child pipe is closed or busy"))?;
        // Reopen Linux pipes with a separate blocking file description for the child.
        #[cfg(target_os = "linux")]
        let copy = std::fs::OpenOptions::new()
            .read(which != 0)
            .write(which == 0)
            .open(format!("/proc/self/fd/{fd}"))
            .map_err(|e| Exception::throw_message(ctx, &e.to_string()))?;
        #[cfg(not(target_os = "linux"))]
        let copy = {
            let raw = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
            if raw < 0 {
                return Err(Exception::throw_message(
                    ctx,
                    &io::Error::last_os_error().to_string(),
                ));
            }
            unsafe { OwnedFd::from_raw_fd(raw) }
        };
        return Ok((Stdio::from(copy), false));
    }
    #[cfg(windows)]
    if let Some(obj) = mode.as_object() {
        if obj.contains_key("socket")? {
            return Err(throw_with_code(
                ctx,
                "ENOTSUP",
                "Socket redirection is unavailable on Windows",
            ));
        }
        let child = lookup(ctx, obj.get("child")?)?;
        let which: i32 = obj.get("which")?;
        let closed = || throw_with_code(ctx, "EBADF", "Child pipe is closed or busy");
        // Duplicate an idle endpoint without transferring ownership from
        // the JS stream. Multiple children can write to the same reader.
        let copy = match which {
            0 => child
                .stdin
                .borrow()
                .as_ref()
                .ok_or_else(closed)?
                .try_clone()
                .map(Stdio::from),
            1 | 2 => {
                let (slot, _, _) = child.pipe_slot(which).unwrap();
                slot.borrow()
                    .as_ref()
                    .ok_or_else(closed)?
                    .try_clone()
                    .map(Stdio::from)
            }
            _ => return Err(closed()),
        };
        return copy.map(|s| (s, false)).map_err(|e| {
            crate::native::fs::throw(ctx, crate::native::fs::SysError::io("spawn", "", e))
        });
    }
    let mode: i32 = mode.get()?;
    Ok((descriptor(ctx, mode)?, mode == STDIO_PIPE))
}
fn descriptor(ctx: &Ctx, mode: i32) -> Result<Stdio> {
    match mode {
        STDIO_PIPE => Ok(Stdio::piped()),
        STDIO_IGNORE => Ok(Stdio::null()),
        STDIO_INHERIT => Ok(Stdio::inherit()),
        _ if mode < 0 => {
            let fd = (!mode) as u32;
            #[cfg(unix)]
            if fd <= 2 {
                let copy = unsafe { libc::fcntl(fd as i32, libc::F_DUPFD_CLOEXEC, 3) };
                if copy < 0 {
                    return Err(Exception::throw_type(ctx, "Invalid standard descriptor"));
                }
                return Ok(Stdio::from(unsafe { OwnedFd::from_raw_fd(copy) }));
            }
            crate::native::fs::handles::duplicate(fd)
                .map(Stdio::from)
                .map_err(|_| {
                    crate::native::fs::throw(
                        ctx,
                        crate::native::fs::SysError::new(
                            "EBADF",
                            "bad file descriptor",
                            "",
                            "spawn",
                        ),
                    )
                })
        }
        _ => Err(Exception::throw_type(ctx, "Invalid child stdio mode")),
    }
}

#[rquickjs::function]
pub fn read<'js>(ctx: Ctx<'js>, id: f64, which: i32) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    let Some((_, busy, _)) = handle.pipe_slot(which) else {
        return Err(Exception::throw_type(&ctx, "read fd must be 1 or 2"));
    };
    if busy.replace(true) {
        return Err(Exception::throw_type(
            &ctx,
            "a read is already pending for this child stream",
        ));
    }

    let read_handle = handle.clone();
    let future = async move {
        let Some((slot, busy, eof)) = read_handle.pipe_slot(which) else {
            return TaskDelivery::reject(|ctx| {
                Err(Exception::throw_type(ctx, "invalid child stream"))
            });
        };
        let taken = slot.borrow_mut().take();
        let Some(mut stream) = taken else {
            busy.set(false);
            eof.set(true);
            return TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())));
        };

        #[cfg(not(windows))]
        let mut buffer = vec![0_u8; READ_CHUNK];
        #[cfg(not(windows))]
        let result = stream.read(&mut buffer).await;
        #[cfg(windows)]
        let (mut buffer, result) = {
            let input = stream.read(READ_CHUNK);
            futures_lite::pin!(input);
            let closed = read_handle.read_cancel(which).cancelled();
            futures_lite::pin!(closed);
            match futures_util::future::select(closed, input).await {
                futures_util::future::Either::Left(_) => (Vec::new(), Ok(0)),
                futures_util::future::Either::Right((Ok(bytes), _)) => {
                    let size = bytes.len();
                    (bytes, Ok(size))
                }
                futures_util::future::Either::Right((Err(error), _)) => (Vec::new(), Err(error)),
            }
        };
        busy.set(false);
        match result {
            Ok(0) => {
                eof.set(true);
                drop(stream);
                TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())))
            }
            Ok(count) => {
                buffer.truncate(count);
                if !eof.get() {
                    slot.borrow_mut().replace(stream);
                } else {
                    drop(stream);
                }
                TaskDelivery::resolve(move |ctx| {
                    Ok(TypedArray::new(ctx.clone(), buffer)?.into_value())
                })
            }
            Err(error) => {
                eof.set(true);
                drop(stream);
                reject_io("read", None, error)
            }
        }
    };

    crate::native::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn write<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    if handle.stdin_closed.get() || handle.stdin.borrow().is_none() {
        return Err(throw_with_code(
            &ctx,
            "ERR_STREAM_WRITE_AFTER_END",
            "Cannot write to a closed child stdin",
        ));
    }
    if handle.stdin_busy.replace(true) {
        return Err(Exception::throw_type(
            &ctx,
            "a write is already pending for this child stdin",
        ));
    }
    let bytes = crate::native::copy_typed_bytes(&data);
    let length = bytes.len();

    let write_handle = handle.clone();
    let future = async move {
        let taken = write_handle.stdin.borrow_mut().take();
        let Some(mut stdin) = taken else {
            write_handle.stdin_busy.set(false);
            return reject_child_error(ChildError {
                code: "EPIPE",
                message: "child stdin is closed".to_string(),
                errno: Some(32),
                syscall: "write",
                path: None,
            });
        };
        #[cfg(not(windows))]
        let result = stdin.write_all(&bytes).await;
        #[cfg(windows)]
        let (stdin, result) = blocking::unblock(move || {
            let result = stdin.write_all(&bytes);
            (stdin, result)
        })
        .await;
        write_handle.stdin_busy.set(false);
        match result {
            Ok(()) => {
                if write_handle.stdin_closed.get() {
                    drop(stdin);
                } else {
                    write_handle.stdin.borrow_mut().replace(stdin);
                }
                TaskDelivery::resolve(move |ctx| (length as f64).into_js(ctx))
            }
            Err(error) => {
                write_handle.stdin_closed.set(true);
                drop(stdin);
                reject_io("write", None, error)
            }
        }
    };

    crate::native::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn end_stdin<'js>(ctx: Ctx<'js>, id: f64) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    handle.stdin_closed.set(true);
    let future = async move {
        let taken = handle.stdin.borrow_mut().take();
        match taken {
            #[cfg(windows)]
            Some(stdin) => {
                drop(stdin);
                TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
            }
            #[cfg(not(windows))]
            Some(mut stdin) => match stdin.close().await {
                Ok(()) => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
                Err(error) => reject_io("close", None, error),
            },
            None => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
        }
    };
    crate::native::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn close_stdin(ctx: Ctx<'_>, id: f64) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    handle.stdin_closed.set(true);
    handle.stdin.borrow_mut().take();
    Ok(())
}

#[rquickjs::function]
pub fn close_read(ctx: Ctx<'_>, id: f64, which: i32) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    let Some((slot, _busy, eof)) = handle.pipe_slot(which) else {
        return Err(Exception::throw_type(&ctx, "read fd must be 1 or 2"));
    };
    eof.set(true);
    #[cfg(windows)]
    handle.read_cancel(which).close();
    slot.borrow_mut().take();
    Ok(())
}
