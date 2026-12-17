//! DNS bridge for `node:dns` and `node:dns/promises`.
//!
//! Two distinct resolution paths are exposed:
//!
//! * `lookup`/`lookupService` ask the operating system (`getaddrinfo` via
//!   `ToSocketAddrs`, and `getnameinfo` via libc) on the bounded blocking
//!   pool. They honor the host's NSS configuration (`/etc/hosts`, mDNS, ...).
//! * `resolve*` speaks DNS itself. Queries are encoded with `hickory-proto`
//!   and transported with `async-net` UDP/TCP. Message IDs and question
//!   sections are validated, truncated UDP replies fall back to TCP, and the
//!   server list comes from `setServers` or `/etc/resolv.conf`.
//!
//! No Tokio, c-ares, or libuv is involved. Payloads crossing a task boundary
//! are owned `Send` data; the JavaScript callbacks are invoked by the event
//! loop on the JS thread.

use super::handle::CancelToken;
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::str::FromStr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_net::UdpSocket;
use futures_lite::future::race;
use futures_lite::io::{AsyncReadExt, AsyncWriteExt};
use hickory_proto::op::{Message, MessageType, OpCode, Query, ResponseCode};
use hickory_proto::rr::{Name, RData, Record, RecordType};
use rquickjs::{Array, ArrayBuffer, Ctx, Exception, IntoJs, Object, Promise, Result};

use crate::engine::event_loop::TaskDelivery;

type Queries = RefCell<HashMap<u64, CancelToken>>;
const MAX_MESSAGE: usize = 65_535;
const MAX_CNAME_CHAIN: usize = 8;

static QUERY_COUNTER: AtomicU32 = AtomicU32::new(1);

#[derive(Clone, Debug)]
struct DnsError {
    code: &'static str,
    message: String,
    syscall: &'static str,
    hostname: Option<String>,
    errno: Option<i32>,
}

impl DnsError {
    fn new(code: &'static str, message: impl Into<String>, syscall: &'static str) -> Self {
        Self {
            code,
            message: message.into(),
            syscall,
            hostname: None,
            errno: None,
        }
    }

    fn with_hostname(mut self, hostname: impl Into<String>) -> Self {
        self.hostname = Some(hostname.into());
        self
    }

    fn with_errno(mut self, errno: Option<i32>) -> Self {
        self.errno = errno;
        self
    }

    fn with_syscall(mut self, syscall: &'static str) -> Self {
        self.syscall = syscall;
        self
    }

    fn delivery(self) -> TaskDelivery {
        TaskDelivery::reject(move |ctx| {
            let object = Object::new(ctx.clone())?;
            object.set("code", self.code)?;
            object.set("message", self.message.as_str())?;
            object.set("syscall", self.syscall)?;
            match self.hostname.as_deref() {
                Some(hostname) => object.set("hostname", hostname)?,
                None => object.set("hostname", rquickjs::Value::new_null(ctx.clone()))?,
            }
            if let Some(errno) = self.errno {
                object.set("errno", errno)?;
            }
            Ok(object.into_value())
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Server {
    ip: IpAddr,
    port: u16,
}

impl Server {
    fn socket_addr(self) -> SocketAddr {
        SocketAddr::new(self.ip, self.port)
    }

    fn canonical(self) -> String {
        match (self.ip, self.port) {
            (ip, 53) => ip.to_string(),
            (IpAddr::V4(ip), port) => format!("{ip}:{port}"),
            (IpAddr::V6(ip), port) => format!("[{ip}]:{port}"),
        }
    }
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let dns = Object::new(ctx.clone())?;
    dns.set("_systemServers", js_system_servers)?;
    dns.set("_normalizeServers", js_normalize_servers)?;
    dns.set("_lookup", js_lookup)?;
    dns.set("_lookupService", js_lookup_service)?;
    dns.set("_query", js_query)?;
    dns.set("_cancel", js_cancel)?;
    Ok(dns)
}

#[rquickjs::function]
pub fn system_servers<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    #[cfg(not(windows))]
    let servers = read_system_servers();
    #[cfg(windows)]
    let servers = super::windows::dns::servers()
        .map_err(|_| {
            throw_code(
                &ctx,
                DnsError::new(
                    "EIO",
                    "cannot enumerate configured DNS servers",
                    "getServers",
                ),
            )
        })?
        .into_iter()
        .map(|ip| Server { ip, port: 53 });
    let array = Array::new(ctx.clone())?;
    for (index, server) in servers.into_iter().enumerate() {
        array.set(index, server.canonical())?;
    }
    Ok(array)
}

#[rquickjs::function]
pub fn normalize_servers<'js>(ctx: Ctx<'js>, servers: Vec<String>) -> Result<Array<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, input) in servers.iter().enumerate() {
        let server = parse_server(input).map_err(|error| throw_code(&ctx, error))?;
        array.set(index, server.canonical())?;
    }
    Ok(array)
}

