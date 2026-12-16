use super::*;
pub(super) fn membership<'js>(
    ctx: &Ctx<'js>,
    id: f64,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> Result<Object<'js>> {
    let state = crate::native::state::<RefCell<State>>(ctx);
    let syscall = if join {
        "addMembership"
    } else {
        "dropMembership"
    };
    let Some(id) = numeric_id(id) else {
        return sync_error(ctx, "EBADF", "Not running".to_string(), syscall, None);
    };
    let (socket, family) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(ctx, "socket handle is not registered"))?;
        match entry.socket.clone() {
            Some(socket) => (socket, entry.family),
            None => return Err(Exception::throw_type(ctx, "Socket is not bound")),
        }
    };

    let result = if family == 4 {
        let Ok(group) = Ipv4Addr::from_str(group) else {
            return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None);
        };
        let interface = match interface {
            None => Ipv4Addr::UNSPECIFIED,
            Some(value) => match Ipv4Addr::from_str(value) {
                Ok(address) => address,
                Err(_) => {
                    return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None)
                }
            },
        };
        if join {
            socket.join_multicast_v4(group, interface)
        } else {
            socket.leave_multicast_v4(group, interface)
        }
    } else {
        let Ok(group) = Ipv6Addr::from_str(group) else {
            return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None);
        };
        let index = match interface {
            None => 0,
            Some(value) => match Ipv6Addr::from_str(value) {
                Ok(address) if address.is_unspecified() => 0,
                Ok(address) => match ipv6_interface_index(address) {
                    Ok(index) => index,
                    Err(_) => {
                        return sync_error(
                            ctx,
                            "EINVAL",
                            format!("{syscall} EINVAL"),
                            syscall,
                            None,
                        )
                    }
                },
                Err(_) => {
                    return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None)
                }
            },
        };
        if join {
            socket.join_multicast_v6(&group, index)
        } else {
            socket.leave_multicast_v6(&group, index)
        }
    };
    match result {
        Ok(()) => sync_ok(ctx, ()),
        Err(error) => sync_io_error(ctx, &error, syscall),
    }
}

#[cfg(unix)]
fn setsockopt_raw<T>(
    socket: &UdpSocket,
    level: libc::c_int,
    name: libc::c_int,
    value: &T,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            name,
            value as *const T as *const libc::c_void,
            std::mem::size_of::<T>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn invalid_input(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(unix)]
pub(super) fn set_interface(socket: &UdpSocket, family: u8, value: &str) -> io::Result<()> {
    if family == 4 {
        let address = value
            .parse::<Ipv4Addr>()
            .map_err(|_| invalid_input("invalid IPv4 interface address"))?;
        let raw = libc::in_addr {
            s_addr: u32::from_ne_bytes(address.octets()),
        };
        setsockopt_raw(socket, libc::IPPROTO_IP, libc::IP_MULTICAST_IF, &raw)
    } else {
        let (value, zone) = value
            .split_once('%')
            .map_or((value, None), |(v, z)| (v, Some(z)));
        let address = value
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid_input("invalid IPv6 interface address"))?;
        let index = if let Some(zone) = zone {
            scope_id(zone).unwrap_or(0)
        } else if address.is_unspecified() {
            0
        } else {
            ipv6_interface_index(address)?
        };
        setsockopt_raw(
            socket,
            libc::IPPROTO_IPV6,
            libc::IPV6_MULTICAST_IF,
            &(index as libc::c_int),
        )
    }
}

#[cfg(windows)]
pub(super) use super::windows::set_interface;
#[cfg(not(any(unix, windows)))]
pub(super) fn set_interface(_socket: &UdpSocket, _family: u8, _value: &str) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "multicast interface selection requires Unix",
    ))
}

#[cfg(unix)]
fn ipv6_interface_index(address: Ipv6Addr) -> io::Result<u32> {
    use std::ffi::CStr;

    let mut interfaces: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut interfaces) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut current = interfaces;
    let mut found = None;
    while !current.is_null() {
        let interface = unsafe { &*current };
        if !interface.ifa_addr.is_null() {
            let link = unsafe { &*interface.ifa_addr };
            if link.sa_family as libc::c_int == libc::AF_INET6 {
                let raw = unsafe { &*(interface.ifa_addr as *const libc::sockaddr_in6) };
                if Ipv6Addr::from(raw.sin6_addr.s6_addr) == address {
                    let name = unsafe { CStr::from_ptr(interface.ifa_name) };
                    let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
                    if index != 0 {
                        found = Some(index);
                    }
                }
            }
        }
        current = interface.ifa_next;
    }
    unsafe { libc::freeifaddrs(interfaces) };
    found.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "IPv6 interface address is not assigned to a local interface",
        )
    })
}

