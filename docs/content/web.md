# Web APIs

Enable `winter-tc` to install the Web platform subset, including fetch and timers. These APIs are global.

## Fetch

```js
const response = await fetch("http://127.0.0.1:8080/");
if (!response.ok) throw new Error(String(response.status));
console.log(await response.text());
```

Start the [status panel](../../examples/#status-panel) before running this example.

## Scheduling

Use `setTimeout(fn, ms)` for one callback or `setInterval(fn, ms)` for repeated work. Cancel with `clearTimeout` or `clearInterval`. For asynchronous checks, schedule the next timeout after the previous request completes to avoid overlap.

## Data and URLs

- `TextEncoder` and `TextDecoder` support UTF-8. The decoder can retain partial sequences between chunks.
- `URL` keeps its query string synchronized with `URLSearchParams`.
- `Blob` and `File` expose byte-backed data. There is no DOM file picker.

See [platform coverage](#platform-coverage) for streams, crypto and fetch limitations.

## Platform coverage

- `console` (`log`, `info`, `debug`, `error`, `warn`, `dir`, `assert`,
  `time`, `timeLog`, `timeEnd`).
- `queueMicrotask`, `setTimeout`, `clearTimeout`, `setInterval`,
  `clearInterval`.
- `TextEncoder`, `TextDecoder` (UTF-8 labels only; fatal and BOM options;
  streaming decode retains partial UTF-8 sequences).
- `atob`, `btoa` (Latin-1 binary-string semantics).
- `URL`, `URLSearchParams` including bidirectional `url.searchParams`
  synchronization, setters, `parse`, `canParse`, and process-local Blob object
  URLs through `createObjectURL`/`revokeObjectURL`.
- `Blob`, `File`, and the byte-backed subset of their Web API:
  `size`, `type`, `slice`, `arrayBuffer`, `bytes`, `text`, and stream access
  through the Web Streams bootstrap, plus `File.name`/`lastModified`. There is
  no DOM file picker or filesystem-backed `File` source.
- `FormData` with ordered duplicate fields, Web `USVString` conversion, and
  `append`, `set`, `delete`, `get`, `getAll`, `has`, `entries`, `keys`,
  `values`, `forEach`, and the default iterator. Appending a `Blob` wraps it in
  a `File` entry; appending a `File` preserves that File unless a filename
  override is given. `new FormData(HTMLFormElement)` is not supported because
  nanojs has no DOM.
- `Event`, `EventTarget` with once listeners, `signal` cancellation, passive
  listeners, and flat dispatch (no document tree/bubbling).
- `AbortController`, `AbortSignal`, `AbortSignal.abort/timeout/any`.
- `performance.now()` and `performance.timeOrigin`.
- `fetch`, `Headers`, `Request`, `Response`.
  - HTTP/1.0 and HTTP/1.1 over HTTP or HTTPS, including content-length,
    chunked, and close-delimited response bodies. `gzip`, `deflate`, `br`, and
    `zstd` content encodings are decoded with a 64 MiB decompressed limit.
    Certificate verification uses rustls with the Mozilla root store from
    `webpki-roots`, plus `NODE_EXTRA_CA_CERTS`.
  - Streaming response bodies with a 64 MiB incremental limit. The response
    resolves as soon as the headers arrive; body chunks are pulled on demand.
    Response bodies are byte streams and support default and BYOB readers.
  - Request and response bodies support string, `URLSearchParams`,
    `ArrayBuffer`, views, `Blob`/`File`, `FormData`, and `ReadableStream`
    inputs. `Request.body`, `bodyUsed`, and one-shot consumption match Node,
    and 204/205/304 constructors reject a non-null body.
  - `FormData` bodies use a fresh random `multipart/form-data` boundary for
    every body. Field names and filenames escape CR, LF, and `"` as
    `%0D`/`%0A`/`%22`, string line breaks normalize to CRLF, and file bytes
    are preserved. `Request` and `Response` infer `multipart/form-data` for
    `FormData` bodies and the `Blob`/`File` type only when the caller did not
    supply a `Content-Type`.
  - Response body: a Web `ReadableStream` with `getReader`, async iteration,
    `tee`, and `bodyUsed` disturbance tracking, plus one-shot `text()`,
    `json()`, `arrayBuffer()`, `bytes()`, `blob()`, and `formData()`. `clone()`
    tees an unconsumed streaming body and rejects a locked or disturbed one.
    HEAD and 204/205/304 responses expose a null body.
  - Redirect modes `follow`, `manual`, and `error`; at most 10 redirects;
    method/body rewriting for 303 and POST 301/302; credential headers removed
    on cross-origin redirects.
  - Constructing a `Request` from another request applies method overrides
    and transfers the inherited body. Use `clone()` to keep both bodies readable.
    Invalid fetch inputs reject the returned Promise.
  - Upload streams are buffered before dispatch. Aborting during upload
    cancels the reader and prevents dispatch. `AbortSignal` cancellation
    rejects the request or the pending body read with the signal's reason.
    An abort without an explicit reason uses a `DOMException` named `AbortError`.
  - TLS trust can be replaced with `ca`, and client certificates are accepted
    through `cert`/`key`; the same fields are read from an Agent-like
    `dispatcher.options` or `dispatcher.connect`. Arbitrary Dispatcher
    `dispatch()` implementations are not executed.
  - `TextDecoder.decode(..., { stream: true })` keeps split UTF-8 sequences
    across calls.

Not implemented / explicit boundaries:

- Progressive request-body upload; stream bodies are buffered before send.
- DOM `FormData` construction from an `HTMLFormElement`.
- WebCrypto, WebAssembly, WebSocket, WebRTC.
- `performance.mark/measure`.
- Fetch options outside method, headers, body, redirect, signal, TLS
  (`ca`/`cert`/`key`), and dispatcher TLS probing (`mode`, `credentials`,
  `cache`, `keepalive`, integrity and referrer options are ignored because
  nanojs has no browsing context).
- Cookies, proxies, HTTP/2, automatic compression decoding outside fetch,
  and connection reuse across fetches.
- Non-UTF-8 `TextEncoder`/`TextDecoder` encodings.
- Relative fetch URLs (construct an absolute URL or resolve against a base
  with `new URL`).
- HTTPS is implemented for fetch, `node:https`, and `node:tls`; the loopback
  `node:https`/`node:tls` tests use a checked-in long-lived test CA and still
  reject that CA unless it is supplied explicitly through `ca` or
  `NODE_EXTRA_CA_CERTS`. Self-signed certificates are rejected by default.

The `winter-tc` feature identifies this implemented subset; it is not a claim
of full ECMA-262 or full WinterTC compliance.
