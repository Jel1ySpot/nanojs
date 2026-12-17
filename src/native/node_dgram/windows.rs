//! Windows UDP configuration. Keep socket creation and option handling
//! independent of JS values and handle registration.
use super::{BindOptions, UdpSocket};
use socket2::{Domain, SockRef, Socket, Type};
use std::{
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
};

pub(super) fn bind(address: SocketAddr, options: BindOptions) -> io::Result<UdpSocket> {
    if options.reuse_port {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let socket = Socket::new(Domain::for_address(address), Type::DGRAM, None)?;
    if options.reuse_addr {
        socket.set_reuse_address(true)?;
    }
    if address.is_ipv6() {
        socket.set_only_v6(options.ipv6_only)?;
    }
    if let Some(size) = options.recv_buffer_size {
        socket.set_recv_buffer_size(size as usize)?;
    }
    if let Some(size) = options.send_buffer_size {
        socket.set_send_buffer_size(size as usize)?;
    }
    socket.bind(&address.into())?;
    UdpSocket::try_from(std::net::UdpSocket::from(socket))
}

pub(super) fn disconnect_socket(socket: &UdpSocket) -> io::Result<()> {
    // Winsock removes the peer association on connect to a zeroed address.
    let addr = if socket.local_addr()?.is_ipv4() {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))
    } else {
        SocketAddr::from((Ipv6Addr::UNSPECIFIED, 0))
    };
    connect_socket(socket, addr)
}

pub(super) fn connect_socket(socket: &UdpSocket, target: SocketAddr) -> io::Result<()> {
    SockRef::from(socket).connect(&target.into())
}

pub(super) fn set_interface(socket: &UdpSocket, family: u8, value: &str) -> io::Result<()> {
    let socket = SockRef::from(socket);
    if family == 4 {
        let address = value.parse().map_err(|_| io::ErrorKind::InvalidInput)?;
        socket.set_multicast_if_v4(&address)
    } else {
        use crate::native::socket_addr::{local_scope, scope_id};
        let (ip, zone) = value
            .split_once('%')
            .map_or((value, None), |(ip, z)| (ip, Some(z)));
        let ip: Ipv6Addr = ip.parse().map_err(|_| io::ErrorKind::InvalidInput)?;
        let index = match zone {
            Some(zone) => scope_id(zone).unwrap_or(0),
            None if ip.is_unspecified() => 0,
            None => local_scope(ip).ok_or(io::ErrorKind::AddrNotAvailable)?,
        };
        socket.set_multicast_if_v6(index)
    }
}

pub(super) fn source_membership_socket(
    socket: &UdpSocket,
    family: u8,
    source: &str,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> io::Result<()> {
    if family != 4 {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let parse = |text: &str| {
        text.parse::<Ipv4Addr>()
            .map_err(|_| io::ErrorKind::InvalidInput)
    };
    let source = parse(source)?;
    let group = parse(group)?;
    let interface = parse(interface.unwrap_or("0.0.0.0"))?;
    let socket = SockRef::from(socket);
    if join {
        socket.join_ssm_v4(&source, &group, &interface)
    } else {
        socket.leave_ssm_v4(&source, &group, &interface)
    }
}