#[cfg(not(unix))]
fn ipv6_interface_index(_address: Ipv6Addr) -> io::Result<u32> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "IPv6 interface lookup requires Unix",
    ))
}

pub(super) fn source_membership<'js>(
    ctx: &Ctx<'js>,
    id: f64,
    source: &str,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> Result<Object<'js>> {
    let state = crate::native::state::<RefCell<State>>(ctx);
    let syscall = if join {
        "addSourceSpecificMembership"
    } else {
        "dropSourceSpecificMembership"
    };
    let Some(id) = numeric_id(id) else {
        return sync_error(ctx, "EBADF", "Not running".to_string(), syscall, None);
    };
    let (existing, family, options) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(ctx, "socket handle is not registered"))?;
        (entry.socket.clone(), entry.family, entry.options)
    };
    // libuv lazily binds an unbound socket when source-specific membership is
    // configured, so mirror that instead of failing with EBADF.
    let socket = match existing {
        Some(socket) => socket,
        None => {
            let address = if family == 4 {
                IpAddr::V4(Ipv4Addr::UNSPECIFIED)
            } else {
                IpAddr::V6(Ipv6Addr::UNSPECIFIED)
            };
            let socket = match bind_socket(SocketAddr::new(address, 0), options) {
                Ok(socket) => socket,
                Err(error) => return sync_io_error(ctx, &error, syscall),
            };
            {
                if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                    if entry.socket.is_none() {
                        entry.socket = Some(socket.clone());
                    }
                }
            };
            socket
        }
    };

    match source_membership_socket(&socket, family, source, group, interface, join) {
        Ok(()) => match socket.local_addr() {
            Ok(local) => sync_ok(ctx, address_value(ctx, local)?),
            Err(_) => sync_ok(ctx, ()),
        },
        Err(error) => sync_io_error(ctx, &error, syscall),
    }
}

#[cfg(target_os = "linux")]
fn source_membership_socket(
    socket: &UdpSocket,
    family: u8,
    source: &str,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> io::Result<()> {
    if family == 4 {
        let source = source
            .parse::<Ipv4Addr>()
            .map_err(|_| invalid_input("invalid source address"))?;
        let group = group
            .parse::<Ipv4Addr>()
            .map_err(|_| invalid_input("invalid multicast group address"))?;
        let interface = match interface {
            None => Ipv4Addr::UNSPECIFIED,
            Some(value) => value
                .parse::<Ipv4Addr>()
                .map_err(|_| invalid_input("invalid interface address"))?,
        };
        let request = libc::ip_mreq_source {
            imr_multiaddr: libc::in_addr {
                s_addr: u32::from_ne_bytes(group.octets()),
            },
            imr_interface: libc::in_addr {
                s_addr: u32::from_ne_bytes(interface.octets()),
            },
            imr_sourceaddr: libc::in_addr {
                s_addr: u32::from_ne_bytes(source.octets()),
            },
        };
        let name = if join {
            libc::IP_ADD_SOURCE_MEMBERSHIP
        } else {
            libc::IP_DROP_SOURCE_MEMBERSHIP
        };
        setsockopt_raw(socket, libc::IPPROTO_IP, name, &request)
    } else {
        let source = source
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid_input("invalid source address"))?;
        let group = group
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid_input("invalid multicast group address"))?;
        let interface = match interface {
            None => 0,
            Some(value) => {
                let address = value
                    .parse::<Ipv6Addr>()
                    .map_err(|_| invalid_input("invalid interface address"))?;
                if address.is_unspecified() {
                    0
                } else {
                    ipv6_interface_index(address)?
                }
            }
        };
        let mut request: libc::group_source_req = unsafe { std::mem::zeroed() };
        request.gsr_interface = interface;
        request.gsr_group = sockaddr_storage(SocketAddr::V6(SocketAddrV6::new(group, 0, 0, 0))).0;
        request.gsr_source = sockaddr_storage(SocketAddr::V6(SocketAddrV6::new(source, 0, 0, 0))).0;
        let name = if join {
            libc::MCAST_JOIN_SOURCE_GROUP
        } else {
            libc::MCAST_LEAVE_SOURCE_GROUP
        };
        setsockopt_raw(socket, libc::IPPROTO_IPV6, name, &request)
    }
}

#[cfg(windows)]
use super::windows::source_membership_socket;
#[cfg(not(any(target_os = "linux", windows)))]
fn source_membership_socket(
    _socket: &UdpSocket,
    _family: u8,
    _source: &str,
    _group: &str,
    _interface: Option<&str>,
    _join: bool,
) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "source-specific multicast requires Linux",
    ))
}
