import { getBuiltin } from "../../registry.js";
import { Buffer } from "../buffer.js";
import { codedError } from "../errors.js";

function bypass(host, port, patterns) {
    host = host.toLowerCase().replace(/^\[|\]$/g, "");
    for (let rule of patterns.split(",")) {
        rule = rule.trim().toLowerCase();
        if (!rule) continue;
        if (rule === "*") return true;
        const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule);
        if (match) {
            if (Number(match[2]) !== Number(port)) continue;
            rule = match[1];
        }
        const domain = rule.replace(/^\*?\./, "").replace(/^\[|\]$/g, "");
        if (
            domain &&
            (host === domain || (!getBuiltin("net").isIP(host) && host.endsWith("." + domain)))
        )
            return true;
    }
    return false;
}

function decode(value) {
    // Preserve literal percent signs, including malformed UTF-8 sequences.
    return value.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
        try {
            return decodeURIComponent(part);
        } catch (e) {
            if (e instanceof URIError) return part;
            throw e;
        }
    });
}

export function proxyFor(env, req, options) {
    if (!env || options.socketPath) return;
    const secure = req.protocol === "https:";
    const value = secure
        ? (env.https_proxy ?? env.HTTPS_PROXY)
        : (env.http_proxy ?? env.HTTP_PROXY);
    if (!value) return;
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(options.host);
    const host = (match?.[1] ?? options.host).replace(/^\[|\]$/g, "");
    const port = Number(match?.[2] ?? options.port);
    if (bypass(host, port, env.no_proxy ?? env.NO_PROXY ?? "")) return;
    const proxy = new (getBuiltin("url").URL)(value);
    if (!["http:", "https:"].includes(proxy.protocol))
        throw codedError("ERR_INVALID_PROTOCOL", "Unsupported proxy protocol");
    const authority = (getBuiltin("net").isIP(host) === 6 ? "[" + host + "]" : host) + ":" + port;
    const authHeader = ([name]) => name.toLowerCase() === "proxy-authorization";
    const explicit = req._rawHeaders?.find(authHeader)?.[1] ?? req.getHeader("proxy-authorization");
    const authorization =
        explicit ??
        (proxy.username || proxy.password
            ? "Basic " +
              Buffer.from(decode(proxy.username) + ":" + decode(proxy.password)).toString("base64")
            : undefined);
    if (secure && explicit !== undefined) {
        if (req._rawHeaders) req._rawHeaders = req._rawHeaders.filter((pair) => !authHeader(pair));
        else req.removeHeader("proxy-authorization");
    }
    if (!secure) {
        if (authorization && explicit === undefined) {
            if (req._rawHeaders) req._rawHeaders.push(["Proxy-Authorization", authorization]);
            else req.setHeader("Proxy-Authorization", authorization);
        }
        if (req.path.startsWith("/")) req.path = "http://" + authority + req.path;
    }
    return {
        host: proxy.hostname.replace(/^\[|\]$/g, ""),
        port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80),
        tls: proxy.protocol === "https:",
        authorization,
        authority,
        secure,
    };
}

export function proxySocket(agent, req, options, callback) {
    const { host, port, tls, authorization, authority, secure } = options._proxy;
    const transport = getBuiltin(tls ? "https" : "http");
    const servername = tls && !getBuiltin("net").isIP(host) ? host : "";
    if (!secure) {
        const connect = { host, port };
        const socket = tls
            ? getBuiltin("tls").connect({
                  ...connect,
                  servername,
              })
            : getBuiltin("net").connect(connect);
        callback(null, socket);
        return;
    }
    // CONNECT credentials belong exclusively to the proxy hop.
    const headers = { Host: authority };
    if (authorization) headers["Proxy-Authorization"] = authorization;
    const tunnel = transport.request({
        host,
        port,
        servername,
        method: "CONNECT",
        path: authority,
        agent: false,
        headers,
    });
    const cancel = () => tunnel.destroy();
    req.once("close", cancel);
    tunnel.once("error", (error) => {
        req.off("close", cancel);
        callback(error);
    });
    tunnel.once("connect", (res, socket, head) => {
        req.off("close", cancel);
        if (res.statusCode !== 200 || req.destroyed) {
            socket.destroy();
            callback(codedError("ECONNRESET", "Proxy CONNECT failed (" + res.statusCode + ")"));
            return;
        }
        if (head.length) socket.unshift(head);
        let stream;
        try {
            stream = agent.createConnection({ ...options, socket });
        } catch (error) {
            socket.destroy();
            return callback(error);
        }
        callback(null, stream);
    });
    tunnel.end();
}

export function setGlobalProxyFromEnv(env = process.env) {
    const modules = [getBuiltin("http"), getBuiltin("https")];
    const old = modules.map((m) => m.globalAgent);
    const next = modules.map(
        (m) => new m.Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000, proxyEnv: env })
    );
    modules.forEach((m, i) => (m.globalAgent = next[i]));
    return () =>
        modules.forEach((m, i) => {
            if (m.globalAgent === next[i]) m.globalAgent = old[i];
        });
}