#[rquickjs::function]
pub fn lookup<'js>(
    ctx: Ctx<'js>,
    hostname: String,
    family: i32,
    all: bool,
    order: String,
) -> Result<Promise<'js>> {
    let family = match family {
        0 | 4 | 6 => family,
        _ => return Err(Exception::throw_type(&ctx, "family must be 0, 4, or 6")),
    };
    let order = match order.as_str() {
        "verbatim" | "ipv4first" | "ipv6first" => order,
        _ => {
            return Err(Exception::throw_type(
                &ctx,
                "order must be 'verbatim', 'ipv4first', or 'ipv6first'",
            ))
        }
    };
    let target = hostname.clone();
    let future = async move {
        let result =
            blocking::unblock(move || lookup_blocking(&hostname, family, all, &order)).await;
        match result {
            Ok(addresses) => TaskDelivery::resolve(move |ctx| {
                let array = Array::new(ctx.clone())?;
                for (index, (address, family)) in addresses.iter().enumerate() {
                    let entry = Object::new(ctx.clone())?;
                    entry.set("address", address.as_str())?;
                    entry.set("family", *family)?;
                    array.set(index, entry)?;
                }
                Ok(array.into_value())
            }),
            Err(error) => error.with_hostname(target).delivery(),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn lookup_service<'js>(ctx: Ctx<'js>, address: String, port: f64) -> Result<Promise<'js>> {
    let port = validate_port(&ctx, port)?;
    if IpAddr::from_str(&address).is_err() {
        return Err(throw_code(
            &ctx,
            DnsError::new(
                "ERR_INVALID_IP_ADDRESS",
                format!("Invalid IP address: {address}"),
                "getnameinfo",
            ),
        ));
    }
    let target = address.clone();
    let future = async move {
        let result = blocking::unblock(move || lookup_service_blocking(&address, port)).await;
        match result {
            Ok((hostname, service)) => TaskDelivery::resolve(move |ctx| {
                let object = Object::new(ctx.clone())?;
                object.set("hostname", hostname.as_str())?;
                object.set("service", service.as_str())?;
                Ok(object.into_value())
            }),
            Err(error) => error.with_hostname(target).delivery(),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
fn cancel(ctx: Ctx<'_>, id: u64) {
    if let Some(token) = super::state::<Queries>(&ctx).borrow_mut().remove(&id) {
        token.close();
    }
}
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn query<'js>(
    ctx: Ctx<'js>,
    servers: Vec<String>,
    hostname: String,
    rtype: String,
    timeout_ms: u32,
    tries: u32,
    max_timeout: u32,
    ipv4: Option<String>,
    ipv6: Option<String>,
    ttl: bool,
    id: u64,
    reverse: Option<String>,
) -> Result<Promise<'js>> {
    let record_type = record_type_from_name(&rtype).ok_or_else(|| {
        throw_code(
            &ctx,
            DnsError::new(
                "ERR_INVALID_ARG_VALUE",
                format!("Invalid DNS record type: {rtype}"),
                "query",
            ),
        )
    })?;
    let mut parsed_servers = Vec::with_capacity(servers.len());
    for input in &servers {
        parsed_servers.push(parse_server(input).map_err(|error| throw_code(&ctx, error))?);
    }
    let addresses = [ipv4, ipv6].map(|ip| ip.as_deref().and_then(|s| s.parse::<IpAddr>().ok()));
    let timeout = Duration::from_millis(u64::from(timeout_ms.max(1)));
    let cap = if max_timeout == 0 {
        Duration::MAX
    } else {
        Duration::from_millis(max_timeout.into())
    };
    let query_name = match canonical_name(&hostname) {
        Ok(name) => name,
        Err(error) => return Err(throw_code(&ctx, error.with_hostname(hostname))),
    };
    let target = hostname.clone();
    let syscall = query_syscall(record_type);
    let queries = super::state::<Queries>(&ctx);
    let cancel = CancelToken::new();
    queries.borrow_mut().insert(id, cancel.clone());
    let future = async move {
        #[cfg(unix)]
        if let Some(address) = reverse.and_then(|value| value.parse().ok()) {
            if let Some(names) = blocking::unblock(move || hosts_names(address)).await {
                queries.borrow_mut().remove(&id);
                return TaskDelivery::resolve(move |ctx| names.into_js(ctx));
            }
        }
        #[cfg(not(unix))]
        let _ = reverse;
        let result = if hostname
            .trim_end_matches('.')
            .to_ascii_lowercase()
            .ends_with(".onion")
        {
            Err(DnsError::new("ENOTFOUND", "special-use domain", syscall))
        } else if parsed_servers.is_empty() {
            Err(DnsError::new(
                "UNKNOWN_ARES_ERROR",
                "no DNS servers",
                syscall,
            ))
        } else {
            race(
                resolve_query(
                    parsed_servers,
                    query_name,
                    record_type,
                    timeout,
                    tries,
                    cap,
                    addresses,
                ),
                async {
                    cancel.cancelled().await;
                    Err(DnsError::new("ECANCELLED", "DNS query cancelled", syscall))
                },
            )
            .await
        };
        queries.borrow_mut().remove(&id);
        match result {
            Ok(records) => TaskDelivery::resolve(move |ctx| {
                let array = Array::new(ctx.clone())?;
                let mut index = 0usize;
                for record in records {
                    let value = if ttl && matches!(record_type, RecordType::A | RecordType::AAAA) {
                        let object = Object::new(ctx.clone())?;
                        object.set("address", record_to_value(ctx, record.data())?)?;
                        object.set("ttl", f64::from(record.ttl()))?;
                        Ok(object.into_value())
                    } else if record_type == RecordType::ANY {
                        record_any_to_value(&ctx, &record)
                    } else {
                        record_to_value(&ctx, record.data())
                    };
                    match value {
                        Ok(value) => {
                            array.set(index, value)?;
                            index += 1;
                        }
                        Err(error) => return Err(error),
                    }
                }
                Ok(array.into_value())
            }),
            Err(error) => error.with_hostname(target).with_syscall(syscall).delivery(),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[cfg(unix)]
fn hosts_names(address: IpAddr) -> Option<Vec<String>> {
    let hosts = std::fs::read_to_string("/etc/hosts").ok()?;
    for line in hosts.lines() {
        let mut fields = line.split('#').next()?.split_ascii_whitespace();
        if fields.next().and_then(|ip| ip.parse::<IpAddr>().ok()) != Some(address) {
            continue;
        }
        let Some(canonical) = fields.next() else {
            continue;
        };
        let mut names: Vec<_> = fields.map(str::to_owned).collect();
        if names.is_empty() {
            names.push(canonical.to_owned());
        }
        return Some(names);
    }
    None
}

fn throw_code(ctx: &Ctx<'_>, error: DnsError) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), &error.message) {
        Ok(exception) => {
            let object = exception.as_object();
            let _ = object.set("code", error.code);
            let _ = object.set("syscall", error.syscall);
            if let Some(hostname) = error.hostname.as_deref() {
                let _ = object.set("hostname", hostname);
            }
            if let Some(errno) = error.errno {
                let _ = object.set("errno", errno);
            }
            exception.throw()
        }
        Err(caught) => caught,
    }
}

// ---------------------------------------------------------------------------
// lookup / lookupService (operating system path)
// ---------------------------------------------------------------------------

fn lookup_blocking(
    hostname: &str,
    family: i32,
    all: bool,
    order: &str,
) -> std::result::Result<Vec<(String, i32)>, DnsError> {
    let mut addresses: Vec<(String, i32)> = Vec::new();

    if let Ok(ip) = IpAddr::from_str(hostname) {
        let literal_family = if ip.is_ipv4() { 4 } else { 6 };
        if family_matches(family, ip.is_ipv4()) {
            addresses.push((ip.to_string(), literal_family));
        }
    } else {
        let resolved = (hostname, 0u16)
            .to_socket_addrs()
            .map_err(|error| lookup_error(error, hostname))?;
        let mut seen: Vec<(IpAddr, i32)> = Vec::new();
        for address in resolved {
            let ip = address.ip();
            let resolved_family = if ip.is_ipv4() { 4 } else { 6 };
            if !family_matches(family, ip.is_ipv4()) {
                continue;
            }
            if seen.iter().any(|(existing, _)| *existing == ip) {
                continue;
            }
            seen.push((ip, resolved_family));
        }
        match order {
            "ipv4first" => seen.sort_by_key(|(ip, _)| if ip.is_ipv4() { 0 } else { 1 }),
            "ipv6first" => seen.sort_by_key(|(ip, _)| if ip.is_ipv6() { 0 } else { 1 }),
            _ => {}
        }
        if all {
            addresses.extend(
                seen.into_iter()
                    .map(|(ip, family)| (ip.to_string(), family)),
            );
        } else {
            addresses.extend(
                seen.into_iter()
                    .take(1)
                    .map(|(ip, family)| (ip.to_string(), family)),
            );
        }
    }

    if addresses.is_empty() {
        return Err(DnsError::new(
            "ENOTFOUND",
            format!("getaddrinfo ENOTFOUND {hostname}"),
            "getaddrinfo",
        ));
    }
    Ok(addresses)
}

fn family_matches(family: i32, is_v4: bool) -> bool {
    family == 0 || (family == 4 && is_v4) || (family == 6 && !is_v4)
}

fn lookup_code(error: &io::Error) -> &'static str {
    match error.raw_os_error() {
        #[cfg(windows)]
        Some(11001 | 11004) => "ENOTFOUND", // WSAHOST_NOT_FOUND, WSANO_DATA
        #[cfg(windows)]
        Some(11002) => "EAI_AGAIN", // WSATRY_AGAIN
        #[cfg(unix)]
        Some(libc::EAI_NONAME) | Some(libc::EAI_NODATA) => "ENOTFOUND",
        #[cfg(unix)]
        Some(libc::EAI_AGAIN) => "EAI_AGAIN",
        #[cfg(unix)]
        Some(libc::EAI_MEMORY) => "ENOMEM",
        #[cfg(unix)]
        Some(libc::EAI_SYSTEM) => "EAI_SYSTEM",
        _ => {
            let text = error.to_string().to_ascii_lowercase();
            if text.contains("name or service not known")
                || text.contains("nodename nor servname")
                || text.contains("no such host")
            {
                "ENOTFOUND"
            } else if text.contains("temporary failure in name resolution") {
                "EAI_AGAIN"
            } else {
                "EAI_FAIL"
            }
        }
    }
}

fn lookup_error(error: io::Error, hostname: &str) -> DnsError {
    let code = lookup_code(&error);
    DnsError::new(
        code,
        format!("getaddrinfo {code} {hostname}: {error}"),
        "getaddrinfo",
    )
    .with_errno(error.raw_os_error())
}

#[cfg(unix)]
fn lookup_service_blocking(
    address: &str,
    port: u16,
) -> std::result::Result<(String, String), DnsError> {
    use std::mem;
    use std::os::raw::c_char;

    let ip = IpAddr::from_str(address).map_err(|_| {
        DnsError::new(
            "ERR_INVALID_IP_ADDRESS",
            format!("Invalid IP address: {address}"),
            "getnameinfo",
        )
    })?;
    let mut storage: libc::sockaddr_storage = unsafe { mem::zeroed() };
    let (pointer, length) = match ip {
        IpAddr::V4(v4) => {
            let entry = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in) };
            entry.sin_family = libc::AF_INET as libc::sa_family_t;
            entry.sin_port = port.to_be();
            entry.sin_addr.s_addr = u32::from_ne_bytes(v4.octets());
            (
                &storage as *const _ as *const libc::sockaddr,
                mem::size_of::<libc::sockaddr_in>(),
            )
        }
        IpAddr::V6(v6) => {
            let entry = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in6) };
            entry.sin6_family = libc::AF_INET6 as libc::sa_family_t;
            entry.sin6_port = port.to_be();
            entry.sin6_addr.s6_addr = v6.octets();
            entry.sin6_scope_id = 0;
            (
                &storage as *const _ as *const libc::sockaddr,
                mem::size_of::<libc::sockaddr_in6>(),
            )
        }
    };
    let mut host = [0 as c_char; 1025];
    let mut service = [0 as c_char; 64];
    let result = unsafe {
        libc::getnameinfo(
            pointer,
            length as libc::socklen_t,
            host.as_mut_ptr(),
            host.len() as libc::socklen_t,
            service.as_mut_ptr(),
            service.len() as libc::socklen_t,
            libc::NI_NAMEREQD,
        )
    };
    if result != 0 {
        let code = gai_code(result);
        return Err(DnsError::new(
            code,
            format!(
                "getnameinfo {code}: {}",
                io::Error::from_raw_os_error(result)
            ),
            "getnameinfo",
        )
        .with_errno(Some(result)));
    }
    let hostname = unsafe { std::ffi::CStr::from_ptr(host.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    let service = unsafe { std::ffi::CStr::from_ptr(service.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    Ok((hostname, service))
}

#[cfg(windows)]
fn lookup_service_blocking(
    address: &str,
    port: u16,
) -> std::result::Result<(String, String), DnsError> {
    let ip = IpAddr::from_str(address).map_err(|_| {
        DnsError::new(
            "ERR_INVALID_IP_ADDRESS",
            format!("Invalid IP address: {address}"),
            "getnameinfo",
        )
    })?;
    super::windows::dns::lookup_service(std::net::SocketAddr::new(ip, port)).map_err(|error| {
        let code = lookup_code(&error);
        DnsError::new(
            code,
            format!(
                "getnameinfo {code}: {}",
                super::windows::errno::message(code)
            ),
            "getnameinfo",
        )
        .with_errno(Some(-super::windows::errno::number(code)))
    })
}

#[cfg(not(any(unix, windows)))]
fn lookup_service_blocking(
    _address: &str,
    _port: u16,
) -> std::result::Result<(String, String), DnsError> {
    Err(DnsError::new(
        "ENOTSUP",
        "dns.lookupService is not implemented on this platform",
        "getnameinfo",
    ))
}

#[cfg(unix)]
fn gai_code(code: i32) -> &'static str {
    if code == libc::EAI_AGAIN {
        "EAI_AGAIN"
    } else if code == libc::EAI_NONAME {
        "ENOTFOUND"
    } else if code == libc::EAI_MEMORY {
        "ENOMEM"
    } else if code == libc::EAI_SYSTEM {
        "EAI_SYSTEM"
    } else if code == libc::EAI_FAIL {
        "EAI_FAIL"
    } else {
        "EAI_FAIL"
    }
}

// ---------------------------------------------------------------------------
// DNS protocol queries
// ---------------------------------------------------------------------------

async fn resolve_query(
    servers: Vec<Server>,
    name: Name,
    rtype: RecordType,
    timeout: Duration,
    tries: u32,
    cap: Duration,
    addresses: [Option<IpAddr>; 2],
) -> std::result::Result<Vec<Record>, DnsError> {
    let mut last = DnsError::new("ETIMEOUT", "DNS query timed out", query_syscall(rtype));
    let mut timeout = timeout.min(cap);
    for _ in 0..tries {
        for server in &servers {
            let local =
                addresses[usize::from(server.ip.is_ipv6())].map(|ip| SocketAddr::new(ip, 0));
            match resolve_on_server(*server, name.clone(), rtype, timeout, local).await {
                Ok(records) => return Ok(records),
                Err(error)
                    if error.code == "ENOTFOUND"
                        || error.code == "ENODATA"
                        || error.code == "EBADNAME" =>
                {
                    return Err(error)
                }
                Err(error) => last = error,
            }
        }
        timeout = timeout.saturating_mul(2).min(cap);
    }
    Err(last)
}

async fn resolve_on_server(
    server: Server,
    mut name: Name,
    rtype: RecordType,
    timeout: Duration,
    local: Option<SocketAddr>,
) -> std::result::Result<Vec<Record>, DnsError> {
    let mut visited: Vec<String> = Vec::new();
    for _ in 0..MAX_CNAME_CHAIN {
        let message = query_attempt(server, &name, rtype, timeout, local).await?;
        let records = extract_records(message.answers(), rtype);
        if !records.is_empty() {
            return Ok(records);
        }
        if matches!(rtype, RecordType::A | RecordType::AAAA) {
            if let Some(target) = cname_target(message.answers()) {
                let text = canonical_text(&target);
                if visited.iter().any(|seen| seen == &text) {
                    return Err(DnsError::new(
                        "EBADRESP",
                        format!("CNAME loop detected for {text}"),
                        query_syscall(rtype),
                    ));
                }
                visited.push(text);
                name = target;
                continue;
            }
        }
        return Err(DnsError::new(
            "ENODATA",
            format!(
                "{} {}: no records of the requested type",
                query_syscall(rtype),
                canonical_text(&name)
            ),
            query_syscall(rtype),
        ));
    }
    Err(DnsError::new(
        "EBADRESP",
        "CNAME chain is too long",
        query_syscall(rtype),
    ))
}

async fn query_attempt(
    server: Server,
    name: &Name,
    rtype: RecordType,
    timeout: Duration,
    local: Option<SocketAddr>,
) -> std::result::Result<Message, DnsError> {
    let id = next_id();
    let request = build_query(name, rtype, id)
        .map_err(|error| DnsError::new("EBADQUERY", error, query_syscall(rtype)))?;
    let response = query_udp(server, &request, timeout, local).await?;
    let message = Message::from_vec(&response).map_err(|error| {
        DnsError::new(
            "EBADRESP",
            format!("bad DNS response from {}: {error}", server.socket_addr()),
            query_syscall(rtype),
        )
    })?;
    validate_response(&message, name, rtype, id, server)?;
    if message.truncated() {
        let response = query_tcp(server, &request, timeout, local).await?;
        let message = Message::from_vec(&response).map_err(|error| {
            DnsError::new(
                "EBADRESP",
                format!(
                    "bad TCP DNS response from {}: {error}",
                    server.socket_addr()
                ),
                query_syscall(rtype),
            )
        })?;
        validate_response(&message, name, rtype, id, server)?;
        return response_code(&message, server, rtype).map(|_| message);
    }
    response_code(&message, server, rtype).map(|_| message)
}

fn build_query(
    name: &Name,
    rtype: RecordType,
    id: u16,
) -> std::result::Result<Vec<u8>, hickory_proto::ProtoError> {
    let mut message = Message::new();
    message
        .set_id(id)
        .set_message_type(MessageType::Query)
        .set_op_code(OpCode::Query)
        .set_recursion_desired(true)
        .add_query(Query::query(name.clone(), rtype));
    message.to_vec()
}

fn validate_response(
    message: &Message,
    name: &Name,
    rtype: RecordType,
    id: u16,
    server: Server,
) -> std::result::Result<(), DnsError> {
    if message.message_type() != MessageType::Response {
        return Err(DnsError::new(
            "EBADRESP",
            format!("{} returned a non-response message", server.socket_addr()),
            query_syscall(rtype),
        ));
    }
    if message.id() != id {
        return Err(DnsError::new(
            "EBADRESP",
            format!(
                "{} returned a response with the wrong id ({} != {id})",
                server.socket_addr(),
                message.id()
            ),
            query_syscall(rtype),
        ));
    }
    if message.op_code() != OpCode::Query {
        return Err(DnsError::new(
            "EBADRESP",
            format!("{} returned a non-query opcode", server.socket_addr()),
            query_syscall(rtype),
        ));
    }
    let expected = canonical_text(name);
    let matches = message.queries().iter().any(|query| {
        query.query_type() == rtype && canonical_text(query.name()).eq_ignore_ascii_case(&expected)
    });
    if !matches {
        return Err(DnsError::new(
            "EBADRESP",
            format!(
                "{} returned a response for an unexpected question",
                server.socket_addr()
            ),
            query_syscall(rtype),
        ));
    }
    Ok(())
}

fn response_code(
    message: &Message,
    server: Server,
    rtype: RecordType,
) -> std::result::Result<(), DnsError> {
    match message.response_code() {
        ResponseCode::NoError => Ok(()),
        ResponseCode::NXDomain => Err(DnsError::new(
            "ENOTFOUND",
            format!("DNS server {} returned NXDOMAIN", server.socket_addr()),
            query_syscall(rtype),
        )),
        ResponseCode::ServFail => Err(DnsError::new(
            "ESERVFAIL",
            format!("DNS server {} returned SERVFAIL", server.socket_addr()),
            query_syscall(rtype),
        )),
        ResponseCode::Refused => Err(DnsError::new(
            "ECONNREFUSED",
            format!("DNS server {} refused the query", server.socket_addr()),
            query_syscall(rtype),
        )),
        ResponseCode::NotImp => Err(DnsError::new(
            "ENOTIMP",
            format!(
                "DNS server {} does not implement the query",
                server.socket_addr()
            ),
            query_syscall(rtype),
        )),
        code => Err(DnsError::new(
            "EBADRESP",
            format!(
                "DNS server {} returned response code {code:?}",
                server.socket_addr()
            ),
            query_syscall(rtype),
        )),
    }
}

async fn query_udp(
    server: Server,
    request: &[u8],
    timeout: Duration,
    local: Option<SocketAddr>,
) -> std::result::Result<Vec<u8>, DnsError> {
    let bind = local.unwrap_or_else(|| {
        SocketAddr::new(
            if server.ip.is_ipv4() {
                std::net::Ipv4Addr::UNSPECIFIED.into()
            } else {
                std::net::Ipv6Addr::UNSPECIFIED.into()
            },
            0,
        )
    });
    let socket = UdpSocket::bind(bind)
        .await
        .map_err(|error| io_error(error, "queryA", server, None))?;
    socket
        .connect(server.socket_addr())
        .await
        .map_err(|error| io_error(error, "queryA", server, None))?;
    socket
        .send(request)
        .await
        .map_err(|error| io_error(error, "queryA", server, None))?;

    let mut buffer = vec![0u8; MAX_MESSAGE];
    match timeout_future(timeout, socket.recv(&mut buffer)).await {
        None => Err(DnsError::new(
            "ETIMEOUT",
            format!("DNS query to {} timed out", server.socket_addr()),
            "queryA",
        )),
        Some(Err(error)) => Err(io_error(error, "queryA", server, None)),
        Some(Ok(count)) => {
            buffer.truncate(count);
            if buffer.len() < 12 {
                return Err(DnsError::new(
                    "EBADRESP",
                    format!("short DNS response from {}", server.socket_addr()),
                    "queryA",
                ));
            }
            Ok(buffer)
        }
    }
}

async fn query_tcp(
    server: Server,
    request: &[u8],
    timeout: Duration,
    local: Option<SocketAddr>,
) -> std::result::Result<Vec<u8>, DnsError> {
    if request.len() > u16::MAX as usize {
        return Err(DnsError::new(
            "EBADQUERY",
            "DNS query is too large for TCP framing",
            "queryA",
        ));
    }
    let server_addr = server.socket_addr();
    let operation = async {
        let mut stream = super::node_net::connect_one(server_addr, local)
            .await
            .map_err(|error| io_error(error, "queryA", server, None))?;
        stream
            .write_all(&(request.len() as u16).to_be_bytes())
            .await
            .map_err(|error| io_error(error, "queryA", server, None))?;
        stream
            .write_all(request)
            .await
            .map_err(|error| io_error(error, "queryA", server, None))?;
        let mut length = [0u8; 2];
        stream
            .read_exact(&mut length)
            .await
            .map_err(|error| io_error(error, "queryA", server, None))?;
        let length = u16::from_be_bytes(length) as usize;
        if length == 0 || length > MAX_MESSAGE {
            return Err(DnsError::new(
                "EBADRESP",
                format!("invalid TCP DNS message length from {server_addr}"),
                "queryA",
            ));
        }
        let mut buffer = vec![0u8; length];
        stream
            .read_exact(&mut buffer)
            .await
            .map_err(|error| io_error(error, "queryA", server, None))?;
        Ok(buffer)
    };
    match timeout_future(timeout, operation).await {
        None => Err(DnsError::new(
            "ETIMEOUT",
            format!("TCP DNS query to {server_addr} timed out"),
            "queryA",
        )),
        Some(result) => result,
    }
}

async fn timeout_future<F, T>(duration: Duration, future: F) -> Option<T>
where
    F: Future<Output = T>,
{
    race(async { Some(future.await) }, async {
        async_io::Timer::after(duration).await;
        None
    })
    .await
}

fn next_id() -> u16 {
    let sequence = QUERY_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.subsec_nanos())
        .unwrap_or(0);
    ((sequence.wrapping_mul(2654435761) ^ nanos ^ std::process::id()) & 0xffff) as u16
}

fn extract_records(answers: &[Record], rtype: RecordType) -> Vec<Record> {
    answers
        .iter()
        .filter(|record| rtype == RecordType::ANY || record.record_type() == rtype)
        .cloned()
        .collect()
}

fn cname_target(answers: &[Record]) -> Option<Name> {
    answers.iter().find_map(|record| match record.data() {
        RData::CNAME(target) => Some(target.0.clone()),
        _ => None,
    })
}

fn record_to_value<'js>(ctx: &Ctx<'js>, record: &RData) -> rquickjs::Result<rquickjs::Value<'js>> {
    match record {
        RData::A(address) => Ok(address.0.to_string().into_js(ctx)?),
        RData::AAAA(address) => Ok(address.0.to_string().into_js(ctx)?),
        RData::CNAME(name) => Ok(name_string(&name.0).into_js(ctx)?),
        RData::NS(name) => Ok(name_string(&name.0).into_js(ctx)?),
        RData::PTR(name) => Ok(name_string(&name.0).into_js(ctx)?),
        RData::MX(mx) => {
            let object = Object::new(ctx.clone())?;
            object.set("priority", mx.preference())?;
            object.set("exchange", name_string(mx.exchange()))?;
            Ok(object.into_value())
        }
        RData::TXT(txt) => {
            let array = Array::new(ctx.clone())?;
            for (index, chunk) in txt.txt_data().iter().enumerate() {
                array.set(index, String::from_utf8_lossy(chunk).into_owned())?;
            }
            Ok(array.into_value())
        }
        RData::SRV(srv) => {
            let object = Object::new(ctx.clone())?;
            object.set("priority", srv.priority())?;
            object.set("weight", srv.weight())?;
            object.set("port", srv.port())?;
            object.set("name", name_string(srv.target()))?;
            Ok(object.into_value())
        }
        RData::CAA(caa) => {
            let object = Object::new(ctx.clone())?;
            object.set("critical", if caa.issuer_critical() { 128 } else { 0 })?;
            let value = String::from_utf8_lossy(caa.raw_value()).into_owned();
            match caa.tag().as_str() {
                "issue" => object.set("issue", value)?,
                "issuewild" => object.set("issuewild", value)?,
                "iodef" => object.set("iodef", value)?,
                other => object.set("tag", other)?,
            }
            Ok(object.into_value())
        }
        RData::SOA(soa) => {
            let object = Object::new(ctx.clone())?;
            object.set("nsname", name_string(soa.mname()))?;
            object.set("hostmaster", name_string(soa.rname()))?;
            object.set("serial", f64::from(soa.serial()))?;
            object.set("refresh", soa.refresh())?;
            object.set("retry", soa.retry())?;
            object.set("expire", soa.expire())?;
            object.set("minttl", f64::from(soa.minimum()))?;
            Ok(object.into_value())
        }
        RData::NAPTR(naptr) => {
            let object = Object::new(ctx.clone())?;
            object.set("flags", String::from_utf8_lossy(naptr.flags()).into_owned())?;
            object.set(
                "service",
                String::from_utf8_lossy(naptr.services()).into_owned(),
            )?;
            object.set(
                "regexp",
                String::from_utf8_lossy(naptr.regexp()).into_owned(),
            )?;
            object.set("replacement", name_string(naptr.replacement()))?;
            object.set("order", naptr.order())?;
            object.set("preference", naptr.preference())?;
            Ok(object.into_value())
        }
        RData::TLSA(tlsa) => {
            let object = Object::new(ctx.clone())?;
            object.set("certUsage", u8::from(tlsa.cert_usage()))?;
            object.set("selector", u8::from(tlsa.selector()))?;
            object.set("match", u8::from(tlsa.matching()))?;
            object.set(
                "data",
                ArrayBuffer::new(ctx.clone(), tlsa.cert_data().to_vec())?,
            )?;
            Ok(object.into_value())
        }
        _ => Ok(rquickjs::Value::new_undefined(ctx.clone())),
    }
}

