import { invalidArgType } from "../errors.js";

function checkOutputStream(target) {
    if (!target || typeof target.write !== "function") {
        throw invalidArgType("stream", "stream.Writable", target);
    }
}

export function cursorTo(target, x, y, callback) {
    checkOutputStream(target);
    if (typeof y === "function") {
        callback = y;
        y = undefined;
    }
    const column = Math.trunc(Number(x));
    if (!Number.isFinite(column)) throw invalidArgType("x", "number", x);
    let code;
    if (y === undefined) {
        code = "\x1b[" + (column + 1) + "G";
    } else {
        const row = Math.trunc(Number(y));
        if (!Number.isFinite(row)) throw invalidArgType("y", "number", y);
        code = "\x1b[" + (row + 1) + ";" + (column + 1) + "H";
    }
    return target.write(code, callback);
}

export function moveCursor(target, dx, dy, callback) {
    checkOutputStream(target);
    const x = Math.trunc(Number(dx));
    const y = Math.trunc(Number(dy));
    if (!Number.isFinite(x)) throw invalidArgType("dx", "number", dx);
    if (!Number.isFinite(y)) throw invalidArgType("dy", "number", dy);
    let code = "";
    if (x !== 0) code += "\x1b[" + Math.abs(x) + (x < 0 ? "D" : "C");
    if (y !== 0) code += "\x1b[" + Math.abs(y) + (y < 0 ? "A" : "B");
    if (code === "") return true;
    return target.write(code, callback);
}

export function clearLine(target, dir, callback) {
    checkOutputStream(target);
    const direction = Number(dir);
    let code;
    if (direction < 0) code = "\x1b[1K";
    else if (direction > 0) code = "\x1b[0K";
    else code = "\x1b[2K";
    return target.write(code, callback);
}

export function clearScreenDown(target, callback) {
    checkOutputStream(target);
    return target.write("\x1b[0J", callback);
}
