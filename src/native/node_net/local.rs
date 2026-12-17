use super::*;
use rquickjs::Value;

pub(super) fn listen_message(code: &str, address: &str, port: Option<u16>) -> String {
    let reason = match code {
        "EADDRINUSE" => ": address already in use",
        "EADDRNOTAVAIL" => ": address not available",
        "EINVAL" => ": invalid argument",
        "EACCES" => ": permission denied",
        _ => "",
    };
    match port {
        Some(port) => format!("listen {code}{reason} {address}:{port}"),
        None => format!("listen {code}{reason} {address}"),
    }
}
#[cfg(unix)]
fn pipe(path: &str, backlog: i32, readable: bool, writable: bool) -> io::Result<Listener> {
    use std::os::unix::fs::PermissionsExt;
    let listener = super::super::node_cluster::pipe_listener(path)?;
    let configure = || -> io::Result<()> {
        if backlog > 0 {
            rustix::net::listen(&listener, backlog)?;
        }
        if readable || writable {
            let mut permissions = std::fs::metadata(path)?.permissions();
            permissions.set_mode(
                permissions.mode()
                    | if readable { 0o444 } else { 0 }
                    | if writable { 0o222 } else { 0 },
            );
            std::fs::set_permissions(path, permissions)?;
        }
        Ok(())
    };
    if let Err(error) = configure() {
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    Ok(Listener::Pipe(PipeListener::Local(listener)))
}
fn tcp(
    host: &str,
    port: u16,
    backlog: i32,
    ipv6_only: bool,
    reuse: bool,
    fd: Option<u32>,
) -> io::Result<Listener> {
    #[cfg(unix)]
    if let Some(fd) = fd {
        use std::os::fd::FromRawFd;
        let raw = unsafe { libc::fcntl(fd as i32, libc::F_DUPFD_CLOEXEC, 3) };
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        let socket = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw) };
        rustix::net::listen(&socket, backlog)?;
        return async_net::TcpListener::try_from(socket)
            .map(|tcp| Listener::Tcp(ServerListener::Local(tcp)));
    }
    let address = endpoint(host, port, 0).ok_or(io::ErrorKind::InvalidInput)?;
    #[cfg(windows)]
    if fd.is_some() {
        // The Windows descriptor table holds files and stdio, never listening sockets.
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(any(unix, windows))]
    let listener = crate::native::node_cluster::tcp_listener(address, backlog, ipv6_only, reuse)?;
    #[cfg(not(any(unix, windows)))]
    let listener = {
        if fd.is_some() || reuse || ipv6_only {
            return Err(io::ErrorKind::Unsupported.into());
        }
        async_net::TcpListener::try_from(std::net::TcpListener::bind(address)?)?
    };
    Ok(Listener::Tcp(ServerListener::Local(listener)))
}
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub(super) fn bind_local<'js>(
    ctx: Ctx<'js>,
    id: u64,
    host: Option<String>,
    port: u16,
    path: Option<String>,
    fd: Option<u32>,
    backlog: i32,
    ipv6_only: bool,
    reuse: bool,
    readable: bool,
    writable: bool,
) -> Result<Value<'js>> {
    let state = crate::native::state::<RefCell<State>>(&ctx);
    let ip = host.as_deref().unwrap_or("::");
    let result = if let Some(path) = &path {
        #[cfg(unix)]
        {
            pipe(path, backlog, readable, writable)
        }
        #[cfg(windows)]
        {
            if readable || writable {
                Err(io::ErrorKind::Unsupported.into())
            } else {
                PipeListener::bind(path.clone()).map(Listener::Pipe)
            }
        }
    } else {
        tcp(ip, port, backlog, ipv6_only, reuse, fd).or_else(|error| {
            if host.is_none()
                && fd.is_none()
                && !ipv6_only
                && matches!(
                    error.kind(),
                    io::ErrorKind::AddrNotAvailable | io::ErrorKind::Unsupported
                )
            {
                tcp("0.0.0.0", port, backlog, false, reuse, None)
            } else {
                Err(error)
            }
        })
    };
    let listener = match result {
        Ok(listener) => listener,
        Err(error) => {
            #[cfg(unix)]
            let error = if fd.is_some()
                && matches!(error.raw_os_error(), Some(libc::EBADF | libc::ENOTSOCK))
            {
                io::Error::from_raw_os_error(libc::EINVAL)
            } else {
                error
            };
            let code = error_code(&error);
            let address = path.as_deref().unwrap_or(ip);
            let object = Object::new(ctx.clone())?;
            object.set("code", code)?;
            object.set("syscall", "listen")?;
            object.set("address", address)?;
            #[cfg(windows)]
            object.set("errno", -crate::native::windows::errno::number(code))?;
            #[cfg(unix)]
            if let Some(errno) = error.raw_os_error() {
                object.set("errno", -errno)?;
            }
            if path.is_none() {
                object.set("port", port)?;
            }
            object.set(
                "message",
                listen_message(code, address, path.is_none().then_some(port)),
            )?;
            return Ok(object.into_value());
        }
    };
    let value = match &listener {
        Listener::Tcp(listener) => {
            let address = listener
                .local_addr()
                .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
            let obj = Object::new(ctx.clone())?;
            #[cfg(unix)]
            if let ServerListener::Local(tcp) = listener {
                use std::os::fd::AsRawFd;
                obj.set("fd", tcp.as_raw_fd())?;
            }
            obj.set("address", display_ip(address))?;
            obj.set("port", address.port())?;
            obj.set("family", family(address))?;
            obj.into_value()
        }
        Listener::Pipe(_) => path.as_deref().into_js(&ctx)?,
    };
    let mut state = state.borrow_mut();
    let entry = state
        .servers
        .get_mut(&id)
        .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
    entry.listener = Some(listener);
    {
        entry.path = path.filter(|p| !p.starts_with('\0'));
    }
    Ok(value)
}