fn record_any_to_value<'js>(
    ctx: &Ctx<'js>,
    record: &Record,
) -> rquickjs::Result<rquickjs::Value<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("type", record.record_type().to_string())?;
    match record.data() {
        RData::A(address) => {
            object.set("address", address.0.to_string())?;
            object.set("ttl", f64::from(record.ttl()))?;
        }
        RData::AAAA(address) => {
            object.set("address", address.0.to_string())?;
            object.set("ttl", f64::from(record.ttl()))?;
        }
        RData::CNAME(name) => {
            object.set("value", name_string(&name.0))?;
        }
        RData::NS(name) => {
            object.set("value", name_string(&name.0))?;
        }
        RData::PTR(name) => {
            object.set("value", name_string(&name.0))?;
        }
        RData::MX(mx) => {
            object.set("priority", mx.preference())?;
            object.set("exchange", name_string(mx.exchange()))?;
        }
        RData::TXT(txt) => {
            let entries = Array::new(ctx.clone())?;
            for (index, chunk) in txt.txt_data().iter().enumerate() {
                entries.set(index, String::from_utf8_lossy(chunk).into_owned())?;
            }
            object.set("entries", entries)?;
        }
        RData::SRV(srv) => {
            object.set("priority", srv.priority())?;
            object.set("weight", srv.weight())?;
            object.set("port", srv.port())?;
            object.set("name", name_string(srv.target()))?;
        }
        RData::CAA(caa) => {
            object.set("critical", if caa.issuer_critical() { 128 } else { 0 })?;
            let value = String::from_utf8_lossy(caa.raw_value()).into_owned();
            match caa.tag().as_str() {
                "issue" => object.set("issue", value)?,
                "issuewild" => object.set("issuewild", value)?,
                "iodef" => object.set("iodef", value)?,
                other => object.set("tag", other)?,
            }
        }
        RData::SOA(soa) => {
            object.set("nsname", name_string(soa.mname()))?;
            object.set("hostmaster", name_string(soa.rname()))?;
            object.set("serial", f64::from(soa.serial()))?;
            object.set("refresh", soa.refresh())?;
            object.set("retry", soa.retry())?;
            object.set("expire", soa.expire())?;
            object.set("minttl", f64::from(soa.minimum()))?;
        }
        RData::NAPTR(naptr) => {
            object.set("flags", String::from_utf8_lossy(naptr.flags()).into_owned())?;
            object.set(
                "service",
                String::from_utf8_lossy(naptr.services()).into_owned(),
            )?;
            object.set(
                "regexp",
                String::from_utf8_lossy(naptr.regexp()).into_owned(),
            )?;
            object.set("replacement", name_string(naptr.replacement()))?;
            object.set("order", naptr.order())?;
            object.set("preference", naptr.preference())?;
        }
        RData::TLSA(tlsa) => {
            object.set("certUsage", u8::from(tlsa.cert_usage()))?;
            object.set("selector", u8::from(tlsa.selector()))?;
            object.set("match", u8::from(tlsa.matching()))?;
            object.set(
                "data",
                ArrayBuffer::new(ctx.clone(), tlsa.cert_data().to_vec())?,
            )?;
        }
        _ => {}
    }
    Ok(object.into_value())
}

