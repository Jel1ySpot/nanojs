const mode = process.argv[2];

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function expectError(value, ctor, code, label) {
    try {
        process.exitCode = value;
    } catch (error) {
        check(error instanceof ctor, label + ": expected " + ctor.name + ", got " + error);
        check(error.code === code, label + ": expected " + code + ", got " + error.code);
        return;
    }
    throw new Error(label + ": assignment did not throw");
}

switch (mode) {
    case "inspect": {
        check(process.exitCode === undefined, "initial exitCode must be undefined");

        process.exitCode = 0;
        check(process.exitCode === 0, "explicit zero must be preserved");
        process.exitCode = 7;
        check(process.exitCode === 7, "integer assignment");
        process.exitCode = "7";
        check(process.exitCode === 7, "numeric string assignment");
        process.exitCode = " 0x10 ";
        check(process.exitCode === 16, "hex string assignment");
        process.exitCode = 2147483648;
        check(process.exitCode === -2147483648, "signed int32 wrap");
        process.exitCode = 9007199254740991;
        check(process.exitCode === -1, "safe integer int32 wrap");
        process.exitCode = 300;
        check(process.exitCode === 300, "stored value below int32 limit");
        process.exitCode = null;
        check(process.exitCode === undefined, "null unsets");
        process.exitCode = 5;
        process.exitCode = undefined;
        check(process.exitCode === undefined, "undefined unsets");

        expectError("abc", TypeError, "ERR_INVALID_ARG_TYPE", "non-numeric string");
        expectError("", TypeError, "ERR_INVALID_ARG_TYPE", "empty string");
        expectError(true, TypeError, "ERR_INVALID_ARG_TYPE", "boolean");
        expectError({}, TypeError, "ERR_INVALID_ARG_TYPE", "object");
        expectError(3.7, RangeError, "ERR_OUT_OF_RANGE", "fraction");
        expectError("1.5", RangeError, "ERR_OUT_OF_RANGE", "numeric string fraction");
        expectError(NaN, RangeError, "ERR_OUT_OF_RANGE", "NaN");
        expectError(Infinity, RangeError, "ERR_OUT_OF_RANGE", "Infinity");
        expectError(9007199254740992, RangeError, "ERR_OUT_OF_RANGE", "unsafe integer");
        check(process.exitCode === undefined, "failed assignments leave exitCode unset");

        process.exitCode = 5;
        expectError(3.7, RangeError, "ERR_OUT_OF_RANGE", "fraction after assignment");
        check(process.exitCode === 5, "failed assignment preserves the previous value");
        process.exitCode = undefined;

        process.stdout.write("process-exit-code-inspect-ok\n");
        break;
    }
    case "natural": {
        process.exitCode = Number(process.argv[3]);
        break;
    }
    case "exit-no-arg": {
        process.exitCode = 5;
        process.exit();
        break;
    }
    case "exit-undefined": {
        process.exitCode = 5;
        process.exit(undefined);
        break;
    }
    case "exit-listener": {
        process.exitCode = 7;
        process.on("exit", (code) => process.stdout.write("exit:" + code + "\n"));
        process.exit();
        break;
    }
    case "exit-listener-mutate": {
        process.on("exit", () => {
            process.exitCode = 9;
        });
        process.exit(5);
        break;
    }
    case "really-exit-default": {
        process.exitCode = 5;
        process.reallyExit();
        break;
    }
    case "really-exit": {
        process.reallyExit(process.argv[3]);
        break;
    }
    default: {
        throw new Error("unknown mode: " + mode);
    }
}
