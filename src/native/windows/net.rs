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
