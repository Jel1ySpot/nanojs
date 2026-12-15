const proc = globalThis.njs.process;

if (proc.exitCode !== undefined) throw new Error("initial exitCode must be undefined");
proc.exitCode = 0;
if (proc.exitCode !== 0) throw new Error("explicit zero must be preserved");
proc.exitCode = "7";
if (proc.exitCode !== 7) throw new Error("numeric string assignment");
proc.exitCode = null;
if (proc.exitCode !== undefined) throw new Error("null must unset exitCode");
proc.exitCode = -1;
if (proc.exitCode !== -1) throw new Error("negative assignment");
try {
    proc.exitCode = 3.7;
    throw new Error("fractional assignment did not throw");
} catch (error) {
    if (!(error instanceof RangeError) || error.code !== "ERR_OUT_OF_RANGE") throw error;
}
proc.exitCode = undefined;
if (proc.exitCode !== undefined) throw new Error("final unset must restore undefined");

proc.stdout.write("std-process-exit-code-ok\n");
