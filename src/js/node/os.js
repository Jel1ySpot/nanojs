import nativeConstants from "njs:native/constants";
import native from "njs:native/std";
import { ERRNO_TABLE } from "./errors.js";
import { validateInt32 } from "./validators.js";
import { getBuiltin } from "../registry.js";

const nativeOs = native.os;
const os = {
    devNull: nativeOs.devNull(),
    platform: () => process.platform,
    arch: nativeOs.arch,
    type: nativeOs.type,
    release: nativeOs.release,
    hostname: nativeOs.hostname,
    homedir() {
        return (
            (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) ||
            nativeOs.userInfo().homedir
        );
    },
    tmpdir() {
        if (process.platform === "win32") {
            const dir =
                process.env.TEMP ||
                process.env.TMP ||
                (process.env.SystemRoot || process.env.windir) + "\\temp";
            return dir.length > 1 && dir.endsWith("\\") && !dir.endsWith(":\\")
                ? dir.slice(0, -1)
                : dir;
        }
        const dir = process.env.TMPDIR || process.env.TMP || process.env.TEMP || "/tmp";
        return dir.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir;
    },
    userInfo(options) {
        const encoding = options?.encoding;
        const info = Object.assign(Object.create(null), nativeOs.userInfo());
        if (encoding === "buffer") {
            const { Buffer } = getBuiltin("buffer");
            for (const key of ["username", "homedir", "shell"])
                if (info[key] != null) info[key] = Buffer.from(info[key]);
        }
        return info;
    },
    endianness: nativeOs.endianness,
};
function netmaskPrefix(netmask, family) {
    let count = 0;
    if (family === "IPv6") {
        const parts = String(netmask).split("::");
        const head = parts[0] ? parts[0].split(":") : [];
        const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
        const groups = head.slice();
        if (parts.length > 1) {
            const missing = Math.max(0, 8 - head.length - tail.length);
            for (let index = 0; index < missing; index += 1) groups.push("0");
        }
        groups.push(...tail);
        for (const group of groups) {
            const value = parseInt(group || "0", 16) || 0;
            for (let bit = 15; bit >= 0; bit -= 1) {
                if ((value >> bit) & 1) count += 1;
                else return count;
            }
        }
        return count;
    }
    for (const part of String(netmask).split(".")) {
        const value = Number(part);
        if (!Number.isFinite(value) || value < 0 || value > 255) return 0;
        for (let bit = 7; bit >= 0; bit -= 1) {
            if ((value >> bit) & 1) count += 1;
            else return count;
        }
    }
    return count;
}

for (const name of [
    "availableParallelism",
    "totalmem",
    "freemem",
    "uptime",
    "loadavg",
    "cpus",
    "machine",
    "version",
]) {
    if (typeof nativeOs[name] === "function") os[name] = nativeOs[name];
}
os.networkInterfaces = () => {
    const interfaces = {};
    for (const entry of nativeOs.networkInterfaces()) {
        if (!Object.hasOwn(interfaces, entry.name))
            Object.defineProperty(interfaces, entry.name, {
                value: [],
                enumerable: true,
                configurable: true,
                writable: true,
            });
        const list = interfaces[entry.name];
        const item = {
            address: entry.address,
            netmask: entry.netmask,
            family: entry.family,
            mac: entry.mac,
            internal: entry.internal,
        };
        item.cidr = entry.address + "/" + netmaskPrefix(entry.netmask, entry.family);
        if (entry.family === "IPv6") item.scopeid = entry.scopeid;
        list.push(item);
    }
    return interfaces;
};
Object.defineProperty(os, "EOL", { value: nativeOs.eol(), enumerable: true, configurable: true });
for (const name of [
    "arch",
    "platform",
    "release",
    "version",
    "type",
    "hostname",
    "homedir",
    "tmpdir",
    "machine",
    "endianness",
    "availableParallelism",
    "totalmem",
    "freemem",
    "uptime",
]) {
    const value = os[name];
    if (value)
        Object.defineProperty(value, Symbol.toPrimitive, {
            value: () => value(),
            configurable: true,
        });
}
function priorityCall(pid, priority) {
    validateInt32(pid, "pid");
    const read = priority === undefined;
    try {
        return read ? nativeOs.getPriority(pid) : nativeOs.setPriority(priority, pid);
    } catch (error) {
        if (!error.code) throw error;
        const syscall = read ? "uv_os_getpriority" : "uv_os_setpriority";
        const { code, errno } = error;
        const message = ERRNO_TABLE.get(errno)?.[1] ?? error.message;
        throw Object.assign(
            new Error(
                "A system error occurred: " + syscall + " returned " + code + " (" + message + ")"
            ),
            {
                name: "SystemError",
                code: "ERR_SYSTEM_ERROR",
                info: { code, errno, message, syscall },
                errno,
                syscall,
            }
        );
    }
}
os.getPriority = (pid = 0) => priorityCall(pid);
os.setPriority = function setPriority(pid, priority) {
    if (arguments.length === 1) {
        priority = pid;
        pid = 0;
    }
    validateInt32(priority, "priority", -20, 19);
    priorityCall(pid, priority);
};

os.constants = {
    UV_UDP_REUSEADDR: 4,
    dlopen: { ...nativeConstants.dlopen },
    errno: { ...nativeConstants.errno },
};
os.constants.signals =
    process.platform === "win32"
        ? nativeConstants.signals
        : {
              SIGHUP: 1,
              SIGINT: 2,
              SIGQUIT: 3,
              SIGILL: 4,
              SIGTRAP: 5,
              SIGABRT: 6,
              SIGIOT: 6,
              SIGBUS: 7,
              SIGFPE: 8,
              SIGKILL: 9,
              SIGUSR1: 10,
              SIGSEGV: 11,
              SIGUSR2: 12,
              SIGPIPE: 13,
              SIGALRM: 14,
              SIGTERM: 15,
              SIGSTKFLT: 16,
              SIGCHLD: 17,
              SIGCONT: 18,
              SIGSTOP: 19,
              SIGTSTP: 20,
              SIGTTIN: 21,
              SIGTTOU: 22,
              SIGURG: 23,
              SIGXCPU: 24,
              SIGXFSZ: 25,
              SIGVTALRM: 26,
              SIGPROF: 27,
              SIGWINCH: 28,
              SIGIO: 29,
              SIGPOLL: 29,
              SIGPWR: 30,
              SIGSYS: 31,
          };
os.constants.priority = {
    PRIORITY_LOW: 19,
    PRIORITY_BELOW_NORMAL: 10,
    PRIORITY_NORMAL: 0,
    PRIORITY_ABOVE_NORMAL: -7,
    PRIORITY_HIGH: -14,
    PRIORITY_HIGHEST: -20,
};

for (const group of [
    os.constants,
    os.constants.signals,
    os.constants.errno,
    os.constants.priority,
    os.constants.dlopen,
])
    Object.setPrototypeOf(group, null);
Object.freeze(os.constants.signals);
export { os };
export default os;
