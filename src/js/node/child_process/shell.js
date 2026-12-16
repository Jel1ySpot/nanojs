function quoteShellArg(argument) {
    const text = String(argument);
    if (text.length === 0) return "''";
    return "'" + text.replace(/'/g, "'\\''") + "'";
}

// exec and spawn pass shell source. execFile also quotes the executable.
export function shellCommand(file, args, options, quoteFile = false) {
    const windows = process.platform === "win32";
    const shell =
        typeof options.shell === "string" && options.shell
            ? options.shell
            : windows
              ? process.env.ComSpec || "cmd.exe"
              : "/bin/sh";
    if (windows && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell)) {
        // cmd /s strips the outer quotes itself. The CRT must not re-escape them.
        options.windowsVerbatimArguments = true;
        const command = [file, ...args].join(" ");
        return [shell, ["/d", "/s", "/c", '"' + command + '"']];
    }
    const command = [quoteFile ? quoteShellArg(file) : file, ...args.map(quoteShellArg)];
    return [shell, ["-c", command.join(" ")]];
}

export function spawnCommand(file, args, options) {
    return options.shell != null && options.shell !== false
        ? shellCommand(file, args, options)
        : [file, args];
}
