import http from 'node:http';
import { transferableAbortController } from 'node:util';
import { once, listenerCount } from 'node:events';
import assert from 'node:assert/strict';

import { duplexPair } from 'node:stream';
import { _checkInvalidHeaderChar } from 'node:_http_common';

assert.throws(() => http.setMaxIdleHTTPParsers(Symbol()), { code: 'ERR_INVALID_ARG_TYPE' });
assert.equal(_checkInvalidHeaderChar('\x01', true), false);
assert.equal(_checkInvalidHeaderChar('\x00', true), true);
assert.equal(_checkInvalidHeaderChar('\x01'), true);
{
    const [client, peer] = duplexPair();
    let releases = 0;
    const local = http.createServer({ httpValidation: 'relaxed' }, (req, res) => {
        assert.equal(req.headers.test, 'a\x01b');
        req.socket.parser.free = () => releases++;
        assert.throws(() => res.setHeader('bad', '\r\n'), { code: 'ERR_INVALID_CHAR' });
        res.end('ok');
    });
    local.emit('connection', peer);
    const closed = once(peer, 'close');
    const request = http.get({
        createConnection: () => client, insecureHTTPParser: true,
        headers: { Test: 'a\x01b', Connection: 'close' }
    }, res => res.resume());
    await Promise.all([closed, once(request, 'close')]);
    assert.equal(releases, 1);
}
{
    const [client, peer] = duplexPair();
    const seen = [];
    const local = http.createServer((req, res) => {
        seen.push(req.method);
        req.on('data', () => assert.fail('invalid transfer delivered a body'));
        req.on('end', () => assert.fail('invalid transfer ended normally'));
    });
    local.emit('connection', peer);
    let response = '';
    client.on('data', chunk => response += chunk);
    client.write('POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunkedchunked\r\n\r\n1\r\nA\r\n0\r\n\r\n');
    await once(client, 'end');
    assert.deepEqual(seen, ['POST']);
    assert.match(response, /^HTTP\/1\.1 400 /);
}
{
    const [client, peer] = duplexPair();
    const waiting = [];
    const local = http.createServer((req, res) => {
        waiting.push(res);
        if (waiting.length === 2) res.write('second');
    });
    local.on('upgrade', (req, socket, head) => {
        assert.equal(head.toString(), 'head');
        waiting[1].end(() => socket.end());
        waiting[0].end('first');
    });
    local.emit('connection', peer);
    const get = 'GET / HTTP/1.1\r\nHost: x\r\n';
    client.write(get + '\r\n' + get + '\r\n' + get + 'Connection: upgrade\r\nUpgrade: demo\r\n\r\nhead');
    let text = '';
    client.on('data', data => text += data);
    await once(client, 'end');
    assert.match(text, /first[\s\S]*second/);
    client.destroy();
}
const interrupted = new http.IncomingMessage(null);
interrupted.destroy();
assert.equal(interrupted.signal.aborted, true);

const server = http.createServer((req, res) => {
    assert(res instanceof http.OutgoingMessage);
    assert.deepEqual(req.headersDistinct['x-many'], ['one', 'two']);
    req.resume();
    req.on('end', () => {
        assert.equal(req.trailers['x-end'], 'sent');
        res.writeEarlyHints({ link: '</style.css>; rel=preload' });
        res.setHeaders(new Map([['X-Number', 3], ['Trailer', 'X-Last']]));
        assert.equal(res.getHeader('x-number'), 3);
        res.cork();
        assert.equal(res.writableCorked, 1);
        res.flushHeaders();
        assert(res.headersSent);
        assert.throws(() => res.appendHeader('X-Foo', 'bad'), { code: 'ERR_HTTP_HEADERS_SENT' });
        res.write('answer');
        res.uncork();
        res.addTrailers({ 'X-Last': 'ok' });
        res.end();
        assert(res.writableEnded);
    });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const req = new http.ClientRequest({ host: '127.0.0.1', port: server.address().port, method: 'POST' });
assert(req instanceof http.OutgoingMessage);
assert.throws(() => req.setHeaders({}), { code: 'ERR_INVALID_ARG_TYPE' });
req.setHeaders(new Map([['X-Many', ['one', 'two']], ['Trailer', 'X-End']]));
assert(req.getRawHeaderNames().includes('X-Many'));
const info = [];
req.on('information', h => info.push(h.statusCode));
const response = once(req, 'response');
req.flushHeaders();
req.write('body');
req.addTrailers({ 'X-End': 'sent' });
req.end();
const [res] = await response;
assert.deepEqual(info, [103]);
assert.equal(res.headers['x-number'], '3');
res.resume();
await once(res, 'end');
assert.equal(res.trailers['x-last'], 'ok');
assert.deepEqual(res.trailersDistinct['x-last'], ['ok']);
server.close();
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const sockets = [];
const pool = http.createServer((request, response) => {
    sockets.push(request.socket);
    assert.equal(request.client, request.socket);
    response.end('done');
});
pool.listen(0, '127.0.0.1');
await once(pool, 'listening');
const options = { host: '127.0.0.1', port: pool.address().port, agent };
let firstSocket;
for (let i = 0; i < 3; i++) {
    const controller = transferableAbortController();
    const free = once(agent, 'free');
    const request = http.get({ ...options, signal: controller.signal });
    assert.equal(listenerCount(controller.signal, 'abort'), 1);
    const [response] = await once(request, 'response');
    assert.equal(request.reusedSocket, i === 1);
    response.resume();
    const [socket] = await free;
    assert.equal(agent.freeSockets[agent.getName(options)][0], socket);
    if (i === 0) firstSocket = socket;
    if (i === 1) {
        assert.equal(firstSocket, socket);
        const closed = once(socket, 'close');
        socket.destroy();
        await closed;
    }
    assert.equal(listenerCount(controller.signal, 'abort'), 0);
}
assert.equal(sockets[0], sockets[1]);
assert.notEqual(sockets[0], sockets[2]);
agent.destroy();
pool.close();
const proxy = http.createServer();
proxy.on('connect', (request, socket) => {
    assert.equal(request.url, 'example.org:443');
    socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const tunnel = http.request({
    host: '127.0.0.1', port: proxy.address().port, method: 'CONNECT', path: 'example.org:443'
});
const established = once(tunnel, 'connect');
tunnel.end();
const [connected, socket] = await established;
assert.equal(connected.statusCode, 200);
assert.equal(connected.socket, socket);
socket.destroy();
proxy.close();
process.stdout.write('node-http-messages-ok\n');
