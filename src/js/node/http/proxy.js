import { getBuiltin } from "../../registry.js";
import { Buffer } from "../buffer.js";
import { codedError } from "../errors.js";

function bypass(host, port, patterns) {
    host = host.toLowerCase();
    for (let rule of patterns.split(",")) {
        rule = rule.trim().toLowerCase();
        if (!rule) continue;
        if (rule === "*") return true;
        const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule);
        if (match) {
            if (Number(match[2]) !== Number(port)) continue;
            rule = match[1];
        }
        if (rule.startsWith("*")) rule = rule.slice(1);
        if (rule.startsWith(".") ? host.endsWith(rule) : host === rule.replace(/^\[|\]$/g, ""))
            return true;
    }
    return false;
}

export function proxyFor(env, req, options) {
    if (!env || options.socketPath) return;
    const secure = req.protocol === "https:";
    const value = secure
        ? (env.https_proxy ?? env.HTTPS_PROXY)
        : (env.http_proxy ?? env.HTTP_PROXY);
    if (!value || bypass(options.host, options.port, env.no_proxy ?? env.NO_PROXY ?? "")) return;
    const proxy = new (getBuiltin("url").URL)(value);
    if (!["http:", "https:"].includes(proxy.protocol))
        throw codedError("ERR_INVALID_PROTOCOL", "Unsupported proxy protocol");
    const authority =
        (options.host.includes(":") ? "[" + options.host + "]" : options.host) + ":" + options.port;
    let authorization;
    if (proxy.username || proxy.password)
        authorization =
            "Basic " +
            Buffer.from(
                decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)
            ).toString("base64");
    if (!secure) {
        if (authorization) req.setHeader("Proxy-Authorization", authorization);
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
    if (!secure) {
        const connect = { host, port };
        const socket = tls
            ? getBuiltin("tls").connect({ ...connect, servername: host })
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
