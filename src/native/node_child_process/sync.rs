use super::*;
fn read_limited<R: Read>(
    mut reader: R,
    limit: usize,
    exceeded: &AtomicBool,
    stopped: &AtomicBool,
) -> Vec<u8> {
    let mut retained = Vec::new();
    let mut buffer = [0_u8; READ_CHUNK];
    let mut total: usize = 0;
    while !stopped.load(Ordering::Acquire) {
        let count = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        total = total.saturating_add(count);
        if !exceeded.load(Ordering::Relaxed) {
            retained.extend_from_slice(&buffer[..count]);
        }
        if total > limit {
            exceeded.store(true, Ordering::Relaxed);
        }
    }
    retained
}

fn default_kill_signal() -> i32 {
    #[cfg(unix)]
    {
        libc::SIGTERM
    }
    #[cfg(not(unix))]
    {
        15
    }
}

fn kill_sync(child: &mut StdChild, signal: i32) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        let result = unsafe { libc::kill(-pid, signal) };
        if result != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ESRCH) {
                unsafe {
                    libc::kill(pid, signal);
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = signal;
        let _ = child.kill();
    }
}

/// Blocking `spawnSync`. Pipes are drained on dedicated threads while the
/// calling thread polls `try_wait`, so neither side can deadlock on a full
/// pipe. The JS thread is expected to block; this is a synchronous API.
#[rquickjs::function]
pub fn spawn_sync<'js>(ctx: Ctx<'js>, options: Object<'js>) -> Result<Object<'js>> {
    let file: String = options.get("file")?;
    let mut command = command(&ctx, &file, &options)?;
    let input_value: Value<'js> = options.get("input")?;
    let input = if input_value.is_null() || input_value.is_undefined() {
        None
    } else {
        let data: TypedArray<'js, u8> = TypedArray::from_js(&ctx, input_value)
            .map_err(|_| Exception::throw_type(&ctx, "input must be a Uint8Array"))?;
        Some(crate::native::copy_typed_bytes(&data))
    };
    command.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        stdio_from_mode(&ctx, options.get("stdin")?)?.0
    });
    command.stdout(stdio_from_mode(&ctx, options.get("stdout")?)?.0);
    command.stderr(stdio_from_mode(&ctx, options.get("stderr")?)?.0);
    let timeout_ms: f64 = options.get("timeout")?;
    let max_buffer: f64 = options.get("maxBuffer")?;
    let kill_signal: Value<'js> = options.get("killSignal")?;
    let kill_signal = if kill_signal.is_string() {
        let text: String = kill_signal.get()?;
        signal_number(&text)
            .or_else(|| text.parse::<i32>().ok())
            .unwrap_or_else(default_kill_signal)
    } else if kill_signal.is_number() {
        let number: f64 = kill_signal.get()?;
        if number.fract() == 0.0 && number > 0.0 && number <= i32::MAX as f64 {
            number as i32
        } else {
            default_kill_signal()
        }
    } else {
        default_kill_signal()
    };
    let limit = max_buffer as usize;
    let timeout = if timeout_ms.is_finite() && timeout_ms > 0.0 {
        Some(Duration::from_millis((timeout_ms as u64).max(1)))
    } else {
        None
    };

    #[cfg(windows)]
    let spawned = validate_executable(&file, &options)?.and_then(|_| command.spawn());
    #[cfg(not(windows))]
    let spawned = command.spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            let output = Object::new(ctx.clone())?;
            output.set("ok", false)?;
            let detail = ChildError::from_io("spawnSync", Some(&file), error).to_js_value(&ctx)?;
            output.set("error", detail)?;
            return Ok(output);
        }
    };
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let exceeded = Arc::new(AtomicBool::new(false));
    let mut status = None;
    let mut timed_out = false;
    let mut buffer_exceeded = false;
    let mut wait_error = None;

    #[cfg(windows)]
    let (output_handles, input_handle) = {
        use std::os::windows::io::{AsHandle, OwnedHandle};
        let clone = |pipe: &dyn AsHandle| pipe.as_handle().try_clone_to_owned();
        let handles = (|| -> io::Result<([Option<OwnedHandle>; 2], Option<OwnedHandle>)> {
            Ok((
                [
                    stdout.as_ref().map(|p| clone(p)).transpose()?,
                    stderr.as_ref().map(|p| clone(p)).transpose()?,
                ],
                stdin.as_ref().map(|p| clone(p)).transpose()?,
            ))
        })();
        match handles {
            Ok(pair) => pair,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(crate::native::fs::throw(
                    &ctx,
                    crate::native::fs::SysError::io("pipe", "", error),
                ));
            }
        }
    };
    #[cfg(windows)]
    let input_handle = input_handle.map(Arc::new);
    #[cfg(windows)]
    let input_cancel = input_handle.as_ref().map(Arc::downgrade);
    let stopped = AtomicBool::new(false);
    let (stdout_bytes, stderr_bytes) = std::thread::scope(|scope| {
        let stdout_thread =
            stdout.map(|pipe| scope.spawn(|| read_limited(pipe, limit, &exceeded, &stopped)));
        let stderr_thread =
            stderr.map(|pipe| scope.spawn(|| read_limited(pipe, limit, &exceeded, &stopped)));
        let input_thread = stdin.map(|mut pipe| {
            let data = input.unwrap_or_default();
            let stop = &stopped;
            scope.spawn(move || {
                // Keep the cancellation handle only as long as the writer,
                // so duplicating stdin never delays EOF for the child.
                #[cfg(windows)]
                let _guard = input_handle;
                if stop.load(Ordering::Acquire) {
                    return;
                }
                let _ = pipe.write_all(&data);
                let _ = pipe.flush();
            })
        });

        let deadline = timeout.map(|timeout| Instant::now() + timeout);
        loop {
            match child.try_wait() {
                Ok(Some(exit)) => {
                    status = Some(exit);
                    break;
                }
                Ok(None) => {}
                Err(error) => {
                    wait_error = Some(error);
                    kill_sync(&mut child, kill_signal);
                    let _ = child.wait();
                    break;
                }
            }
            if exceeded.load(Ordering::Relaxed) {
                buffer_exceeded = true;
                kill_sync(&mut child, kill_signal);
                status = child.wait().ok();
                break;
            }
            if let Some(deadline) = deadline {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_sync(&mut child, kill_signal);
                    status = child.wait().ok();
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }

        // A shell's descendants can still own all three pipe ends after
        // termination. Stop pending I/O before joining the stdio threads.
        #[cfg(windows)]
        if timed_out || buffer_exceeded || wait_error.is_some() {
            stopped.store(true, Ordering::Release);
            use std::os::windows::io::AsRawHandle;
            // std::process uses overlapped pipe ends. Cancel only operations
            // on these owned handles, including reads blocked by descendants.
            fn cancel(pipe: &impl AsRawHandle) {
                // SAFETY: pipe is borrowed for the call. A null OVERLAPPED
                // requests cancellation of all outstanding I/O on this end.
                unsafe {
                    windows_sys::Win32::System::IO::CancelIoEx(
                        pipe.as_raw_handle(),
                        std::ptr::null(),
                    );
                }
            }
            for pipe in output_handles.iter().flatten() {
                cancel(pipe)
            }
            if let Some(pipe) = input_cancel.and_then(|weak| weak.upgrade()) {
                cancel(&*pipe)
            }
        }
        let stdout_bytes = stdout_thread
            .map(|handle| handle.join().unwrap_or_default())
            .unwrap_or_default();
        let stderr_bytes = stderr_thread
            .map(|handle| handle.join().unwrap_or_default())
            .unwrap_or_default();
        if let Some(handle) = input_thread {
            let _ = handle.join();
        }
        (stdout_bytes, stderr_bytes)
    });

    if exceeded.load(Ordering::Relaxed) {
        buffer_exceeded = true;
    }

    let output = Object::new(ctx.clone())?;
    output.set("ok", true)?;
    output.set("pid", pid as f64)?;
    let signal = status.as_ref().and_then(exit_signal);
    #[cfg(windows)]
    let signal = if timed_out { Some(kill_signal) } else { signal };
    match status
        .as_ref()
        .and_then(|status| status.code())
        .filter(|_| signal.is_none())
    {
        Some(code) => output.set("status", code)?,
        None => output.set("status", Value::new_null(ctx.clone()))?,
    }
    match signal {
        Some(signal) => output.set("signal", signal_name(signal))?,
        None => output.set("signal", Value::new_null(ctx.clone()))?,
    }
    output.set("stdout", TypedArray::new(ctx.clone(), stdout_bytes)?)?;
    output.set("stderr", TypedArray::new(ctx.clone(), stderr_bytes)?)?;
    output.set("timedOut", timed_out)?;
    output.set("maxBufferExceeded", buffer_exceeded)?;
    if let Some(error) = wait_error {
        let detail = ChildError::from_io("waitpid", None, error).to_js_value(&ctx)?;
        output.set("waitError", detail)?;
    }
    Ok(output)
}
