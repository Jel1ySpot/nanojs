//! Recognize static CommonJS assignments without evaluating the module during
//! ESM linking. Only ASCII identifiers may enter the generated export list.
pub struct Analysis<'a> {
    pub common: bool,
    pub module_syntax: bool,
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
            b'/' if matches!(
                tokens.last(),
                None | Some(&("=" | "(" | "{" | "[" | "," | ":" | "return" | "!" | ";" | "?"))
            ) =>
            {
                let mut class = false;
                while let Some(&c) = bytes.get(i) {
                    i += 1;
                    match c {
                        b'\\' => i += 1,
                        b'[' => class = true,
                        b']' => class = false,
                        b'/' if !class => break,
                        b'\n' | b'\r' => break,
                        _ => {}
                    }
                }
                tokens.push(&source[start..i.min(bytes.len())]);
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
    let mut top_level_await = false;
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
    // Returns in control-flow blocks are still top-level. Keep track of
    // parameter lists so function and method bodies suppress that signal.
    let mut parens = Vec::new();
    let mut blocks = Vec::new();
    let mut control = false;
    let mut in_function = false;
    let mut brackets = 0usize;
    let mut arrows = Vec::new();
    let mut await_binding = false;
    for (index, token) in tokens.iter().enumerate() {
        if index > 0 && tokens[index - 1] == "." {
            continue;
        }
        let rest = &tokens[index..];
        let before = &tokens[..index];
        // Concise arrow bodies end at the enclosing delimiter or a
        // separator at the same nesting depth. Calls inside them may nest.
        let depth = blocks.len() + parens.len() + brackets;
        // An await following a complete expression starts a new statement
        // (automatic semicolon insertion), not part of the arrow's body.
        let after_expression = *token == "await"
            && before.last().is_some_and(|s| {
                matches!(*s, ")" | "]" | "}")
                    || (s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                        && !matches!(
                            *s,
                            "await" | "yield" | "typeof" | "void" | "delete" | "in" | "instanceof"
                        ))
            });
        if after_expression || matches!(*token, "," | ";" | ")" | "]" | "}") {
            while arrows.last().is_some_and(|start| *start >= depth) {
                arrows.pop();
            }
        }
        if matches!(before, [.., "=", ">"]) && *token != "{" {
            arrows.push(depth);
        }
        match *token {
            "[" => brackets += 1,
            "]" => brackets = brackets.saturating_sub(1),
            "(" => parens.push(matches!(
                before.last(),
                Some(&("if" | "for" | "while" | "switch" | "catch" | "with"))
            )),
            ")" => control = parens.pop().unwrap_or(false),
            "{" => {
                blocks.push(in_function);
                in_function |=
                    matches!(before, [.., "=", ">"]) || (before.last() == Some(&")") && !control);
            }
            "}" => in_function = blocks.pop().unwrap_or(false),
            "return" if !in_function && rest.get(1) != Some(&":") => common = true,
            "await" if !in_function && arrows.is_empty() => {
                if matches!(before.last(), Some(&("var" | "let" | "const" | "function"))) {
                    await_binding = true;
                } else if !await_binding
                    && !matches!(
                        rest.get(1),
                        None | Some(&(":" | "=" | "," | ";" | ")" | "]" | "}"))
                    )
                {
                    top_level_await = true;
                }
            }
            "export" if blocks.is_empty() => esm = true,
            "import"
                if matches!(rest, ["import", ".", "meta", ..])
                    || (blocks.is_empty() && rest.get(1) != Some(&"(")) =>
            {
                esm = true
            }
            _ => {}
        }
        match rest {
            ["__exportStar", "(", "require", "(", literal, ")", ",", "exports", ")", ..] => {
                if let Some(path) = quoted(literal) {
                    common = true;
                    reexports.push(path);
                }
            }
            ["exports", "[", literal, "]", "=", ..]
            | ["module", ".", "exports", "[", literal, "]", "=", ..]
            | ["Object", ".", "defineProperty", "(", "module", ".", "exports", ",", literal, ..]
            | ["Object", ".", "defineProperty", "(", "exports", ",", literal, ..] => {
                if let Some(name) = quoted(literal) {
                    common = true;
                    add(name);
                }
            }
            ["require", "(" | ".", ..]
            | ["module", ".", "require" | "parent" | "filename", ..]
            | ["exports", "[", ..]
            | ["module", ".", "exports", "[", ..] => common = true,
            ["module", ".", "exports", ".", key, "=", ..] | ["exports", ".", key, "=", ..] => {
                common = true;
                add(key);
            }
            ["Object", ".", "assign", "(", "exports", ",", tail @ ..]
            | ["Object", ".", "assign", "(", "module", ".", "exports", ",", tail @ ..]
            | ["module", ".", "exports", "=", tail @ ..] => {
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
                            add(quoted(field).unwrap_or(field));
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
        module_syntax: esm || top_level_await,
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
    fn concise_arrows_and_sloppy_bindings_are_not_top_level_await() {
        assert!(!scan("module.exports = async () => await f(a, b) + await g()").module_syntax);
        assert!(!scan("var await = 1; module.exports = await + 2;").module_syntax);
        assert!(scan("f(async () => await g(), await h())").module_syntax);
        assert!(scan("const f=async()=>await g(); await h()").module_syntax);
        assert!(scan("const f=async()=>await g()\nawait h()").module_syntax);
    }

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
        assert!(scan("if (ok()) { return; }").common);
        assert!(scan(r"const r = /export [a-z]+\/import/; require('x');").common);
        assert!(!scan("function f() { if (ok) { return 1; } }").common);
        assert!(!scan("const o = {return: 1, f(){return 1}};").common);
        assert!(!scan("const f = () => {return import.meta.url}; require('x');").common);
    }
}
