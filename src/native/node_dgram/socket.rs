#[cfg(windows)]
pub(super) use super::windows::{connect_socket, disconnect_socket};
use super::*;
pub(super) fn bind_socket(address: SocketAddr, options: BindOptions) -> io::Result<UdpSocket> {
    #[cfg(unix)]
    {
        use std::os::fd::{AsRawFd, FromRawFd};

        let domain = if address.is_ipv4() {
            libc::AF_INET
        } else {
            libc::AF_INET6
        };
        let fd = unsafe { libc::socket(domain, libc::SOCK_DGRAM, 0) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let owned = unsafe { std::net::UdpSocket::from_raw_fd(fd) };
        unsafe {
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        if options.reuse_port {
            crate::native::node_cluster::reuse_port(&owned)?;
        }
        if options.reuse_addr {
            set_socket_option(&owned, libc::SOL_SOCKET, libc::SO_REUSEADDR, 1)?;
        }
        if options.ipv6_only && address.is_ipv6() {
            set_socket_option(&owned, libc::IPPROTO_IPV6, libc::IPV6_V6ONLY, 1)?;
        }
        if let Some(size) = options.recv_buffer_size {
            set_socket_option(&owned, libc::SOL_SOCKET, libc::SO_RCVBUF, size)?;
        }
        if let Some(size) = options.send_buffer_size {
            set_socket_option(&owned, libc::SOL_SOCKET, libc::SO_SNDBUF, size)?;
        }
        let (storage, length) = sockaddr_storage(address);
        let result = unsafe {
            libc::bind(
                owned.as_raw_fd(),
                &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
                length,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        UdpSocket::try_from(owned)
    }
    #[cfg(windows)]
    {
        windows::bind(address, options)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = options;
        let socket = std::net::UdpSocket::bind(address)?;
        UdpSocket::try_from(socket)
    }
}

#[cfg(unix)]
fn set_socket_option(
    socket: &std::net::UdpSocket,
    level: libc::c_int,
    name: libc::c_int,
    value: u32,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let value = libc::c_int::try_from(value).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket option value is out of range",
        )
    })?;
    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            name,
            &value as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn get_socket_option(socket: &UdpSocket, level: libc::c_int, name: libc::c_int) -> io::Result<u32> {
    use std::os::fd::AsRawFd;

    let mut value: libc::c_int = 0;
    let mut length = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            level,
            name,
            &mut value as *mut libc::c_int as *mut libc::c_void,
            &mut length,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(value.max(0) as u32)
}

#[cfg(unix)]
pub(super) fn set_ipv6_option(socket: &UdpSocket, name: libc::c_int, value: u32) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let value = libc::c_int::try_from(value).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket option value is out of range",
        )
    })?;
    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::IPPROTO_IPV6,
            name,
            &value as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn set_ipv6_option(socket: &UdpSocket, name: i32, value: u32) -> io::Result<()> {
    let socket = socket2::SockRef::from(socket);
    if name == libc_ipv6_unicast_hops() {
        socket.set_unicast_hops_v6(value)
    } else {
        socket.set_multicast_hops_v6(value)
    }
}
#[cfg(not(any(unix, windows)))]
pub(super) fn set_ipv6_option(_socket: &UdpSocket, _name: i32, _value: u32) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "IPv6 socket options require Unix",
    ))
}

#[cfg(unix)]
pub(super) fn libc_ipv6_unicast_hops() -> libc::c_int {
    libc::IPV6_UNICAST_HOPS
}

#[cfg(not(unix))]
pub(super) fn libc_ipv6_unicast_hops() -> i32 {
    16
}

#[cfg(unix)]
pub(super) fn libc_ipv6_multicast_hops() -> libc::c_int {
    libc::IPV6_MULTICAST_HOPS
}

#[cfg(not(unix))]
pub(super) fn libc_ipv6_multicast_hops() -> i32 {
    18
}

