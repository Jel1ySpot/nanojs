import runtime from "njs:native/runtime";
import { watch, watchPromise } from "../fs_watch.js";
import * as sync from "./sync.js";
import { asyncApis } from "./async.js";
import { constants, Dirent, Stats } from "./common.js";
import { FileHandle } from "./handle.js";
import { Dir, opendir, opendirSync } from "./directory.js";
import { glob, globSync } from "./glob.js";
import { fileStreams } from "./streams.js";
import { watchFile, unwatchFile } from "./watch_file.js";
import { cpSync } from "./copy.js";

const fs = {
    ...sync,
    constants,
    Dirent,
    Stats,
    Dir,
    opendir,
    opendirSync,
    glob,
    globSync,
    get Utf8Stream() {
        const value = runtime.load("node/fs/utf8_stream.js").Utf8Stream;
        this.Utf8Stream = value;
        return value;
    },
    set Utf8Stream(value) {
        Object.defineProperty(this, "Utf8Stream", {
            configurable: true,
            enumerable: true,
            writable: true,
            value,
        });
    },
    cpSync,
};
Object.defineProperty(fs, "FileHandle", { value: FileHandle, configurable: true, writable: true });
for (const key of ["F_OK", "R_OK", "W_OK", "X_OK"]) {
    Object.defineProperty(fs, key, { get: () => constants[key] });
}
if (runtime.io) {
    const asyncFs = asyncApis();
    Object.assign(fs, asyncFs, fileStreams(fs), { watchFile, unwatchFile });
    if (process.platform !== "darwin") fs.lchmod = undefined;
    const unsupported = () => {
        throw Object.assign(new Error("File watching is unavailable on this platform"), {
            code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
        });
    };
    fs.watch = watch || unsupported;
    fs.promises.watch = watchPromise || unsupported;
}
if (process.platform !== "darwin") fs.lchmodSync = undefined;
const { promises } = fs;
export { fs, promises };
export default fs;
