//! Tokenization shared by the main entry and worker environments.
pub const ALLOWED: &[&str] = &[
    "--allow-addons",
    "--allow-child-process",
    "--allow-fs-read",
    "--allow-fs-write",
    "--allow-inspector",
    "--allow-net",
    "--allow-openssl-store",
    "--allow-wasi",
    "--allow-worker",
    "--diagnostic-dir",
    "--disable-proto",
    "--disable-warning",
    "--disallow-code-generation-from-strings",
    "--enable-source-maps",
    "--experimental-package-map",
    "--expose-gc",
    "--frozen-intrinsics",
    #[cfg(all(feature = "async-io", unix))]
    "--heapsnapshot-signal",
    "--import",
    "--no-addons",
    "--no-experimental-require-module",
    "--no-extra-info-on-fatal-exception",
    "--no-warnings",
    "--permission",
    "--permission-audit",
    "--preserve-symlinks",
    "--require",
    "--title",
    "--trace-env",
    "--trace-env-js-stack",
    "--trace-env-native-stack",
    "--trace-exit",
    "--trace-uncaught",
    "--trace-warnings",
    "--use-largepages",
];

pub fn split(input: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut chars = input.chars();
    let mut quoted = false;
    let mut current = None;
    while let Some(ch) = chars.next() {
        if !quoted && ch.is_ascii_whitespace() {
            args.extend(current.take());
            continue;
        }
        let value = current.get_or_insert_with(String::new);
        match ch {
            '"' => quoted = !quoted,
            '\\' if quoted => value.push(chars.next().ok_or("trailing escape in NODE_OPTIONS")?),
            _ => value.push(ch),
        }
    }
    if quoted {
        return Err("unterminated quote in NODE_OPTIONS".into());
    }
    args.extend(current);
    Ok(args)
}
