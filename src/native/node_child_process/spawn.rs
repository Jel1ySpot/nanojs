use super::*;
#[rquickjs::function]
pub fn spawn<'js>(ctx: Ctx<'js>, options: Object<'js>) -> Result<Object<'js>> {
    let file: String = options.get("file")?;
    let mut command = command(&ctx, &file, &options)?;
    let ipc_value: Value<'js> = options.get("ipc")?;
    let ipc = ipc_value.as_bool().unwrap_or(false);
    let mut pipes = Vec::new();
    #[cfg(unix)]
    let mut sources = Vec::new();
    #[cfg(unix)]
    let mut ipc_setup: Option<(Rc<IpcChannel>, OwnedFd)> = None;
    #[cfg(unix)]
    if ipc {
        let (parent, child_end) = create_ipc_pair().map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_IPC",
                &format!("cannot create the IPC socket pair: {error}"),
            )
        })?;
        let parent_stream = Async::new(UnixStream::from(parent)).map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_IPC",
                &format!("cannot register the IPC socket: {error}"),
            )
        })?;
        let channel = Rc::new(IpcChannel::new(parent_stream).map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_IPC",
                &format!("cannot inspect the IPC socket: {error}"),
            )
        })?);
        let ipc_fd: i32 = options.get("ipcIndex")?;
        command.env(IPC_ENV, ipc_fd.to_string());
        command.env(
            "NANOJS_IPC_SERIALIZATION",
            if options.get::<_, bool>("advanced")? {
                "advanced"
            } else {
                "json"
            },
        );
        let child_fd = child_end.as_raw_fd();
        // Stdio setup runs before pre_exec; dup2 installs the IPC endpoint last.
        unsafe {
            command.pre_exec(move || {
                if child_fd == ipc_fd {
                    let flags = libc::fcntl(child_fd, libc::F_GETFD);
                    if flags < 0
                        || libc::fcntl(child_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0
                    {
                        return Err(io::Error::last_os_error());
                    }
                } else if libc::dup2(child_fd, ipc_fd) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let extra: Array = options.get("descriptors")?;
        let mut pipe_fds = Vec::new();
        command.env_remove("NANOJS_IPC_PIPES");
        for (index, mode) in extra.iter::<Value>().enumerate() {
            let target = 3 + index as i32;
            if target == ipc_fd {
                continue;
            }
            let source = if let Some(id) = mode?.as_number() {
                crate::native::node_net::duplicate_socket(&ctx, id as u64, true)?
            } else {
                let (parent, child) = create_ipc_pair()
                    .map_err(|e| Exception::throw_message(&ctx, &e.to_string()))?;
                pipes.push(parent);
                pipe_fds.push(target.to_string());
                child
            };
            // Preserve all sources across dup2, even when descriptors overlap.
            let source = rustix::io::fcntl_dupfd_cloexec(source, 3 + extra.len() as i32)
                .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
            let raw = source.as_raw_fd();
            unsafe {
                command.pre_exec(move || {
                    if libc::dup2(raw, target) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            sources.push(source);
        }
        if !pipe_fds.is_empty() {
            command.env("NANOJS_IPC_PIPES", pipe_fds.join(","));
        }
        ipc_setup = Some((channel, child_end));
    }
    #[cfg(windows)]
    let ipc_channel = if ipc {
        let extra: Array = options.get("descriptors")?;
        let mut entries = Vec::new();
        command.env_remove("NANOJS_IPC_PIPES");
        for (index, mode) in extra.iter::<Value>().enumerate() {
            match mode?.get::<String>().as_deref() {
                Ok("ipc") => continue,
                Ok("pipe") => {
                    let (name, pipe) = private_pipe().map_err(|e| {
                        crate::native::fs::throw(
                            &ctx,
                            crate::native::fs::SysError::io("pipe", "", e),
                        )
                    })?;
                    entries.push(format!("{}={name}", index + 3));
                    pipes.push(pipe);
                }
                _ => {
                    return Err(throw_with_code(
                        &ctx,
                        "ENOTSUP",
                        "Server descriptors require socket transfer over IPC",
                    ))
                }
            }
        }
        if !entries.is_empty() {
            command.env("NANOJS_IPC_PIPES", entries.join(","));
        }
        Some(
            create_channel(&mut command, options.get("advanced")?).map_err(|e| {
                crate::native::fs::throw(&ctx, crate::native::fs::SysError::io("ipc", "", e))
            })?,
        )
    } else {
        None
    };

    let (stdin, stdin_pipe) = stdio_from_mode(&ctx, options.get("stdin")?)?;
    let (stdout, stdout_pipe) = stdio_from_mode(&ctx, options.get("stdout")?)?;
    let (stderr, stderr_pipe) = stdio_from_mode(&ctx, options.get("stderr")?)?;
    #[cfg(windows)]
    let (stdin, parent_stdin) = pipe_input(&ctx, stdin, stdin_pipe)?;
    #[cfg(windows)]
    let (stdout, parent_stdout) = pipe_output(&ctx, stdout, stdout_pipe)?;
    #[cfg(windows)]
    let (stderr, parent_stderr) = pipe_output(&ctx, stderr, stderr_pipe)?;
    let mut command = Command::from(command);
    command.kill_on_drop(!options.get::<_, bool>("detached")?);
    command.stdin(stdin);
    command.stdout(stdout);
    command.stderr(stderr);
    // async-process creates its SIGCHLD pipe lazily and panics on descriptor exhaustion.
    #[cfg(unix)]
    let capacity = UnixStream::pair().map(drop);
    #[cfg(windows)]
    let capacity = validate_executable(&file, &options)?;
    #[cfg(not(any(unix, windows)))]
    let capacity = Ok(());
    let child = match capacity.and_then(|_| command.spawn()) {
        Ok(child) => child,
        Err(error) => {
            let value = ChildError::from_io("spawn", Some(&file), error).to_js_value(&ctx)?;
            let value = value.into_object().ok_or_else(|| {
                Exception::throw_internal(&ctx, "spawn error object is not an object")
            })?;
            value.set("ok", false)?;
            return Ok(value);
        }
    };

    let pid = child.id();
    #[cfg(windows)]
    let process = {
        use std::os::windows::io::{AsRawHandle, BorrowedHandle};
        // SAFETY: child owns the process handle throughout duplication. The
        // independent reference remains valid after status() takes the child.
        let borrowed = unsafe { BorrowedHandle::borrow_raw(child.as_raw_handle()) };
        match borrowed.try_clone_to_owned() {
            Ok(process) => process,
            Err(error) => {
                let mut child = child;
                let _ = child.kill();
                let code = crate::native::windows::errno::code(&error).unwrap_or("EIO");
                return Err(throw_with_code(
                    &ctx,
                    code,
                    crate::native::windows::errno::message(code),
                ));
            }
        }
    };
    #[cfg(windows)]
    if let Some(channel) = &ipc_channel {
        channel.expect_client(pid);
        for pipe in &pipes {
            pipe.expect_client(pid);
        }
    }
    #[cfg(not(windows))]
    let mut child = child;
    #[cfg(not(windows))]
    let (stdin, stdout, stderr) = (
        child.stdin.take(),
        child.stdout.take().map(Pipe::Stdout),
        child.stderr.take().map(Pipe::Stderr),
    );
    #[cfg(windows)]
    let (stdin, stdout, stderr) = (parent_stdin, parent_stdout, parent_stderr);

    // The child has its own duplicated end. Closing the parent's copy keeps
    // EOF accurate and prevents an unrelated process from holding the
    // channel open.
    #[cfg(unix)]
    let ipc_channel = ipc_setup.map(|(channel, child_end)| {
        drop(child_end);
        channel
    });

    let all = crate::native::state::<ChildData>(&ctx);

    let handle = Rc::new(ChildHandle {
        #[cfg(unix)]
        pid,
        #[cfg(windows)]
        process,
        #[cfg(windows)]
        termination: Cell::new(None),
        exited: Cell::new(false),
        child: RefCell::new(Some(child)),
        stdin: RefCell::new(stdin),
        stdin_busy: Cell::new(false),
        stdin_closed: Cell::new(false),
        #[cfg(windows)]
        read_cancels: std::array::from_fn(|_| crate::native::handle::CancelToken::new()),
        stdout: RefCell::new(stdout),
        stdout_busy: Cell::new(false),
        stdout_eof: Cell::new(false),
        stderr: RefCell::new(stderr),
        stderr_busy: Cell::new(false),
        stderr_eof: Cell::new(false),
        wait_task: Cell::new(0),
        refed: Cell::new(true),
        ipc: ipc_channel,
    });
    let id = all.handles.borrow_mut().add(handle);

    let output = Object::new(ctx.clone())?;
    output.set("ok", true)?;
    output.set("id", id as f64)?;
    output.set("pid", pid as f64)?;
    output.set("stdin", stdin_pipe)?;
    output.set("stdout", stdout_pipe)?;
    output.set("stderr", stderr_pipe)?;
    output.set("ipc", ipc)?;
    if !pipes.is_empty() {
        let ids = Array::new(ctx.clone())?;
        for (index, pipe) in pipes.into_iter().enumerate() {
            ids.set(index, crate::native::node_net::adopt_pipe(&ctx, pipe)?)?;
        }
        output.set("pipes", ids)?;
    }
    Ok(output)
}
