use super::common::*;
use std::io::{Read, Write};
use std::net::{TcpListener, UdpSocket};
use std::path::Path;
use std::process::{Command, Output};
use std::thread;
use std::time::Duration;

fn run_with_env(entry: &Path, envs: &[(&str, String)]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nanojs"));
    command.arg(entry);
    for (key, value) in envs {
        command.env(key, value);
    }
    command.output().expect("run nanojs")
}

#[test]
fn resolver_cancellation_metadata() {
    let dir = TempDir::new("dns-cancel");
    let entry=dir.write("entry.mjs",r#"
import {Resolver} from 'node:dns/promises';import assert from 'node:assert/strict';
const resolver=new Resolver({timeout:-0,maxTimeout:50});resolver.setServers(['127.0.0.1']);
assert.throws(()=>resolver.resolve4('bad\0name'),{code:'ERR_INVALID_ARG_VALUE'});
const pending=resolver.reverse('127.0.0.1');
assert.throws(()=>resolver.setServers([]),{code:'ERR_DNS_SET_SERVERS_FAILED'});
resolver.cancel();await assert.rejects(pending,{code:'ECANCELLED',syscall:'getHostByAddr',hostname:'127.0.0.1'});
resolver.setServers([]);assert.deepEqual(resolver.getServers(),[]);
"#);
    let output = run_with_env(&entry, &[]);
    assert!(output.status.success(), "{}", stderr(&output));
}
#[test]
fn node_fixture_dns_local_udp_tcp() {
    let server = DnsFixtureServer::start();
    let blackhole = start_dns_blackhole();
    let dir = TempDir::new("node-dns");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-dns.mjs"));
    let output = run_with_env(
        &entry,
        &[
            ("NJS_DNS_PORT", server.port.to_string()),
            ("NJS_DNS_BLACKHOLE_PORT", blackhole.to_string()),
        ],
    );
    assert!(
        output.status.success(),
        "node-dns stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "dns-ok");
}

struct DnsFixtureServer {
    port: u16,
}

impl DnsFixtureServer {
    fn start() -> Self {
        let (udp, tcp) = bind_dns_sockets().expect("bind UDP and TCP DNS fixture");
        let port = udp.local_addr().expect("UDP address").port();
        thread::spawn(move || serve_dns_udp(udp));
        thread::spawn(move || serve_dns_tcp(tcp));
        Self { port }
    }
}

fn bind_dns_sockets() -> std::io::Result<(UdpSocket, TcpListener)> {
    // The ephemeral UDP allocator does not check TCP reservations. On
    // Windows a TCP-excluded port reports WSAEACCES, even on loopback.
    let mut remaining = 16;
    loop {
        let udp = UdpSocket::bind("127.0.0.1:0")?;
        match TcpListener::bind(udp.local_addr()?) {
            Ok(tcp) => return Ok((udp, tcp)),
            Err(error)
                if remaining > 0
                    && (error.kind() == std::io::ErrorKind::AddrInUse
                        || cfg!(windows) && error.raw_os_error() == Some(10013)) =>
            {
                remaining -= 1;
            }
            Err(error) => return Err(error),
        }
    }
}

fn start_dns_blackhole() -> u16 {
    let socket = UdpSocket::bind("127.0.0.1:0").expect("bind blackhole DNS fixture");
    let port = socket.local_addr().expect("blackhole address").port();
    thread::spawn(move || {
        let mut buffer = [0u8; 2048];
        loop {
            match socket.recv_from(&mut buffer) {
                Ok(_) => thread::sleep(Duration::from_secs(30)),
                Err(_) => break,
            }
        }
    });
    port
}

fn serve_dns_udp(socket: UdpSocket) {
    let mut buffer = [0u8; 2048];
    while let Ok((length, peer)) = socket.recv_from(&mut buffer) {
        if let Some(response) = build_dns_response(&buffer[..length], true) {
            let _ = socket.send_to(&response, peer);
        }
    }
}

fn serve_dns_tcp(listener: TcpListener) {
    for incoming in listener.incoming() {
        let Ok(mut stream) = incoming else { continue };
        thread::spawn(move || {
            let mut length = [0u8; 2];
            if stream.read_exact(&mut length).is_err() {
                return;
            }
            let mut query = vec![0u8; u16::from_be_bytes(length) as usize];
            if stream.read_exact(&mut query).is_err() {
                return;
            }
            if let Some(response) = build_dns_response(&query, false) {
                if response.len() <= u16::MAX as usize {
                    let _ = stream.write_all(&(response.len() as u16).to_be_bytes());
                    let _ = stream.write_all(&response);
                }
            }
        });
    }
}

fn build_dns_response(query: &[u8], udp: bool) -> Option<Vec<u8>> {
    if query.len() < 16 {
        return None;
    }
    let id = [query[0], query[1]];
    let mut offset = 12usize;
    let mut labels = Vec::new();
    loop {
        let length = *query.get(offset)? as usize;
        offset += 1;
        if length == 0 {
            break;
        }
        if length & 0xc0 != 0 || offset + length > query.len() {
            return None;
        }
        labels.push(String::from_utf8_lossy(&query[offset..offset + length]).to_ascii_lowercase());
        offset += length;
    }
    if offset + 4 > query.len() {
        return None;
    }
    let qtype = u16::from_be_bytes([query[offset], query[offset + 1]]);
    offset += 4;
    let question = &query[12..offset];
    let name = labels.join(".");

    if name == "missing.test" {
        return Some(dns_header(id, 0x8183, 1, 0, question));
    }
    if name == "truncated.test" && qtype == 1 && udp {
        return Some(dns_header(id, 0x8380, 1, 0, question));
    }

    let data = match (name.as_str(), qtype) {
        ("example.test", 1) => Some((1u16, vec![127, 0, 0, 2])),
        ("truncated.test", 1) => Some((1u16, vec![127, 0, 0, 3])),
        ("example.test", 28) => {
            let mut bytes = vec![0u8; 15];
            bytes.push(1);
            Some((28u16, bytes))
        }
        ("example.test", 16) => {
            let mut bytes = Vec::new();
            bytes.push(5);
            bytes.extend_from_slice(b"hello");
            bytes.push(5);
            bytes.extend_from_slice(b"world");
            Some((16u16, bytes))
        }
        ("example.test", 15) => {
            let mut bytes = 10u16.to_be_bytes().to_vec();
            bytes.extend_from_slice(&encode_dns_name("mail.example.test"));
            Some((15u16, bytes))
        }
        ("example.test", 6) => {
            let mut bytes = encode_dns_name("ns.example.test");
            bytes.extend_from_slice(&encode_dns_name("hostmaster.example.test"));
            bytes.extend_from_slice(&7u32.to_be_bytes());
            bytes.extend_from_slice(&1u32.to_be_bytes());
            bytes.extend_from_slice(&2u32.to_be_bytes());
            bytes.extend_from_slice(&3u32.to_be_bytes());
            bytes.extend_from_slice(&4u32.to_be_bytes());
            Some((6u16, bytes))
        }
        ("naptr.example.test", 35) => {
            let mut bytes = 100u16.to_be_bytes().to_vec();
            bytes.extend_from_slice(&10u16.to_be_bytes());
            for value in ["U", "E2U+sip", "!^.*$!sip:info@example.test!"] {
                bytes.push(value.len() as u8);
                bytes.extend_from_slice(value.as_bytes());
            }
            bytes.extend_from_slice(&encode_dns_name("replacement.example.test"));
            Some((35u16, bytes))
        }
        ("alias.example.test", 5) => Some((5u16, encode_dns_name("example.test"))),
        ("2.0.0.127.in-addr.arpa", 12) => Some((12u16, encode_dns_name("ptr.example.test"))),
        _ => None,
    };

    let mut response = Vec::new();
    response.extend_from_slice(&id);
    response.extend_from_slice(&0x8180u16.to_be_bytes());
    response.extend_from_slice(&1u16.to_be_bytes());
    response.extend_from_slice(&(if data.is_some() { 1u16 } else { 0u16 }).to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(question);
    if let Some((rtype, rdata)) = data {
        response.extend_from_slice(&[0xc0, 0x0c]);
        response.extend_from_slice(&rtype.to_be_bytes());
        response.extend_from_slice(&1u16.to_be_bytes());
        response.extend_from_slice(&60u32.to_be_bytes());
        response.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
        response.extend_from_slice(&rdata);
    }
    Some(response)
}

fn dns_header(id: [u8; 2], flags: u16, questions: u16, answers: u16, question: &[u8]) -> Vec<u8> {
    let mut response = Vec::new();
    response.extend_from_slice(&id);
    response.extend_from_slice(&flags.to_be_bytes());
    response.extend_from_slice(&questions.to_be_bytes());
    response.extend_from_slice(&answers.to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(question);
    response
}

fn encode_dns_name(name: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    for label in name.split('.') {
        if label.is_empty() {
            continue;
        }
        bytes.push(label.len() as u8);
        bytes.extend_from_slice(label.as_bytes());
    }
    bytes.push(0);
    bytes
}