#[cfg(unix)]
pub(super) fn disconnect_socket(socket: &UdpSocket) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::connect(
            socket.as_raw_fd(),
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            std::mem::size_of::<libc::sockaddr>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub(super) fn disconnect_socket(_socket: &UdpSocket) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "disconnecting a UDP socket requires Unix",
    ))
}

#[cfg(unix)]
pub(super) fn connect_socket(socket: &UdpSocket, target: SocketAddr) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let (storage, length) = sockaddr_storage(target);
    let result = unsafe {
        libc::connect(
            socket.as_raw_fd(),
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            length,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub(super) fn connect_socket(_socket: &UdpSocket, _target: SocketAddr) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "connecting a UDP socket synchronously requires Unix",
    ))
}

pub(super) fn buffer_size<'js>(ctx: &Ctx<'js>, id: f64, receive: bool) -> Result<Object<'js>> {
    let state = crate::native::state::<RefCell<State>>(ctx);
    let syscall = if receive {
        "getRecvBufferSize"
    } else {
        "getSendBufferSize"
    };
    let Some(id) = numeric_id(id) else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    let socket = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    };
    let Some(socket) = socket else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    #[cfg(unix)]
    {
        let name = if receive {
            libc::SO_RCVBUF
        } else {
            libc::SO_SNDBUF
        };
        match get_socket_option(&socket, libc::SOL_SOCKET, name) {
            Ok(value) => sync_ok(ctx, value),
            Err(error) => sync_error(
                ctx,
                "ERR_SOCKET_BUFFER_SIZE",
                format!("Could not get or set buffer size: {error}"),
                syscall,
                error.raw_os_error(),
            ),
        }
    }
    #[cfg(windows)]
    {
        let socket = socket2::SockRef::from(&socket);
        let result = if receive {
            socket.recv_buffer_size()
        } else {
            socket.send_buffer_size()
        };
        match result {
            Ok(value) => sync_ok(ctx, value as f64),
            Err(error) => sync_io_error(ctx, &error, syscall),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = socket;
        sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Buffer size queries require Unix".to_string(),
            syscall,
            None,
        )
    }
}

pub(super) fn set_buffer_size<'js>(
    ctx: &Ctx<'js>,
    id: f64,
    size: f64,
    receive: bool,
) -> Result<Object<'js>> {
    let state = crate::native::state::<RefCell<State>>(ctx);
    let syscall = if receive {
        "setRecvBufferSize"
    } else {
        "setSendBufferSize"
    };
    if !size.is_finite() || size <= 0.0 || size.fract() != 0.0 || size > i32::MAX as f64 {
        return sync_error(
            ctx,
            "ERR_SOCKET_BAD_BUFFER_SIZE",
            "Buffer size must be a positive integer".to_string(),
            syscall,
            None,
        );
    }
    let Some(id) = numeric_id(id) else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    let socket = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    };
    let Some(socket) = socket else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;

        let name = if receive {
            libc::SO_RCVBUF
        } else {
            libc::SO_SNDBUF
        };
        let value = size as libc::c_int;
        let result = unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                name,
                &value as *const libc::c_int as *const libc::c_void,
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        if result == 0 {
            sync_ok(ctx, ())
        } else {
            let error = io::Error::last_os_error();
            sync_error(
                ctx,
                "ERR_SOCKET_BUFFER_SIZE",
                format!("Could not get or set buffer size: {error}"),
                syscall,
                error.raw_os_error(),
            )
        }
    }
    #[cfg(windows)]
    {
        let socket = socket2::SockRef::from(&socket);
        let result = if receive {
            socket.set_recv_buffer_size(size as usize)
        } else {
            socket.set_send_buffer_size(size as usize)
        };
        match result {
            Ok(()) => sync_ok(ctx, ()),
            Err(error) => sync_io_error(ctx, &error, syscall),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = socket;
        sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Buffer size changes require Unix".to_string(),
            syscall,
            None,
        )
    }
}
