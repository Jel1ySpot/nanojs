use super::*;
#[cfg(unix)]
use std::os::fd::AsRawFd;

#[cfg(unix)]
pub(super) fn set_int(fd: i32, level: i32, key: i32, value: i32) -> io::Result<()> {
    let result = unsafe {
        libc::setsockopt(
            fd,
            level,
            key,
            std::ptr::addr_of!(value).cast(),
            std::mem::size_of_val(&value) as _,
        )
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
#[rquickjs::function]
pub(super) fn reset(ctx: Ctx<'_>, id: u64) -> Result<()> {
    let state = crate::native::state::<RefCell<State>>(&ctx);
    if let Some(entry) = state.borrow_mut().sockets.remove(&id) {
        entry.cancel.close();
        if let Some(Stream::Tcp(socket)) = entry.stream {
            #[cfg(unix)]
            rustix::net::sockopt::set_socket_linger(&socket, Some(std::time::Duration::ZERO))
                .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
            #[cfg(windows)]
            socket2::SockRef::from(&socket)
                .set_linger(Some(std::time::Duration::ZERO))
                .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
            #[cfg(not(any(unix, windows)))]
            return Err(Exception::throw_message(&ctx, "reset requires Unix"));
        }
    }
    Ok(())
}
#[cfg(unix)]
#[rquickjs::function]
pub(super) fn descriptor(ctx: Ctx<'_>, id: u64) -> Option<i32> {
    let state = crate::native::state::<RefCell<State>>(&ctx);
    let state = state.borrow();
    match state
        .sockets
        .get(&id)
        .and_then(|entry| entry.stream.as_ref())
    {
        Some(Stream::Tcp(tcp)) => Some(tcp.as_raw_fd()),
        Some(Stream::Pipe(pipe)) => Some(pipe.as_raw_fd()),
        None => None,
    }
}
#[cfg(unix)]
#[rquickjs::function]
pub(super) fn peer_ended(ctx: Ctx<'_>, id: u64) -> bool {
    let Some(fd) = descriptor(ctx, id) else {
        return false;
    };
    let mut byte = 0u8;
    // SAFETY: the socket is owned by this context, and recv may write one byte.
    let n = unsafe {
        libc::recv(
            fd,
            std::ptr::addr_of_mut!(byte).cast(),
            1,
            libc::MSG_PEEK | libc::MSG_DONTWAIT,
        )
    };
    n == 0
}

#[cfg(windows)]
fn peek(ctx: &Ctx, id: u64) -> io::Result<Option<usize>> {
    let state = crate::native::state::<RefCell<State>>(ctx);
    let state = state.borrow();
    match state.sockets.get(&id).and_then(|s| s.stream.as_ref()) {
        Some(Stream::Tcp(stream)) => crate::native::windows::net::peek(stream),
        Some(Stream::Pipe(pipe)) => pipe.peek(),
        None => Ok(None),
    }
}

#[cfg(windows)]
#[rquickjs::function]
pub(super) fn peer_ended(ctx: Ctx<'_>, id: u64) -> bool {
    matches!(peek(&ctx, id), Ok(Some(0)))
}

#[rquickjs::function]
pub(super) fn has_pending_read(ctx: Ctx<'_>, id: u64) -> Result<bool> {
    #[cfg(windows)]
    {
        peek(&ctx, id)
            .map(|n| n.is_some_and(|n| n > 0))
            .map_err(|err| Exception::throw_message(&ctx, super::error_code(&err)))
    }
    #[cfg(unix)]
    {
        let Some(fd) = descriptor(ctx.clone(), id) else {
            return Ok(false);
        };
        let mut count: libc::c_int = 0;
        if unsafe { libc::ioctl(fd, libc::FIONREAD, &mut count) } < 0 {
            return Err(Exception::throw_message(
                &ctx,
                &io::Error::last_os_error().to_string(),
            ));
        }
        Ok(count > 0)
    }
    #[cfg(not(any(unix, windows)))]
    Err(Exception::throw_message(
        &ctx,
        "pending read inspection requires Unix",
    ))
}
#[rquickjs::function]
pub(super) fn type_of_service(ctx: Ctx<'_>, id: u64, value: Option<i32>) -> Result<i32> {
    #[cfg(unix)]
    {
        let state = crate::native::state::<RefCell<State>>(&ctx);
        let state = state.borrow();
        let Some(Stream::Tcp(socket)) = state
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.as_ref())
        else {
            return Err(Exception::throw_type(
                &ctx,
                "expected a connected TCP socket",
            ));
        };
        let (level, key) = if socket.local_addr().is_ok_and(|a| a.is_ipv6()) {
            (libc::IPPROTO_IPV6, libc::IPV6_TCLASS)
        } else {
            (libc::IPPROTO_IP, libc::IP_TOS)
        };
        let fd = socket.as_raw_fd();
        if let Some(value) = value {
            set_int(fd, level, key, value)
                .map_err(|error| Exception::throw_message(&ctx, &error.to_string()))?;
            return Ok(value);
        }
        let mut result = 0i32;
        let mut len = std::mem::size_of_val(&result) as libc::socklen_t;
        if unsafe {
            libc::getsockopt(
                fd,
                level,
                key,
                std::ptr::addr_of_mut!(result).cast(),
                &mut len,
            )
        } < 0
        {
            return Err(Exception::throw_message(
                &ctx,
                &io::Error::last_os_error().to_string(),
            ));
        }
        Ok(result)
    }
    #[cfg(windows)]
    {
        let state = crate::native::state::<RefCell<State>>(&ctx);
        let state = state.borrow();
        let Some(Stream::Tcp(socket)) = state.sockets.get(&id).and_then(|s| s.stream.as_ref())
        else {
            return Err(Exception::throw_type(
                &ctx,
                "expected a connected TCP socket",
            ));
        };
        crate::native::windows::net::traffic_class(socket, value).map_err(|e| {
            let code = error_code(&e);
            crate::native::node_child_process::throw_with_code(
                &ctx,
                code,
                crate::native::windows::errno::message(code),
            )
        })
    }
}
