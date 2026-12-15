import nativeConstants from "njs:native/constants";
import native from "njs:native/std";

const nativeOs = native.os;
const os = {
    EOL: nativeOs.eol(),
    devNull: nativeOs.devNull(),
    platform: nativeOs.platform,
    arch: nativeOs.arch,
    type: nativeOs.type,
    release: nativeOs.release,
    hostname: nativeOs.hostname,
    homedir: nativeOs.homedir,
    tmpdir: nativeOs.tmpdir,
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
    "userInfo",
    "machine",
    "version",
]) {
    if (typeof nativeOs[name] === "function") os[name] = nativeOs[name];
}
os.networkInterfaces = () => {
    const interfaces = {};
    for (const entry of nativeOs.networkInterfaces()) {
        const list = interfaces[entry.name] || (interfaces[entry.name] = []);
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
if (typeof nativeOs.getPriority === "function") {
    os.getPriority = (pid = 0) => nativeOs.getPriority(pid);
}
if (typeof nativeOs.setPriority === "function") {
    os.setPriority = (priority, pid = 0) => nativeOs.setPriority(priority, pid);
}

os.constants = {
    UV_UDP_REUSEADDR: 4,
    dlopen: { ...nativeConstants.dlopen },
    errno: { ...nativeConstants.errno },
};
os.constants.signals = {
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

export { os };
export default os;