fn name_string(name: &Name) -> String {
    name.to_utf8().trim_end_matches('.').to_string()
}

fn canonical_text(name: &Name) -> String {
    name_string(name)
}

fn canonical_name(hostname: &str) -> std::result::Result<Name, DnsError> {
    let text = hostname.trim_end_matches('.');
    if text.is_empty() {
        return Err(DnsError::new(
            "EBADNAME",
            "DNS hostname must not be empty",
            "query",
        ));
    }
    let mut name = Name::from_utf8(format!("{text}.")).map_err(|error| {
        DnsError::new("EBADNAME", format!("invalid DNS name: {error}"), "query")
    })?;
    name.set_fqdn(true);
    Ok(name)
}

fn record_type_from_name(name: &str) -> Option<RecordType> {
    match name {
        "A" => Some(RecordType::A),
        "AAAA" => Some(RecordType::AAAA),
        "ANY" | "*" => Some(RecordType::ANY),
        "CAA" => Some(RecordType::CAA),
        "CNAME" => Some(RecordType::CNAME),
        "MX" => Some(RecordType::MX),
        "NAPTR" => Some(RecordType::NAPTR),
        "NS" => Some(RecordType::NS),
        "PTR" => Some(RecordType::PTR),
        "SOA" => Some(RecordType::SOA),
        "SRV" => Some(RecordType::SRV),
        "TLSA" => Some(RecordType::TLSA),
        "TXT" => Some(RecordType::TXT),
        _ => None,
    }
}

