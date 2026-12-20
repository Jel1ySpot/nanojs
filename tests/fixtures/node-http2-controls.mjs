import { fileURLToPath } from 'node:url';
import { openSync, closeSync, fstatSync, writeFileSync, unlinkSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { setImmediate as immediate } from 'node:timers/promises';
import h from 'node:http2';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const settings = { enablePush: false, initialWindowSize: 123456, maxHeaderListSize: 1024 };
const packed = h.getPackedSettings(settings);
assert.equal(packed.toString('hex'), '00020000000000040001e240000600000400');
assert.deepEqual(h.getUnpackedSettings(packed), { ...settings, maxHeaderSize: 1024 });
assert.equal(h.getDefaultSettings().initialWindowSize, 65535);
assert.throws(() => h.getPackedSettings({ maxFrameSize: 1024 }), { code: 'ERR_HTTP2_INVALID_SETTING_VALUE' });
assert.throws(() => h.getUnpackedSettings(packed.subarray(1)), { code: 'ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH' });
const server = h.createServer({ settings: { maxConcurrentStreams: 17 } }, (req, res) => {
    assert(req instanceof h.Http2ServerRequest);
    assert(res instanceof h.Http2ServerResponse);
    assert.equal(req.url, '/test');
    req.resume();
    req.once('end', () => {
        assert.equal(req.trailers['x-request'], 'ok');
        res.writeEarlyHints({ link: '</test>; rel=preload' });
        res.writeHead(201, { 'x-first': 'yes' });
        res.addTrailers({ 'x-last': 'yes' });
        res.end('reply');
    });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const incoming = once(server, 'session');
const session = h.connect('http://127.0.0.1:' + server.address().port, { settings });
const [remote] = await once(session, 'remoteSettings');
assert.equal(remote.maxConcurrentStreams, 17);
const [peer] = await incoming;
const ping = once(peer, 'ping');
await new Promise((resolve, reject) => {
    session.ping(Buffer.from('abcdefgh'), (err, duration, buf) => {
        if (err) return reject(err);
        assert(duration >= 0);
        assert.equal(buf.toString(), 'abcdefgh');
        resolve();
    });
});
assert.equal((await ping)[0].toString(), 'abcdefgh');
assert.equal(peer.remoteSettings.initialWindowSize, 123456);
await new Promise((resolve, reject) => {
    session.settings({ maxConcurrentStreams: 23 }, (err, result) => {
        if (err) return reject(err);
        assert.equal(result.maxConcurrentStreams, 23);
        resolve();
    });
    assert(session.pendingSettingsAck);
});
assert.equal(session.pendingSettingsAck, false);
const stream = session.request({ ':method': 'POST', ':path': '/test' }, { waitForTrailers: true });
// A change submitted after the request headers went out applies to future streams.
stream.on('ready', () => session.settings({ maxHeaderListSize: 1 }));
stream.on('wantTrailers', () => stream.sendTrailers({ 'x-request': 'ok' }));
const events = [];
stream.on('headers', headers => events.push(headers[':status']));
stream.on('response', headers => events.push(headers[':status']));
stream.on('data', chunk => events.push(chunk.toString()));
stream.on('trailers', trailers => events.push(trailers['x-last']));
stream.end('body');
await once(stream, 'end');
assert.deepEqual(events, [103, 201, 'reply', 'yes']);
session.close();
server.close();
const path = fileURLToPath(import.meta.url);
const fd = openSync(path, 'r');
const files = h.createServer();
files.on('stream', stream => {
    assert.equal(typeof stream.state.state, 'number');
    assert.equal(stream.pushAllowed, true);
    stream.pushStream({ ':path': '/part' }, (err, pushed) => {
        assert.ifError(err);
        pushed.respondWithFD(fd, {}, { offset: 1, length: 5 });
    });
    stream.respondWithFile(path, {}, { length: 6 });
});
files.listen(0, '127.0.0.1');
await once(files, 'listening');
const client = h.connect('http://127.0.0.1:' + files.address().port);
async function read(stream) {
    let body = '';
    stream.on('data', chunk => body += chunk);
    await once(stream, 'end');
    return body;
}
const push = once(client, 'stream').then(([stream, headers]) => {
    assert.equal(headers[':path'], '/part');
    return read(stream);
});
const main = client.request();
main.end();
assert.deepEqual(await Promise.all([read(main), push]), ['import', 'mport']);
assert(fstatSync(fd).isFile());
closeSync(fd);
client.close();
files.close();
// Reset a file response while the transport still owns its write callback.
const source = path + '.bin';
writeFileSync(source, Buffer.alloc(256 * 1024), { flag: 'wx' });
for (const useFD of [false, true]) {
    const [a, b] = duplexPair();
    const original = b._write;
    let outstanding = 0;
    let release;
    let reset = false;
    b._write = function (chunk, enc, callback) {
        outstanding++;
        original.call(this, chunk, enc, async err => {
            outstanding--;
            await immediate();
            if (reset) release = callback;
            else callback(err);
        });
    };
    const descriptor = useFD ? openSync(source, 'r') : undefined;
    const local = h.createServer();
    const closed = new Promise((resolve, reject) => local.once('stream', stream => {
        stream.once('close', resolve);
        stream.once('error', reject);
        if (useFD) stream.respondWithFD(descriptor);
        else stream.respondWithFile(source);
    }));
    local.emit('connection', b);
    const conn = h.connect('http://localhost', {
        createConnection: () => a,
        settings: { initialWindowSize: 256 * 1024 }
    });
    conn.on('connect', () => conn.setLocalWindowSize(256 * 1024));
    const req = conn.request();
    req.once('data', () => {
        reset = true;
        req.close(h.constants.NGHTTP2_CANCEL);
    });
    req.resume();
    await closed;
    await immediate();
    assert.equal(typeof release, 'function');
    reset = false;
    release();
    await immediate();
    conn.destroy();
    local.close();
    await immediate();
    assert.equal(outstanding, 0);
    if (useFD) closeSync(descriptor);
}
unlinkSync(source);
const limited = h.createServer({ maxHeaderListPairs: 4 });
limited.on('stream', () => assert.fail('oversized header list was accepted'));
limited.listen(0, '127.0.0.1');
await once(limited, 'listening');
const limitedClient = h.connect('http://127.0.0.1:' + limited.address().port);
const rejected = limitedClient.request({ 'x-extra': 'one' });
const [error] = await once(rejected, 'error');
assert.equal(error.code, 'ERR_HTTP2_STREAM_ERROR');
assert.equal(rejected.rstCode, h.constants.NGHTTP2_ENHANCE_YOUR_CALM);
limitedClient.close();
limited.close();
{
    const local = h.createServer();
    let detached = false;
    local.once('stream', stream => {
        const session = stream.session;
        session.settings(undefined, () => assert.fail('unacknowledged settings'));
        session.destroy();
        assert.equal(stream.session, undefined);
        assert.deepEqual(stream.state, {});
        assert.throws(() => stream.respond(), { code: 'ERR_HTTP2_INVALID_STREAM' });
        detached = true;
    });
    const [a, b] = duplexPair();
    local.emit('connection', b);
    const conn = h.connect('http://localhost', { createConnection: () => a });
    const request = conn.request();
    request.resume();
    await once(request, 'close');
    assert(detached);
    conn.destroy();
    local.close();
}
process.stdout.write('node-http2-controls-ok\n');
