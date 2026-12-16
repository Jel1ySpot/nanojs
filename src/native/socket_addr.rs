use std::net::{SocketAddr, SocketAddrV6};
pub(super) fn scope_id(zone: &str) -> Option<u32> {
    if let Ok(index) = zone.parse() {
        return Some(index);
    }
    #[cfg(unix)]
    {
        let name = std::ffi::CString::new(zone).ok()?;
        let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
        return (index != 0).then_some(index);
    }
    #[cfg(not(unix))]
    None
}
pub(super) fn endpoint(host: &str, port: u16, family: u8) -> Option<SocketAddr> {
    let address = if let Some((ip, zone)) = host.split_once('%') {
        SocketAddr::V6(SocketAddrV6::new(
            ip.parse().ok()?,
            port,
            0,
            scope_id(zone)?,
        ))
    } else {
        SocketAddr::new(host.parse().ok()?, port)
    };
    family_matches(family, address).then_some(address)
}
pub(super) fn display_ip(address: SocketAddr) -> String {
    if let SocketAddr::V6(v6) = address {
        if v6.scope_id() != 0 {
            return format!("{}%{}", v6.ip(), v6.scope_id());
        }
    }
    address.ip().to_string()
}
pub(super) fn family_matches(family: u8, address: SocketAddr) -> bool {
    family == 0 || (family == 4) == address.is_ipv4()
}
#[cfg(unix)]
pub(super) fn sockaddr_storage(address: SocketAddr) -> (libc::sockaddr_storage, libc::socklen_t) {
    unsafe {
        let mut storage: libc::sockaddr_storage = std::mem::zeroed();
        match address {
            SocketAddr::V4(address) => {
                let raw =
                    &mut *(&mut storage as *mut libc::sockaddr_storage as *mut libc::sockaddr_in);
                raw.sin_family = libc::AF_INET as libc::sa_family_t;
                raw.sin_port = address.port().to_be();
                raw.sin_addr.s_addr = u32::from_ne_bytes(address.ip().octets());
                (
                    storage,
                    std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
                )
            }
            SocketAddr::V6(address) => {
                let raw =
                    &mut *(&mut storage as *mut libc::sockaddr_storage as *mut libc::sockaddr_in6);
                raw.sin6_family = libc::AF_INET6 as libc::sa_family_t;
                raw.sin6_port = address.port().to_be();
                raw.sin6_flowinfo = address.flowinfo();
                raw.sin6_addr.s6_addr = address.ip().octets();
                raw.sin6_scope_id = address.scope_id();
                (
                    storage,
                    std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t,
                )
            }
        }
    }
}
