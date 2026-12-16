import { _forkChild, ChildProcess, spawn, fork } from "./child_process/spawn.js";
import { exec, execFile } from "./child_process/exec.js";
import { spawnSync, execSync, execFileSync } from "./child_process/sync.js";
export default {
    _forkChild,
    ChildProcess,
    spawn,
    spawnSync,
    exec,
    execFile,
    execFileSync,
    execSync,
    fork,
};
