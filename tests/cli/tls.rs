use super::common::*;
use std::process::Command;

#[test]
fn certificate_subject_policy() {
    let dir = TempDir::new("x509-policy");
    let entry = dir.write(
        "entry.cjs",
        r#"
const {X509Certificate}=require('node:crypto');
const assert=require('node:assert/strict');
const cert=new X509Certificate(require('fs').readFileSync(process.argv[2]));
assert.equal(cert.checkHost('nanojs Test CA'),'nanojs Test CA');
assert.equal(cert.checkHost('nanojs Test CA',{subject:'never'}),undefined);
assert.throws(()=>cert.checkHost('a',{subject:'unknown'}),{code:'ERR_INVALID_ARG_VALUE'});
assert.throws(()=>cert.checkHost('a',{wildcards:1}),{code:'ERR_INVALID_ARG_TYPE'});
assert.throws(()=>cert.checkIP('127.0.0.1\0.example'),{code:'ERR_INVALID_ARG_VALUE'});
"#,
    );
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let out = run_with(&entry, &[ca.to_str().unwrap()]);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn node_fixture_https() {
    let dir = TempDir::new("node-https");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-https.mjs"));
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
    let ca_arg = ca.to_string_lossy().into_owned();
    let cert_arg = cert.to_string_lossy().into_owned();
    let key_arg = key.to_string_lossy().into_owned();
    let output = run_with(&entry, &[&ca_arg, &cert_arg, &key_arg]);
    assert!(
        output.status.success(),
        "node-https stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-https ok");
}

#[test]
fn node_fixture_tls() {
    let dir = TempDir::new("node-tls");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-tls.mjs"));
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
    let output = run_with(
        &entry,
        &[
            &ca.to_string_lossy(),
            &cert.to_string_lossy(),
            &key.to_string_lossy(),
        ],
    );
    assert!(
        output.status.success(),
        "node-tls stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-tls ok");
}

#[test]
fn node_tls_node_interop() {
    let node_available = Command::new("node")
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    if !node_available {
        return;
    }
    let dir = TempDir::new("node-tls-interop");
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/node-tls-interop.mjs"),
    );
    let _server = dir.write(
        "node-tls-interop-server.mjs",
        include_str!("../fixtures/node-tls-interop-server.mjs"),
    );
    let _client = dir.write(
        "node-tls-interop-client.mjs",
        include_str!("../fixtures/node-tls-interop-client.mjs"),
    );
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
    let output = Command::new("node")
        .arg(entry)
        .arg(env!("CARGO_BIN_EXE_nanojs"))
        .arg(ca)
        .arg(cert)
        .arg(key)
        .output()
        .expect("run node TLS interop");
    assert!(
        output.status.success(),
        "node-tls interop stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-tls-interop ok");
}

#[test]
fn node_fixture_http2_tls() {
    let dir = TempDir::new("node-http2-tls");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-http2-tls.mjs"));
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
    let output = run_with(
        &entry,
        &[
            &ca.to_string_lossy(),
            &cert.to_string_lossy(),
            &key.to_string_lossy(),
        ],
    );
    assert!(
        output.status.success(),
        "node-http2-tls stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-http2-tls-ok");
}

