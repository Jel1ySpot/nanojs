import { WebSocket, MessageEvent, CloseEvent } from "./http/websocket.js";
import { createAgentClass } from "./http/agent.js";
import { clientClass } from "./http/client.js";
import { serverClass, accept } from "./http/server.js";
import { maxHeaderSize, resizePool } from "./http/parser.js";
import { IncomingMessage, readStart, readStop } from "./http/incoming.js";
import { OutgoingMessage } from "./http/outgoing.js";
import { ServerResponse } from "./http/response.js";
import { STATUS_CODES, METHODS } from "./http/constants.js";
import {
    isValidHeaderName,
    isValidHeaderValue,
    validateHeaderName,
    validateHeaderValue,
} from "./http/headers.js";
import { callableConstructor } from "./compat_helpers.js";
import { codedError } from "./errors.js";
export function createHttpModule(config) {
    const secure = config.secure;
    if (!secure && process.env.NODE_DEBUG?.split(",").some((n) => n.toLowerCase() === "http"))
        process.emitWarning(
            "Setting the NODE_DEBUG environment variable to 'http' can expose sensitive data (such as passwords, tokens and authentication headers) in the resulting log."
        );
    const Agent = createAgentClass(config);
    let globalAgent = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });
    const ClientRequest = clientClass(config, Agent, () => globalAgent);
    const Server = serverClass(secure, ServerResponse);
    function request(url, options, callback) {
        return new ClientRequest(url, options, callback);
    }

    function get(url, options, callback) {
        const req = request(url, options, callback);
        req.end();
        return req;
    }

    function createServer(options, requestListener) {
        return new Server(options, requestListener);
    }

    const _connectionListener = accept;

    function setMaxIdleHTTPParsers(value) {
        const number = Number(value);
        if (!Number.isInteger(number) || number < 1) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                'The value of "value" is out of range. It must be >= 1',
                RangeError
            );
        }
        resizePool(number);
    }

    function setGlobalProxyFromEnv() {
        throw codedError(
            "ERR_NANOJS_UNSUPPORTED",
            "Global HTTP proxy configuration is unavailable"
        );
    }

    const moduleExports = secure
        ? {
              Agent: callableConstructor(Agent),
              Server: callableConstructor(Server),
              createServer,
              get,
              request,
          }
        : {
              STATUS_CODES: STATUS_CODES,
              METHODS: METHODS,
              Agent: callableConstructor(Agent),
              ClientRequest: ClientRequest,
              IncomingMessage: IncomingMessage,
              OutgoingMessage: OutgoingMessage,
              ServerResponse: ServerResponse,
              Server: callableConstructor(Server),
              request: request,
              get: get,
              createServer: createServer,
              isValidHeaderName,
              isValidHeaderValue,
              validateHeaderName,
              validateHeaderValue,
              _connectionListener: _connectionListener,
              maxHeaderSize,
              setGlobalProxyFromEnv: setGlobalProxyFromEnv,
              setMaxIdleHTTPParsers: setMaxIdleHTTPParsers,
              WebSocket,
              CloseEvent,
              MessageEvent,
          };
    Object.defineProperty(moduleExports, "globalAgent", {
        enumerable: true,
        configurable: true,
        get() {
            return globalAgent;
        },
        set(value) {
            globalAgent = value;
        },
    });
    return moduleExports;
}

const http = createHttpModule({ protocol: "http:", defaultPort: 80, secure: false });

export default http;
export const agent = Object.defineProperty(
    { Agent: http.Agent },
    "globalAgent",
    Object.getOwnPropertyDescriptor(http, "globalAgent")
);
export const client = { ClientRequest: http.ClientRequest };
export const incoming = { IncomingMessage, readStart, readStop };
export const outgoing = { OutgoingMessage, validateHeaderName, validateHeaderValue };
export const server = {
    Server: http.Server,
    ServerResponse,
    STATUS_CODES,
    _connectionListener: accept,
};