fn query_syscall(rtype: RecordType) -> &'static str {
    match rtype {
        RecordType::A => "queryA",
        RecordType::AAAA => "queryAaaa",
        RecordType::ANY => "queryAny",
        RecordType::CAA => "queryCaa",
        RecordType::CNAME => "queryCname",
        RecordType::MX => "queryMx",
        RecordType::NAPTR => "queryNaptr",
        RecordType::NS => "queryNs",
        RecordType::PTR => "queryPtr",
        RecordType::SOA => "querySoa",
        RecordType::SRV => "querySrv",
        RecordType::TLSA => "queryTlsa",
        RecordType::TXT => "queryTxt",
        _ => "query",
    }
}

fn parse_server(input: &str) -> std::result::Result<Server, DnsError> {
    if input.is_empty() {
        return Err(DnsError::new(
            "ERR_INVALID_IP_ADDRESS",
            "Invalid IP address: ",
            "setServers",
        ));
    }
    if let Ok(ip) = IpAddr::from_str(input) {
        return Ok(Server { ip, port: 53 });
    }
    if input.starts_with('[') {
        let end = input.find(']').ok_or_else(|| {
            DnsError::new(
                "ERR_INVALID_IP_ADDRESS",
                format!("Invalid IP address: {input}"),
                "setServers",
            )
        })?;
        let ip = IpAddr::from_str(&input[1..end]).map_err(|_| {
            DnsError::new(
                "ERR_INVALID_IP_ADDRESS",
                format!("Invalid IP address: {input}"),
                "setServers",
            )
        })?;
        let rest = &input[end + 1..];
        let port = if rest.is_empty() {
            53
        } else if let Some(port) = rest.strip_prefix(':') {
            parse_port(port, input)?
        } else {
            return Err(DnsError::new(
                "ERR_INVALID_IP_ADDRESS",
                format!("Invalid IP address: {input}"),
                "setServers",
            ));
        };
        return Ok(Server { ip, port });
    }
    if let Some((host, port)) = input.rsplit_once(':') {
        if let Ok(ip) = IpAddr::from_str(host) {
            return Ok(Server {
                ip,
                port: parse_port(port, input)?,
            });
        }
    }
    Err(DnsError::new(
        "ERR_INVALID_IP_ADDRESS",
        format!("Invalid IP address: {input}"),
        "setServers",
    ))
}

