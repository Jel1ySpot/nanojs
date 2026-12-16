use std::collections::BTreeMap;

/// Shared by CLI startup, process.loadEnvFile and util.parseEnv.
pub fn parse(content: &str) -> BTreeMap<String, String> {
    let normalized;
    let mut rest = if content.contains('\r') {
        normalized = content.replace('\r', "");
        normalized.as_str()
    } else {
        content
    };
    let mut values = BTreeMap::new();
    while !rest.is_empty() {
        let current = rest.trim_start();
        let (line, next) = current.split_once('\n').unwrap_or((current, ""));
        rest = next;

        if line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim_end();
        let key = key.strip_prefix("export ").map_or(key, str::trim_start);
        if key.is_empty() || key == "__proto__" {
            continue;
        }
        let value = value.trim_start();
        let value = match value.as_bytes().first() {
            Some(&quote) if matches!(quote, b'\'' | b'"' | b'`') => {
                let input = &current[line.len() - value.len() + 1..];
                if let Some((text, tail)) = input.split_once(quote as char) {
                    rest = tail.split_once('\n').map_or("", |(_, s)| s);
                    if quote == b'"' {
                        text.replace("\\n", "\n")
                    } else {
                        text.to_owned()
                    }
                } else {
                    value.trim_end().to_owned()
                }
            }
            _ => value.split('#').next().unwrap().trim_end().to_owned(),
        };
        values.insert(key.to_owned(), value);
    }
    values
}