#[test]
fn tls_wraps_existing_transport_and_selects_sni() {
    let dir = TempDir::new("tls-wrapped");
    let entry=dir.write("entry.mjs",r#"
import tls from 'node:tls';import net from 'node:net';import {readFileSync} from 'node:fs';import {once} from 'node:events';import assert from 'node:assert/strict';
const read=name=>readFileSync(process.argv[2]+'/'+name);
const options={cert:read('localhost.pem'),key:read('localhost.key')};
const server=tls.createServer({ALPNProtocols:['http/1.1']},s=>{assert.equal(s.servername,'localhost');assert.equal(s.alpnProtocol,'http/1.1');assert.equal(s.getCertificate().subject.CN,'localhost');s.end('wrapped');});
server.addContext('LOCALHOST',options);
server.listen(0,'127.0.0.1');await once(server,'listening');const raw=net.connect(server.address().port,'127.0.0.1');
const client=tls.connect({socket:raw,servername:'localhost',ca:read('ca.pem'),ALPNProtocols:['http/1.1']});
let body='';client.on('data',chunk=>body+=chunk);await once(client,'close');assert.equal(body,'wrapped');assert(client.authorized);await new Promise(r=>server.close(r));
"#);
    let out = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(out.status.success(), "{}", stderr(&out));
}
#[test]
fn nested_tls_routes_ciphertext_to_the_inner_socket() {
    let dir = TempDir::new("tls-nested");
    let entry=dir.write("nested.mjs",r#"
import tls from 'node:tls';import {once} from 'node:events';import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';
const read=name=>readFileSync(process.argv[2]+'/'+name);
const options={cert:read('localhost.pem'),key:read('localhost.key')};
const nested=tls.createServer(options,s=>s.end('inside'));
const server=tls.createServer(options,s=>s.on('data',chunk=>{assert.equal(String(chunk),'start');nested.emit('connection',s);}));
server.listen(0,'127.0.0.1');await once(server,'listening');
const config={ca:read('ca.pem'),servername:'localhost'};
const transport=tls.connect({...config,host:'127.0.0.1',port:server.address().port});await once(transport,'secureConnect');transport.write('start');
const inner=tls.connect({...config,socket:transport});const [data]=await once(inner,'data');assert.equal(String(data),'inside');inner.destroy();transport.destroy();server.close();
"#);
    let out = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(out.status.success(), "{}", stderr(&out));
}
#[test]
fn tls_client_certificate_policy() {
    let dir = TempDir::new("tls-client-auth");
    let entry=dir.write("entry.mjs",r#"
import tls from 'node:tls';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(process.argv[2]+'/'+name);
const cert=read('localhost.pem'),key=read('localhost.key'),ca=read('ca.pem');
const ctx=tls.createSecureContext({ca,cert,key});
assert.throws(()=>ctx.context.setOptions.call({},0),/Illegal invocation/);
assert.throws(()=>tls.createSecureContext({crl:'invalid'}),/Failed to parse CRL/);
for(const rejectUnauthorized of [false,true]){
 const server=tls.Server({cert,key,ca,requestCert:true,rejectUnauthorized});
 server.listen(0,'127.0.0.1');server.unref();await once(server,'listening');
 for(const send of [false,true]){
 const accepted=once(server,rejectUnauthorized?'tlsClientError':'secureConnection');
 const client=tls.connect({host:'127.0.0.1',servername:'localhost',port:server.address().port,ca,secureContext:send?ctx:undefined});
 const closed=new Promise(resolve=>client.once('close',resolve));if(rejectUnauthorized)client.on('error',e=>assert(e.code));else client.once('secureConnect',()=>client.end());
 const [peer]=await accepted;
 if(rejectUnauthorized)assert(peer instanceof Error);
 else{assert.equal(peer.authorized,false);assert(peer.authorizationError);assert.equal(!!peer.getPeerX509Certificate(),send);if(send)assert.deepEqual(peer.getPeerCertificate().raw,peer.getPeerX509Certificate().raw);peer.end();}
 await closed;
 }
 await new Promise(r=>server.close(r));
}
"#);
    let output = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(output.status.success(), "{}", stderr(&output));
}
#[test]
fn tls_sessions_respect_authentication_and_server_identity() {
    let dir = TempDir::new("tls-session");
    let entry = dir.write("entry.mjs",r#"
import {readFileSync} from 'node:fs';
import tls from 'node:tls';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const read = name => readFileSync(process.argv[2] + '/' + name);
const server = tls.createServer({cert:read('localhost.pem'),key:read('localhost.key')},s=>s.resume());
server.listen(0,'127.0.0.1');
await once(server,'listening');
const options={host:'127.0.0.1',port:server.address().port,servername:'wrong.example',ca:read('ca.pem')};
const first=tls.connect({...options,rejectUnauthorized:false});
first.resume();
const [session]=await once(first,'session');
assert.equal(first.authorized,false);
first.end();
const strict=tls.connect({...options,session});
assert.equal((await once(strict,'error'))[0].code, 'ERR_TLS_CERT_ALTNAME_INVALID');
const trusted=tls.connect({...options,servername:'localhost',session});
trusted.resume();
await once(trusted,'secureConnect');
assert.equal(trusted.isSessionReused(),false);
assert.equal(trusted.authorized,true);
trusted.end();
server.close();
"#);
    let output = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn tls_options_psk_and_certificate_metadata() {
    let dir = TempDir::new("tls-psk");
    let entry = dir.write(
        "entry.mjs",
        r#"
import tls from 'node:tls';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { translatePeerCertificate } from 'node:_tls_common';
assert.throws(() => tls.createSecureContext({ciphers: ':'}), {code: 'ERR_INVALID_ARG_VALUE'});
const cert = translatePeerCertificate({infoAccess:'__proto__:one\n__proto__:two\n'});
assert.equal(Object.getPrototypeOf(cert.infoAccess), null);
assert.deepEqual(cert.infoAccess.__proto__, ['one','two']);
const ciphers = 'PSK+HIGH:TLS_AES_128_GCM_SHA256';
const psk = Buffer.alloc(32, 5);
const server = tls.createServer({ciphers,pskCallback(socket,id) {
    assert(socket instanceof tls.TLSSocket);
    return id === 'user' ? psk : null;
}}, socket => socket.end('accepted'));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
for (const maxVersion of ['TLSv1.2','TLSv1.3']) {
    const client = tls.connect({host:'127.0.0.1',port:server.address().port,ciphers,maxVersion,
        checkServerIdentity() {},pskCallback: () => ({identity:'user',psk})});
    const closed = once(client,'close');
    const [chunk] = await once(client,'data');
    assert.equal(chunk.toString(), 'accepted');
    assert.equal(client.authorized,true);
    await closed;
}
server.close();
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn https_connection_close_flushes_both_tls_writers() {
    let dir = TempDir::new("https-close");
    let entry = dir.write(
        "close.mjs",
        r#"
import https from 'node:https';
import net from 'node:net';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const read=name=>readFileSync(process.argv[2]+'/'+name);
const server=https.createServer({key:read('localhost.key'),cert:read('localhost.pem')},(req,res)=>{
    req.socket.once('finish',()=>process.stdout.write('server\n'));
    res.end('complete');
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const socket=net.connect(server.address().port,'127.0.0.1');
const req=https.get({socket,agent:false,servername:'localhost',ca:read('ca.pem')});
req.on('socket',client=>client.once('finish',()=>process.stdout.write('client\n')));
const [response]=await once(req,'response');
let body='';
response.on('data',chunk=>body+=chunk);
await once(response,'end');
assert.equal(body,'complete');
await new Promise(resolve=>server.close(resolve));
"#,
    );
    let out = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(out.status.success(), "{}", stderr(&out));
    let output = stdout(&out);
    let mut events = output.lines().collect::<Vec<_>>();
    events.sort_unstable();
    assert_eq!(events, ["client", "server"]);
}

#[test]
fn tls_server_write_only_connection_observes_peer_close() {
    let dir = TempDir::new("tls-write-only");
    let entry = dir.write("entry.mjs", r#"
import tls from 'node:tls';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
const read = file => readFileSync(process.argv[2] + '/' + file, 'utf8');
const server = tls.createServer({cert: read('localhost.pem'), key: read('localhost.key')}, s => s.end('ready'));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const socket = tls.connect({host: '127.0.0.1', port: server.address().port, servername: 'localhost', ca: read('ca.pem')});
socket.on('data', chunk => process.stdout.write(chunk));
await once(socket, 'end');
await new Promise(resolve => server.close(resolve));
"#);
    let output = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "ready");
}

#[test]
fn tls_rejected_identity_preserves_final_write_order() {
    let dir = TempDir::new("tls-final-write");
    let entry = dir.write("entry.mjs", r#"
import tls from 'node:tls';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const read = file => readFileSync(process.argv[2] + '/' + file);
for (const version of ['TLSv1.2','TLSv1.3']) {
    const server = tls.createServer({cert:read('localhost.pem'),key:read('localhost.key'),minVersion:version,maxVersion:version}, socket => socket.end('ready'));
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const opts = {host:'127.0.0.1', port:server.address().port, ca:read('ca.pem')};
    const failed = tls.connect({...opts,servername:'wrong.example'});
    assert.equal((await once(failed,'error'))[0].code,'ERR_TLS_CERT_ALTNAME_INVALID');
    const trusted = tls.connect({...opts,servername:'localhost'});
    let data = '';
    trusted.on('data', chunk => data += chunk);
    await once(trusted,'end');
    assert.equal(data,'ready');
    await new Promise(resolve => server.close(resolve));
}
"#);
    let out = run_with(
        &entry,
        &[concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tls")],
    );
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn tls_certificate_compression_on_wire() {
    let dir = TempDir::new("tls-compressed");
    dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
    dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let entry=dir.write("compression.mjs",r#"
import tls from 'node:tls';
import net from 'node:net';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const key=readFileSync('./localhost.key');
const leaf=readFileSync('./localhost.pem');
const cert=Buffer.concat(Array(20).fill(leaf));
async function measure(algorithm,sni=false) {
    const options={key,cert,certificateCompression:algorithm?[algorithm]:[]};
    const server=tls.createServer(sni?{key,cert:leaf,SNICallback(_,cb){cb(null,tls.createSecureContext(options))}}:options);
    server.listen(0,'127.0.0.1');await once(server,'listening');
    let bytes=0;
    const proxy=net.createServer(socket=>{
        const upstream=net.connect(server.address().port,'127.0.0.1');
        upstream.on('data',chunk=>bytes+=chunk.length);
        socket.pipe(upstream).pipe(socket);
    });
    proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
    const client=tls.connect({host:'127.0.0.1',port:proxy.address().port,servername:'localhost',minVersion:'TLSv1.3',rejectUnauthorized:false,certificateCompression:options.certificateCompression});
    await once(client,'secureConnect');
    client.end();
    await once(client,'close');
    proxy.close();server.close();
    return bytes;
}
const algorithms=tls.getCertificateCompressionAlgorithms();
if (algorithms.length) {
    const baseline=await measure();
    for (const alg of algorithms) {
        assert(await measure(alg) < baseline / 2);
        assert(await measure(alg,true) < baseline / 2);
    }
}
"#);
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn tls_certificate_compression_discovery() {
    run_node_fixture(
        "certificate compression",
        r#"
import tls from 'node:tls';
import assert from 'node:assert/strict';
const algorithms=tls.getCertificateCompressionAlgorithms();
assert.equal(new Set(algorithms).size,algorithms.length);
tls.createSecureContext({certificateCompression:[]});
assert.throws(()=>tls.createSecureContext({certificateCompression:true}),{code:'ERR_INVALID_ARG_TYPE'});
assert.throws(()=>tls.createSecureContext({certificateCompression:['bad']}),{code:'ERR_INVALID_ARG_VALUE'});
for(const name of ['zlib','brotli','zstd']){
 const configure=()=>tls.createSecureContext({certificateCompression:[name]});
 if(algorithms.includes(name))configure();
 else assert.throws(configure,{code:'ERR_NANOJS_UNSUPPORTED'});
}
"#,
    );
}

#[test]
fn https_proxy_uses_the_proxy_name_for_connect() {
    let dir = TempDir::new("proxy-name");
    let entry = dir.write(
        "proxy.mjs",
        r#"
import https from 'node:https';
import tls from 'node:tls';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
const [ca,cert,key]=process.argv.slice(2).map(file=>fs.readFileSync(file,'utf8'));
tls.setDefaultCACertificates([ca]);
const proxy=https.createServer({cert,key});
let received;
proxy.on('connect',(req,socket)=>{
 received=[req.headers.host,socket.servername];
 socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
});
proxy.listen(0,'localhost');await once(proxy,'listening');
const agent=new https.Agent({proxyEnv:{HTTPS_PROXY:'https://localhost:'+proxy.address().port}});
const request=https.get('https://target.invalid/',{agent});
const [error]=await once(request,'error');
assert.deepEqual(received,['target.invalid:443','localhost']);
assert.equal(error.code,'ECONNRESET');
proxy.close();agent.destroy();
"#,
    );
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write("cert.pem", include_str!("../fixtures/tls/localhost.pem"));
    let key = dir.write("key.pem", include_str!("../fixtures/tls/localhost.key"));
    let out = run_with(
        &entry,
        &[
            ca.to_str().unwrap(),
            cert.to_str().unwrap(),
            key.to_str().unwrap(),
        ],
    );
    assert!(out.status.success(), "{}", stderr(&out));
}
