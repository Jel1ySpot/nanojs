//! Reverse DNS through Winsock. Called on the blocking pool.
use std::{io, net::SocketAddr};

pub(in crate::native) fn lookup_service(address: SocketAddr) -> io::Result<(String, String)> {
    use windows_sys::Win32::Networking::WinSock::{
        GetNameInfoW, WSACleanup, WSAStartup, NI_NAMEREQD, WSADATA,
    };
    let address = socket2::SockAddr::from(address);
    let mut host = [0u16; 1025];
    let mut service = [0u16; 64];
    let mut data = WSADATA::default();
    // SAFETY: WSAStartup initializes data. Balance each successful startup
    // even when reverse resolution is the first socket operation in a process.
    let status = unsafe { WSAStartup(0x0202, &mut data) };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status));
    }
    // SAFETY: the address and both UTF-16 buffers remain live throughout the call.
    let status = unsafe {
        let result = GetNameInfoW(
            address.as_ptr().cast(),
            address.len(),
            host.as_mut_ptr(),
            host.len() as u32,
            service.as_mut_ptr(),
            service.len() as u32,
            NI_NAMEREQD as i32,
        );
        WSACleanup();
        result
    };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status));
    }
    let decode =
        |buf: &[u16]| String::from_utf16_lossy(buf.split(|&c| c == 0).next().unwrap_or_default());
    Ok((decode(&host), decode(&service)))
}

/// Prefer active, low-metric interfaces. Keep each adapter's DNS order
/// within a metric and remove duplicates shared by multiple adapters.
pub(in crate::native) fn servers() -> io::Result<Vec<std::net::IpAddr>> {
    let adapters = ipconfig::get_adapters().map_err(io::Error::other)?;
    let mut ranked = Vec::new();
    for adapter in adapters {
        if adapter.oper_status() != ipconfig::OperStatus::IfOperStatusUp {
            continue;
        }
        for &ip in adapter.dns_servers() {
            if ip.is_unspecified() || ip.is_multicast() {
                continue;
            }
            let metric = if ip.is_ipv4() {
                adapter.ipv4_metric()
            } else {
                adapter.ipv6_metric()
            };
            ranked.push((metric, ip));
        }
    }
    ranked.sort_by_key(|&(metric, _)| metric);
    let mut servers = Vec::new();
    for (_, ip) in ranked {
        if !servers.contains(&ip) {
            servers.push(ip)
        }
    }
    Ok(servers)
}