fn parse_port(text: &str, input: &str) -> std::result::Result<u16, DnsError> {
    match text.parse::<u32>() {
        Ok(0) => Ok(53),
        Ok(port) if port <= u16::MAX as u32 => Ok(port as u16),
        _ if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) => Err(DnsError::new(
            "ERR_SOCKET_BAD_PORT",
            format!("Port should be >= 0 and < 65536. Received {text}."),
            "setServers",
        )),
        _ => Err(DnsError::new(
            "ERR_INVALID_IP_ADDRESS",
            format!("Invalid IP address: {input}"),
            "setServers",
        )),
    }
}

fn validate_port(ctx: &Ctx<'_>, value: f64) -> Result<u16> {
    if value.is_finite() && value >= 0.0 && value <= u16::MAX as f64 && value.fract() == 0.0 {
        Ok(value as u16)
    } else {
        Err(throw_code(
            ctx,
            DnsError::new(
                "ERR_SOCKET_BAD_PORT",
                format!("Port should be >= 0 and < 65536. Received {value}."),
                "getnameinfo",
            ),
        ))
    }
}

fn io_error(
    error: io::Error,
    syscall: &'static str,
    server: Server,
    hostname: Option<String>,
) -> DnsError {
    let code = error_code(&error);
    #[cfg(windows)]
    let (message, errno) = (
        super::windows::errno::message(code).to_string(),
        Some(-super::windows::errno::number(code)),
    );
    #[cfg(not(windows))]
    let (message, errno) = (error.to_string(), error.raw_os_error());
    let mut output = DnsError::new(
        code,
        format!("{} {}: {}", syscall, server.socket_addr(), message),
        syscall,
    )
    .with_errno(errno);
    if let Some(hostname) = hostname {
        output = output.with_hostname(hostname);
    }
    output
}

