//! Recognize static CommonJS assignments without evaluating the module during
//! ESM linking. Only ASCII identifiers may enter the generated export list.
pub struct Analysis<'a> {
    pub common: bool,
    pub names: std::collections::BTreeSet<&'a str>,
    pub reexports: Vec<&'a str>,
}

pub fn scan<'a>(source: &'a str) -> Analysis<'a> {
    let mut reexports = Vec::new();
    let mut tokens = Vec::new();
    let bytes = source.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        let ch = bytes[i];
        i += 1;
        match ch {
            b'/' if bytes.get(i) == Some(&b'/') => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if bytes.get(i) == Some(&b'*') => {
                while i + 1 < bytes.len() && &bytes[i..i + 2] != b"*/" {
                    i += 1;
                }
                i += 2;
            }
            b'\'' | b'"' | b'`' => {
                while i < bytes.len() {
                    let c = bytes[i];
                    i += 1;
                    if c == b'\\' {
                        i += 1;
                    } else if c == ch {
                        break;
                    }
                }
                tokens.push(&source[start..i.min(bytes.len())]);
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' | b'$' => {
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'$'))
                {
                    i += 1;
                }
                tokens.push(&source[start..i]);
            }
            c if c.is_ascii_whitespace() => {}
            c if c.is_ascii() => tokens.push(&source[start..i]),
            _ => tokens.push(" "),
        }
    }
    let mut names = std::collections::BTreeSet::new();
    let mut common = false;
    let mut esm = false;
    let mut add = |name: &'a str| {
        if name != "default"
            && name
                .bytes()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, b'_' | b'$'))
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
        {
            names.insert(name);
        }
    };
    for (index, token) in tokens.iter().enumerate() {
        if index > 0 && tokens[index - 1] == "." {
            continue;
        }
        let rest = &tokens[index..];
        if *token == "export" || (*token == "import" && rest.get(1) != Some(&"(")) {
            esm = true;
        }
        match rest {
            ["Object", ".", "defineProperty", "(", "exports", ",", literal, ..] => {
                if let Some(name) = quoted(literal) {
                    common = true;
                    add(name);
                }
            }
            ["require", "(", ..] => common = true,
            ["module", ".", "exports", ".", key, "=", ..] | ["exports", ".", key, "=", ..] => {
                common = true;
                add(key);
            }
            ["module", ".", "exports", "=", tail @ ..] => {
                common = true;
                if let ["require", "(", literal, ")", ..] = tail {
                    if let Some(path) = quoted(literal) {
                        reexports.push(path);
                    }
                }
                if let ["{", fields @ ..] = tail {
                    let mut depth = 0;
                    for (j, field) in fields.iter().enumerate() {
                        if depth == 0
                            && (j == 0 || fields[j - 1] == ",")
                            && matches!(fields.get(j + 1), Some(&(":" | "," | "}" | "(")))
                        {
                            add(field);
                        }
                        match *field {
                            "{" | "(" | "[" => depth += 1,
                            "}" | ")" | "]" if depth == 0 => break,
                            "}" | ")" | "]" => depth -= 1,
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Analysis {
        common: common && !esm,
        names,
        reexports,
    }
}

fn quoted(literal: &str) -> Option<&str> {
    let quote = literal.chars().next()?;
    if !matches!(quote, '\'' | '"') {
        return None;
    }
    literal.strip_prefix(quote)?.strip_suffix(quote)
}

#[cfg(test)]
mod tests {
    use super::scan;

    #[test]
    fn scan_collects_named_exports_and_reexports_without_execution() {
        let result = scan(
            r#"
            // exports.ignored = true;
            module.exports = require("./base");
            exports.answer = 42;
            Object.defineProperty(exports, "visible", {});
            exports.default = null;
        "#,
        );
        assert!(result.common);
        assert_eq!(
            result.names.into_iter().collect::<Vec<_>>(),
            ["answer", "visible"]
        );
        assert_eq!(result.reexports, ["./base"]);
        assert!(!scan("export default require('./base')").common);
    }
}
