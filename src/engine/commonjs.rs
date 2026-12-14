//! Compile CommonJS as a named script, preserving the source's strictness
//! and distinguishing module frames from eval and Function constructors.
use rquickjs::{context::EvalOptions, Ctx, Function, Result};

pub(super) fn wrap(source: &str) -> String {
    let mut input = String::from("(function(exports, require, module, __filename, __dirname){");
    if let Some(rest) = source.strip_prefix("#!") {
        input.push_str("//");
        input.push_str(rest);
    } else {
        input.push_str(source);
    }
    input.push_str("\n})");
    input
}

pub(super) fn compile<'js>(
    ctx: Ctx<'js>,
    source: String,
    filename: String,
) -> Result<Function<'js>> {
    let mut options = EvalOptions::default();
    options.strict = false;
    options.filename = Some(super::loader::script_label(&filename, "cjs").into_owned());
    ctx.eval_with_options(wrap(&source), options)
}

// Recognize static CommonJS assignments without evaluating the module during
// ESM linking. Only ASCII identifiers may enter the generated export list.
pub(super) fn exports<'a>(source: &'a str) -> (bool, std::collections::BTreeSet<&'a str>) {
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
                tokens.push("literal ");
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
            && !name.contains(' ')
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
            ["require", "(", ..] => common = true,
            ["module", ".", "exports", ".", key, "=", ..] | ["exports", ".", key, "=", ..] => {
                common = true;
                add(key);
            }
            ["module", ".", "exports", "=", tail @ ..] => {
                common = true;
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
    (common && !esm, names)
}