fn error_code(error: &io::Error) -> &'static str {
    use io::ErrorKind::*;
    match error.kind() {
        ConnectionRefused => "ECONNREFUSED",
        ConnectionReset => "ECONNRESET",
        TimedOut => "ETIMEOUT",
        PermissionDenied => "EACCES",
        NetworkUnreachable => "ENETUNREACH",
        HostUnreachable => "EHOSTUNREACH",
        AddrNotAvailable => "EADDRNOTAVAIL",
        InvalidInput | InvalidData => "EINVAL",
        _ => "EIO",
    }
}

// ---------------------------------------------------------------------------
// System resolver configuration
// ---------------------------------------------------------------------------

#[cfg(not(windows))]
fn read_system_servers() -> Vec<Server> {
    let mut servers = Vec::new();
    #[cfg(unix)]
    if let Ok(text) = std::fs::read_to_string("/etc/resolv.conf") {
        for line in text.lines() {
            let line = line.split('#').next().unwrap_or("").trim();
            let mut fields = line.split_whitespace();
            if fields.next() != Some("nameserver") {
                continue;
            }
            let Some(value) = fields.next() else { continue };
            let value = value.split('%').next().unwrap_or(value);
            let Ok(ip) = IpAddr::from_str(value) else {
                continue;
            };
            if servers.iter().any(|server: &Server| server.ip == ip) {
                continue;
            }
            servers.push(Server { ip, port: 53 });
        }
    }
    servers
}
