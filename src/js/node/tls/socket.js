import native from "njs:native/tls";
import runtime from "njs:native/runtime";
import { pskHandler } from "./psk.js";
import { Socket } from "../net/socket.js";
import { getBuiltin } from "../../registry.js";
import { Buffer } from "../buffer.js";
import { callableConstructor } from "../compat_helpers.js";
import { codedError, invalidArgType } from "../errors.js";
import {
    validateFunction,
    validateInteger,
    validateString,
    validateInt32,
    validateObject,
} from "../validators.js";
import { subscribed } from "../diagnostics.js";
import { rejectUnauthorized } from "../tls_policy.js";
import { checkServerIdentity } from "../tls_helpers.js";
import { getContext, alpn, SecureContext, selectContext, hasCredentials } from "./context.js";

import { encodeSession, decodeSession } from "./session.js";
function asBuffer(value) {
    return value == null
        ? undefined
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
function resetError(options) {
    if (options.isServer) return codedError("ECONNRESET", "socket hang up");
    const e = codedError(
        "ECONNRESET",
        "Client network socket disconnected before secure TLS connection was established"
    );
    for (const k of ["host", "path", "port", "localAddress"])
        if (options[k] !== undefined) e[k] = options[k];
    return e;
}
function chain(info, legacy, detailed) {
    const { X509Certificate } = getBuiltin("crypto");
    let issuer;
    const raw = legacy && detailed ? (info?.verified ?? info?.chain) : info?.chain;
    if (!raw?.length) return legacy ? {} : undefined;
    for (let i = (detailed ? raw.length : 1) - 1; i >= 0; i--) {
        const x = new X509Certificate(raw[i]);
        const current = legacy ? x.toLegacyObject() : x;
        if (issuer)
            Object.defineProperty(current, "issuerCertificate", {
                value: issuer,
                enumerable: legacy,
                configurable: true,
            });
        else if (legacy && detailed && x.issuer === x.subject) current.issuerCertificate = current;
        issuer = current;
    }
    return issuer;
}
class TLSSocket extends Socket {
    constructor(socket, options = {}) {
        options ??= {};
        const protocols = alpn(options);
        const server = !!options.isServer;
        super({
            allowHalfOpen: socket ? socket.allowHalfOpen : options.allowHalfOpen,
            highWaterMark: options.highWaterMark,
            signal: options.signal,
        });
        this.encrypted = true;
        this.secureConnecting = true;
        this.authorized = false;
        this.authorizationError = null;
        this.alpnProtocol = false;
        this.servername = null;
        this._tlsOptions = options;
        this._psk = pskHandler(this, options);
        this._serverSide = server;
        this.server = options.server ?? null;
        this._parent = socket ?? null;
        this._secureEstablished = false;
        this._connectingTLS = true;
        this._context = getContext(options);
        this._protocols = protocols;
        this._tlsDirect = !!options._connectClient;
        this._tlsPaused = false;
        if (this._tlsDirect && !options.secureContext && !options.keepAlive)
            this._context.singleUse = true;
        const owner = this;
        this.ssl = {
            _secureContext: this._context,
            verifyError: () => this._verifyError ?? null,
            get fd() {
                return owner._transport?._handle?.fd;
            },
            get writeQueueSize() {
                return owner.writableLength;
            },
            onnewsession(id, raw) {
                const session = encodeSession(owner._tlsOptions, raw, owner.authorized);
                owner._session = session;
                owner.emit("session", session);
            },
        };
        this._onread = options.onread;
        this._readView =
            typeof this._onread?.buffer === "function"
                ? this._onread.buffer()
                : this._onread?.buffer;
        if (socket && typeof socket.pause !== "function")
            throw invalidArgType("socket", "Duplex", socket);
        if (socket) this._attach(socket);
    }
    _attach(raw) {
        this._parent = this._transport = raw;
        // Nested TLS records normally bypass Readable. Drain data buffered
        // before attachment (including the HTTP CONNECT head) in wire order.
        if (raw instanceof TLSSocket) {
            // read() can synchronously decrypt more records into the outer
            // Readable. Finish draining it before switching to direct delivery.
            const chunks = [];
            while (raw.readableLength) {
                const chunk = raw.read(raw.readableLength);
                if (chunk == null) break;
                chunks.push(chunk);
            }
            if (chunks.length)
                this._initialInput = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        }
        if (raw instanceof Socket) raw._tlsOwner = this;
        this._handle = this.ssl;
        this.connecting = !!raw.connecting;
        this._njsUnix = !!raw._njsUnix;
        this._njsAttachAddresses(raw);
        raw.on("error", (err) => {
            if (!this.destroyed) {
                if (
                    err.code === "EPIPE" &&
                    ((this._serverSide && !this.bytesRead && !this.bytesWritten) ||
                        this._replyingToShutdown)
                )
                    this.destroy();
                else this.destroy(err);
            }
        });
        raw.once("close", () => {
            if (!this.destroyed) {
                if (!this._secureEstablished)
                    this.destroy(this._wire ? resetError(this._tlsOptions) : undefined);
                else if (
                    !this._njsEOF ||
                    (this.writableFinished &&
                        !this.readableFlowing &&
                        !this.listenerCount("readable"))
                )
                    this.destroy();
            }
        });
        raw.once("end", () => {
            if (!this._secureEstablished) {
                this.destroy(resetError(this._tlsOptions));
                return;
            }
            this._eof();
        });
        if (!(raw instanceof TLSSocket))
            raw.on("data", (chunk) => {
                if (!this.destroyed) this._pump(chunk);
            });
        const connected = () => {
            if (this.destroyed) return;
            this._handle = this.ssl;
            this._njsUnix = !!raw._njsUnix;
            this._njsAttachAddresses(raw);
            this.connecting = false;
            this.readyState = "open";
            this.emit("connect");
            this._start();
        };
        if (raw instanceof Socket && (raw.connecting || !raw._handle))
            raw.once("connect", connected);
        else if (this._serverSide) this._start();
        else if (this._tlsDirect) process.nextTick(connected);
        if (!this._njsRefed) raw.unref?.();
    }
    connect(...args) {
        if (this._parent)
            throw codedError("ERR_SOCKET_IS_CONNECTED", "Socket is already connected");
        const options = connectArgs(args);
        const raw = new Socket({ allowHalfOpen: true });
        raw._tlsOwner = this;
        raw.on("lookup", (...values) => this.emit("lookup", ...values));
        raw.on("connectionAttempt", (...values) => this.emit("connectionAttempt", ...values));
        this._tlsOptions = { ...this._tlsOptions, ...options };
        if (typeof args.at(-1) === "function") this.once("connect", args.at(-1));
        raw.connect({ ...options, signal: undefined, timeout: undefined, allowHalfOpen: true });
        this._attach(raw);
        return this;
    }
    _start() {
        if (this._wire || this.destroyed) return;
        const opts = this._tlsOptions;
        if (
            this._serverSide &&
            opts.pskIdentityHint &&
            Buffer.byteLength(opts.pskIdentityHint) > 256
        ) {
            process.nextTick(() =>
                this.destroy(
                    codedError(
                        "ERR_TLS_PSK_SET_IDENTITY_HINT_FAILED",
                        "Failed to set PSK identity hint"
                    )
                )
            );
            return;
        }
        this._wire = native._open(this._context.context.handle, {
            minVersion: opts.minVersion,
            maxVersion: opts.maxVersion,
            sessionScope:
                opts.sessionIdContext ??
                (this._serverSide && !this.server && (opts.requestCert || opts.pskCallback)
                    ? getBuiltin("crypto").randomBytes(32).toString("hex")
                    : "nanojs"),
            renegLimit: getBuiltin("tls").CLIENT_RENEG_LIMIT,
            renegWindow: getBuiltin("tls").CLIENT_RENEG_WINDOW,
            server: this._serverSide,
            request: opts.requestCert === true,
            reject: opts.rejectUnauthorized === true,
            psk: !!this._psk,
            hint: opts.pskIdentityHint,
            requestOCSP: !!opts.requestOCSP,
            hello: !!(
                this.server?.listenerCount("OCSPRequest") ||
                opts.SNICallback ||
                opts.ALPNCallback ||
                this.server?._contexts?.length ||
                this.server?.listenerCount("resumeSession")
            ),
            newSession: !!this.server?.listenerCount("newSession"),
            keylog: !!(
                runtime.tlsKeylog ||
                this.listenerCount("keylog") ||
                this.server?.listenerCount("keylog")
            ),
            servername: opts.servername || null,
            protocols: this._protocols,
            session: decodeSession(opts, opts.session),
        });
        const initial = this._initialInput;
        this._initialInput = null;
        if (!this._serverSide) this._pump();
        if (initial && !this.destroyed) this._pump(initial);
    }
    _flushWire(callback) {
        const output = this._wire?.output();
        if (output?.length && this._parent?.writable)
            return this._parent.write(asBuffer(output), callback);
        callback?.();
        return true;
    }
    _pump(chunk) {
        if (this.destroyed) return;
        if (!this._wire) this._start();
        if (!this._wire) return;
        if (this._selecting) {
            if (chunk) this._pendingInput.push(chunk);
            return;
        }
        let result;
        try {
            result = this._wire.pump(
                chunk ?? null,
                this._psk,
                this._context.context?.ticketCallback
            );
        } catch (error) {
            if (
                this._serverSide &&
                error.code === "ERR_SSL_NO_SHARED_CIPHER" &&
                !this._psk &&
                !this._wire.has_certificate()
            ) {
                error = codedError(
                    "ERR_SSL_NO_SUITABLE_SIGNATURE_ALGORITHM",
                    "TLS handshake failed: no suitable signature algorithm"
                );
            }
            this._flushWire(() => {
                if (this.listenerCount("_tlsError")) {
                    this.emit("_tlsError", error);
                    this.destroy();
                } else this.destroy(error);
            });
            return;
        }
        if (result.renegotiationRejected && !result.limitExceeded) return this._complete(result);
        if (result.limitExceeded) {
            this._wire.output();
            return this.destroy(
                codedError("ERR_TLS_SESSION_ATTACK", "TLS session renegotiation attack detected")
            );
        }
        if (result.secure && !this._serverSide && this._tlsOptions.requestOCSP) {
            this.emit("OCSPResponse", asBuffer(result.ocsp) ?? null);
            if (this.destroyed) return;
        }
        // Authenticate before releasing the client's final handshake flight.
        if (!result.secure || this._serverSide) this._flushWire();
        this._njsTouch();
        if (result.hello) {
            this._selecting = true;
            this._pendingInput = [];
            this.servername = result.servername || false;
            this._parent.pause?.();
            const choose = () => {
                try {
                    this._choose(result);
                } catch (error) {
                    this.destroy(error);
                }
            };
            try {
                if (result.sessionId?.length && this.server?.listenerCount("resumeSession"))
                    this.server.emit("resumeSession", asBuffer(result.sessionId), (err, data) => {
                        if (this.destroyed) return;
                        if (err) return this.destroy(err);
                        if (data) this._wire.resume(decodeSession(this.servername || "", data));
                        choose();
                    });
                else choose();
            } catch (error) {
                this.destroy(error);
            }
            return;
        }
        if (result.logs)
            for (const line of result.logs) {
                if (runtime.tlsKeylog)
                    getBuiltin("fs").appendFileSync(runtime.tlsKeylog, line, { mode: 0o600 });
                this.emit("keylog", Buffer.from(line));
            }
        if (this.destroyed) return;
        if (result.newSessions?.length) {
            const next = () => {
                if (this.destroyed) return;
                const item = result.newSessions.shift();
                if (item) {
                    try {
                        this.server.emit(
                            "newSession",
                            asBuffer(item.id),
                            encodeSession(
                                this.servername || "",
                                asBuffer(item.data),
                                this.authorized
                            ),
                            next
                        );
                    } catch (error) {
                        this.server.emit("error", error);
                        next();
                    }
                    return;
                }
                this._complete(result);
            };
            next();
            return;
        }
        this._complete(result);
    }
    _complete(result) {
        if (result.renegotiationRejected)
            return this.destroy(
                codedError(
                    "ERR_TLS_RENEGOTIATION_DISABLED",
                    "TLS session renegotiation disabled for this socket"
                )
            );
        if (result.renegotiations) this.ssl.handshakes = result.renegotiations;
        if (result.secure) this._secure();
        if (this.destroyed) return;
        if (result.sessions)
            for (const item of result.sessions) {
                if (this.destroyed) return;
                this._ticket = asBuffer(item.ticket);
                this.ssl.onnewsession(asBuffer(item.id), asBuffer(item.data));
            }
        if (result.data) {
            if (this._httpIdle) return this.destroy();
            for (const chunk of result.data) {
                const data = asBuffer(chunk);
                this.bytesRead += data.length;
                if (this._tlsOwner) {
                    this._tlsOwner._pump(data);
                    continue;
                }
                if (this._readView) {
                    for (let offset = 0; offset < data.length; ) {
                        const view = this._readView;
                        if (!view.byteLength)
                            throw invalidArgType("onread.buffer", "non-empty Uint8Array", view);
                        const size = Math.min(data.length - offset, view.byteLength);
                        view.set(data.subarray(offset, offset + size));
                        offset += size;
                        if (this._onread.callback.call(this, size, view) === false) this.pause();
                        if (typeof this._onread.buffer === "function")
                            this._readView = this._onread.buffer();
                    }
                } else if (!this.push(data)) {
                    this._tlsPaused = true;
                    this._parent.pause?.();
                }
            }
        }
        if (result.end) {
            this._receivedShutdown = true;
            this._eof();
        }
        if (result.moreInput) {
            this._pendingRecords = true;
            if (!this._tlsPaused) process.nextTick(() => this._continueRecords());
        }
    }
    _continueRecords() {
        if (!this._pendingRecords || this._tlsPaused || this.destroyed) return;
        this._pendingRecords = false;
        this._pump();
    }
    _choose(hello) {
        const opts = this._tlsOptions;
        const resume = (error, context) => {
            if (this.destroyed) return;
            if (!this._selecting) {
                this.destroy(codedError("ERR_MULTIPLE_CALLBACK", "Callback called multiple times"));
                return;
            }
            if (error) return this.destroy(error);
            if (context != null && !(context instanceof SecureContext))
                return this.destroy(
                    codedError("ERR_TLS_INVALID_SNI_CONTEXT", "Invalid SNI context")
                );
            let protocols = this._protocols;
            if (opts.ALPNCallback && hello.protocols.length) {
                const selected = opts.ALPNCallback.call(this, {
                    servername: this.servername,
                    protocols: hello.protocols,
                });
                if (selected !== undefined && !hello.protocols.includes(selected))
                    throw codedError(
                        "ERR_TLS_ALPN_CALLBACK_INVALID_RESULT",
                        "ALPN callback returned a protocol that was not offered"
                    );
                protocols = [selected ?? ""];
            }
            context = this._selectedContext ?? context;
            const selected = selectContext(this._context, context);
            const finish = (err, response) => {
                if (this.destroyed) return;
                if (err) return this.destroy(err);
                if (!this._selecting)
                    return this.destroy(
                        codedError("ERR_MULTIPLE_CALLBACK", "Callback called multiple times")
                    );
                if (response != null && !ArrayBuffer.isView(response))
                    return this.destroy(invalidArgType("response", "Buffer", response));
                if (response == null) this._wire.select(selected, protocols);
                else
                    this._wire.select(
                        selected,
                        protocols,
                        Buffer.from(response.buffer, response.byteOffset, response.byteLength)
                    );
                this._selecting = false;
                this._pump();
                for (const chunk of this._pendingInput) this._pump(chunk);
                this._pendingInput = null;
                if (!this._tlsPaused) this._parent.resume?.();
            };
            if (hello.requestOCSP && this.server?.listenerCount("OCSPRequest")) {
                const creds = (context ?? this._context).context;
                this.server.emit(
                    "OCSPRequest",
                    creds.getCertificate(),
                    asBuffer(creds.handle.issuer()) ?? null,
                    finish
                );
            } else finish();
        };
        if (this.servername && opts.SNICallback)
            opts.SNICallback.call(this, this.servername, resume);
        else resume(null, this.server?._selectContext?.(this.servername));
    }
    _secure() {
        const opts = this._tlsOptions;
        const details = this._wire.details();
        this._details = details;
        this._secureEstablished = true;
        this.secureConnecting = false;
        this._connectingTLS = false;
        this.alpnProtocol = details.alpn || false;
        this.servername = details.servername || this.servername || false;
        let error;
        this.authorizationError = null;
        if (details.error && (!this._serverSide || opts.requestCert)) {
            let message = details.message;
            if (
                [
                    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
                    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
                    "SELF_SIGNED_CERT_IN_CHAIN",
                ].includes(details.error)
            )
                message +=
                    "; if the root CA is installed locally, try running Node.js with --use-system-ca";
            error = codedError(details.error, message);
        }
        if (this._serverSide) {
            if (opts.requestCert && !details.chain.length)
                error = codedError("UNABLE_TO_GET_ISSUER_CERT", "unable to get issuer certificate");
        } else if (!error && this._tlsDirect && !details.reused) {
            const verify = opts.checkServerIdentity ?? checkServerIdentity;
            try {
                error = verify(
                    opts.servername || opts.host || this._parent._host || "localhost",
                    this.getPeerCertificate(true)
                );
            } catch (e) {
                this.destroy(e);
                return;
            }
        }
        this.authorized = !error && (!this._serverSide || !!opts.requestCert);
        this._verifyError = error;
        if (error) {
            this.authorizationError = error.code || error.message;
            if ((this._serverSide || this._tlsDirect) && opts.rejectUnauthorized === true) {
                this.destroy(this._serverSide ? resetError(opts) : error);
                return;
            }
        }
        if (!this._serverSide) this._flushWire();
        this.emit("secure");
        if (this._tlsDirect) this.emit("secureConnect");
        if (this.destroyed) return;
        const pending = this._njsPendingWrite;
        this._njsPendingWrite = null;
        if (pending) this._njsWrite(pending.data, "buffer", pending.callback);
        const final = this._njsPendingFinal;
        this._njsPendingFinal = null;
        if (final) this._njsDoFinal(final);
        if (!this.isPaused()) this.read(0);
    }
    _eof() {
        if (this._njsEOF || this.destroyed) return;
        this._njsEOF = true;
        this.push(null);
        if (!this.readableLength) this.read(0);
    }
    _njsRead() {
        if (this._tlsPaused) {
            this._tlsPaused = false;
            this._continueRecords();
            if (!this._tlsPaused) this._parent.resume?.();
        }
    }
    _njsWrite(data, encoding, callback) {
        if (!this._secureEstablished) {
            this._njsPendingWrite = { data, callback };
            return;
        }
        try {
            this._wire.write(data);
            // Keep the last application record and close_notify in one transport write.
            if (
                (this.writableEnded || this.readyState === "readOnly") &&
                this.writableLength === data.length
            ) {
                this._wire.shutdown();
                this._sentShutdown = true;
            }
            this._bytesDispatched += data.length;
            this._njsTouch();
        } catch (e) {
            callback(e);
            return;
        }
        this._flushWire(callback);
    }
    _flushShutdown(callback) {
        // A peer that sent close_notify may close its transport before our
        // reply. Only this control write can complete after a broken pipe.
        this._replyingToShutdown = this._receivedShutdown;
        this._flushWire((err) => {
            callback(this._replyingToShutdown && err?.code === "EPIPE" ? undefined : err);
        });
    }
    _njsDoFinal(callback) {
        if (!this._secureEstablished) {
            this._njsPendingFinal = callback;
            return;
        }
        try {
            if (!this._sentShutdown) this._wire.shutdown();
        } catch (e) {
            callback(e);
            return;
        }
        this._flushShutdown((err) => {
            if (!err && this._parent?.writable) this._parent.end();
            callback(err);
        });
    }
    _njsDestroy(error, callback) {
        this._hadError = !!error;
        this._njsDestroyed = true;
        this.connecting = false;
        this.secureConnecting = false;
        this.readyState = "closed";
        this._njsClearTimeout();
        this._handle = null;
        const raw = this._transport;
        const pending = this._njsPendingWrite;
        this._njsPendingWrite = null;
        const final = this._njsPendingFinal;
        this._njsPendingFinal = null;
        // Verification can reject an already established handshake. End the
        // TCP send half and drain peer records without exposing plaintext or
        // flushing pending application writes on an untrusted connection.
        const rejectedPeer = !this._serverSide && error && error === this._verifyError;
        const finish = (writeError) => {
            error ??= writeError;
            if (
                process.platform === "win32" &&
                raw instanceof Socket &&
                !(raw instanceof TLSSocket) &&
                !raw._njsUnix &&
                raw.writable &&
                (!error || rejectedPeer) &&
                this._secureEstablished &&
                !this._njsEOF &&
                !raw.readableEnded
            ) {
                // A close_notify can cross the peer's final records. Leave
                // the TCP receive half open to drain them after sending FIN.
                // The TLS connection ends here. A background drain must
                // not keep server.close() waiting on an unreferenced read.
                if (raw._serverClose) {
                    raw.off("close", raw._serverClose);
                    this.once("close", raw._serverClose);
                    raw._serverClose = null;
                }
                raw.once("end", () => raw.destroy());
                raw.end();
                raw.resume();
                raw.unref();
            } else raw?.destroy();
            this._destroySSL();
            callback(error);
            if (pending || final) {
                const cancelled = codedError("ECANCELED", "write ECANCELED");
                process.nextTick(() => {
                    pending?.callback(cancelled);
                    final?.();
                });
            }
        };
        if (
            this._wire &&
            raw?.writable &&
            this._secureEstablished &&
            !this.writableFinished &&
            !error
        ) {
            try {
                this._wire.shutdown();
            } catch (e) {
                error = e;
                finish();
                return;
            }
            this._flushShutdown(finish);
        } else finish();
    }
    get bufferSize() {
        return this.destroyed ? undefined : this.writableLength;
    }
    _destroySSL() {
        this._wire = null;
        this.ssl = null;
        if (this._context?.singleUse) this._context.context = null;
    }
    setServername(name) {
        validateString(name, "name");
        if (this._serverSide)
            throw codedError(
                "ERR_TLS_SNI_FROM_SERVER",
                "Cannot issue SNI from a TLS server-side socket"
            );
        if (this._wire) throw codedError("ERR_TLS_INVALID_STATE", "Handshake has already started");
        this._tlsOptions.servername = name;
    }
    setKeyCert(context) {
        const selected = context instanceof SecureContext ? context : getContext(context);
        if (!hasCredentials(selected)) throw new Error("SetKeyCert");
        if (this._secureEstablished) this._wire.select(selected.context.handle, this._protocols);
        else this._selectedContext = selected;
    }
    getTLSTicket() {
        return this._wire && this._ticket
            ? Buffer.from(this._ticket)
            : asBuffer(this._wire?.ticket());
    }
    getSharedSigalgs() {
        return this._wire?.sigalgs();
    }
    getEphemeralKeyInfo() {
        return this._serverSide ? null : this._wire?.ephemeral();
    }
    renegotiate(options, callback) {
        validateObject(options, "options");
        if (callback !== undefined) validateFunction(callback, "callback");
        if (!this._wire) return false;
        try {
            this._wire.renegotiate(!!options.requestCert, options.rejectUnauthorized !== false);
        } catch (error) {
            if (callback) process.nextTick(callback, error);
            return false;
        }
        if (callback) this.once("secure", () => callback(null));
        this._flushWire();
        return true;
    }
    disableRenegotiation() {
        this._wire?.disable_renegotiation();
    }
    getProtocol() {
        return this._wire ? (this._details?.protocol ?? null) : null;
    }
    getCipher() {
        return this._details?.cipher && { ...this._details.cipher };
    }
    getALPNProtocol() {
        return this.alpnProtocol;
    }
    getPeerCertificate(detailed = false) {
        return chain(this._details, true, detailed);
    }
    getPeerX509Certificate() {
        return chain(this._details, false, true);
    }
    getX509Certificate() {
        const raw = this._details?.local;
        return raw ? new (getBuiltin("crypto").X509Certificate)(raw) : undefined;
    }
    getCertificate() {
        const x = this.getX509Certificate();
        return x ? x.toLegacyObject() : {};
    }
    getSession() {
        const raw = asBuffer(this._wire?.session());
        return (
            this._session ??
            (this._serverSide || !raw ? raw : encodeSession(this._tlsOptions, raw, this.authorized))
        );
    }
    isSessionReused() {
        return this._details?.reused ?? false;
    }
    getFinished() {
        return asBuffer(this._wire?.finished(false));
    }
    getPeerFinished() {
        return asBuffer(this._wire?.finished(true));
    }
    setMaxSendFragment(size) {
        validateInt32(size, "size");
        return this._wire?.fragment(size) ?? false;
    }
    exportKeyingMaterial(length, label, context) {
        validateInteger(length, "length", 1, 65535);
        validateString(label, "label");
        if (context !== undefined && !ArrayBuffer.isView(context))
            throw invalidArgType("context", ["Buffer", "TypedArray", "DataView"], context);
        if (!this._wire || !this._secureEstablished)
            throw codedError(
                "ERR_TLS_INVALID_STATE",
                "TLS socket connection must be securely established"
            );
        return asBuffer(
            this._wire.material(
                length,
                label,
                context == null
                    ? null
                    : Buffer.from(context.buffer, context.byteOffset, context.byteLength)
            )
        );
    }
    ref() {
        this._njsRefed = true;
        this._parent?.ref?.();
        return this;
    }
    unref() {
        this._njsRefed = false;
        this._parent?.unref?.();
        return this;
    }
    hasRef() {
        return this._parent?.hasRef?.() ?? this._njsRefed;
    }
    setNoDelay(v = true) {
        this._parent?.setNoDelay?.(v);
        return this;
    }
    setKeepAlive(...args) {
        this._parent?.setKeepAlive?.(...args);
        return this;
    }
}
function connectArgs(args) {
    let [first, ...rest] = args;
    if (first && typeof first === "object") return { ...first };
    const host = typeof rest[0] === "string" ? rest.shift() : undefined;
    const options = rest[0] && typeof rest[0] === "object" ? { ...rest[0] } : {};
    if (host !== undefined) options.host = host;
    if (typeof first === "string" && !/^\d+$/.test(first)) options.path = first;
    else if (first !== undefined) options.port = first;
    return options;
}
export function connect(...args) {
    const input = connectArgs(args);
    const opts = {
        ciphers: getBuiltin("tls").DEFAULT_CIPHERS,
        checkServerIdentity,
        ...input,
        rejectUnauthorized: rejectUnauthorized(input),
        _connectClient: true,
    };
    validateFunction(opts.checkServerIdentity, "options.checkServerIdentity");
    const s = new TLSSocket(undefined, opts);
    if (typeof args.at(-1) === "function") s.once("secureConnect", args.at(-1));
    if (opts.timeout != null) s.setTimeout(opts.timeout);
    if (opts.socket) {
        s._attach(opts.socket);
        subscribed("net.client.socket")?.publish({ socket: s });
    } else s.connect(opts);
    return s;
}
const PublicSocket = callableConstructor(TLSSocket);
export { PublicSocket as TLSSocket };
