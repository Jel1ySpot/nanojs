//! Nonblocking socket operations shared by Windows network adapters.
use async_net::TcpStream;
use socket2::{Domain, SockRef, Socket, TcpKeepalive, Type};
use std::{io, net::SocketAddr, time::Duration};

pub(in crate::native) fn tcp_listener(
    address: SocketAddr,
    backlog: i32,
    ipv6_only: bool,
    reuse: bool,
) -> io::Result<async_net::TcpListener> {
    let socket = reserve_tcp(address, ipv6_only, reuse)?;
    socket.listen(if backlog > 0 { backlog } else { 511 })?;
    async_net::TcpListener::try_from(std::net::TcpListener::from(socket))
}

pub(in crate::native) fn reserve_tcp(
    address: SocketAddr,
    ipv6_only: bool,
    reuse: bool,
) -> io::Result<Socket> {
    if reuse {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let socket = Socket::new(Domain::for_address(address), Type::STREAM, None)?;
    if address.is_ipv6() {
        // Winsock sockets default to IPv6 only, including wildcard listeners.
        socket.set_only_v6(ipv6_only)?;
    }
    socket.bind(&address.into())?;
    Ok(socket)
}

pub(in crate::native) async fn connect_bound(
    address: SocketAddr,
    local: SocketAddr,
) -> io::Result<TcpStream> {
    let socket = Socket::new(Domain::for_address(address), Type::STREAM, None)?;
    socket.bind(&local.into())?;
    connect_socket(socket, address).await
}

pub(in crate::native) async fn connect_socket(
    socket: Socket,
    address: SocketAddr,
) -> io::Result<TcpStream> {
    if address.ip().is_loopback() {
        disable_loopback_retransmission(&socket)?;
    }
    socket.set_nonblocking(true)?;
    match socket.connect(&address.into()) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
        Err(error) => return Err(error),
    }
    let stream = async_io::Async::new(std::net::TcpStream::from(socket))?;
    stream.writable().await?;
    let stream = stream.into_inner()?;
    if let Some(error) = stream.take_error()? {
        return Err(error);
    }
    TcpStream::try_from(stream)
}

// A local refusal is definitive. Like libuv, ask Winsock to avoid SYN
// retransmissions only on loopback. Older stacks can lack this option.
fn disable_loopback_retransmission(tcp: &Socket) -> io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::*;
    let mut params = TCP_INITIAL_RTO_PARAMETERS::default();
    params.Rtt = TCP_INITIAL_RTO_DEFAULT_RTT as u16;
    params.MaxSynRetransmissions = TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS as u8;
    let mut returned = 0;
    // SAFETY: socket, params and returned stay valid for this synchronous
    // request. SIO_TCP_INITIAL_RTO takes no output buffer.
    let result = unsafe {
        WSAIoctl(
            tcp.as_raw_socket() as SOCKET,
            SIO_TCP_INITIAL_RTO,
            std::ptr::addr_of!(params).cast(),
            std::mem::size_of_val(&params) as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
            None,
        )
    };
    if result == SOCKET_ERROR {
        // SAFETY: read the error on the same thread as WSAIoctl.
        let error = unsafe { WSAGetLastError() };
        if !matches!(error, WSAENOPROTOOPT | WSAEOPNOTSUPP | WSAEINVAL) {
            return Err(io::Error::from_raw_os_error(error));
        }
    }
    Ok(())
}

pub(in crate::native) fn peek(stream: &TcpStream) -> io::Result<Option<usize>> {
    let mut byte = [std::mem::MaybeUninit::uninit()];
    match SockRef::from(stream).peek(&mut byte) {
        Ok(n) => Ok(Some(n)),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(None),
        Err(error) => Err(error),
    }
}

pub(in crate::native) fn keep_alive(
    stream: &TcpStream,
    enable: bool,
    delay_ms: f64,
) -> io::Result<()> {
    let socket = SockRef::from(stream);
    if enable && delay_ms > 0.0 {
        socket.set_tcp_keepalive(
            &TcpKeepalive::new().with_time(Duration::from_millis(delay_ms as u64)),
        )
    } else {
        socket.set_keepalive(enable)
    }
}

pub(in crate::native) fn traffic_class(tcp: &TcpStream, value: Option<i32>) -> io::Result<i32> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::*;
    let raw = tcp.as_raw_socket() as SOCKET;
    let (level, option) = if tcp.local_addr()?.is_ipv6() {
        (IPPROTO_IPV6, IPV6_TCLASS)
    } else {
        (IPPROTO_IP, IP_TOS)
    };
    // Winsock reserves the two ECN bits for TCP congestion control.
    let mut data = value.unwrap_or_default() & 0xfc;
    let mut size = std::mem::size_of_val(&data) as i32;
    // SAFETY: the stream owns the socket and both calls operate on a DWORD.
    let status = unsafe {
        if value.is_some() {
            setsockopt(raw, level, option, std::ptr::addr_of!(data).cast(), size)
        } else {
            getsockopt(
                raw,
                level,
                option,
                std::ptr::addr_of_mut!(data).cast(),
                &mut size,
            )
        }
    };
    if status == SOCKET_ERROR {
        // SAFETY: read the last Winsock error on the calling thread.
        return Err(io::Error::from_raw_os_error(unsafe { WSAGetLastError() }));
    }
    Ok(data)
}
