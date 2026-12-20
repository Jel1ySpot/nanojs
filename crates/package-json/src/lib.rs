//! Filesystem-independent package configuration and target selection.
use serde_json::Value;

pub mod legacy;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PackageType {
    Module,
    CommonJs,
}

#[derive(Clone, Debug, Default)]
pub struct PackageJson {
    pub name: Option<String>,
    pub version: Option<String>,
    pub package_type: Option<PackageType>,
    pub main: Option<String>,
    pub exports: Option<Value>,
    pub imports: Option<Value>,
    pub workspaces: Option<Vec<String>>,
    pub scripts: Value,
    pub bin: Value,
    pub overrides: Value,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    /// Relative to the package root, without the leading "./".
    Local(String),
    External(String),
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Error {
    Config,
    Specifier,
    Target,
    NotExported,
    Undefined,
    Directory,
    Missing,
    MissingCjs,
}
impl Error {
    pub fn code(self) -> &'static str {
        match self {
            Self::Specifier => "ERR_INVALID_MODULE_SPECIFIER",
            Self::Config => "ERR_INVALID_PACKAGE_CONFIG",
            Self::Target => "ERR_INVALID_PACKAGE_TARGET",
            Self::NotExported => "ERR_PACKAGE_PATH_NOT_EXPORTED",
            Self::Undefined => "ERR_PACKAGE_IMPORT_NOT_DEFINED",
            Self::Directory => "ERR_UNSUPPORTED_DIR_IMPORT",
            Self::Missing => "ERR_MODULE_NOT_FOUND",
            Self::MissingCjs => "MODULE_NOT_FOUND",
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for Error {}
type Result<T> = std::result::Result<T, Error>;

pub fn strip_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

/// A nano scope shadows a neighbouring npm manifest but leaves untyped
/// JavaScript to the runtime's syntax detection.
pub fn nano_scope(text: &str) -> Result<Value> {
    let table: toml::Table = toml::from_str(text).map_err(|_| Error::Config)?;
    if table.get("schema").and_then(toml::Value::as_integer) != Some(1) {
        return Err(Error::Config);
    }
    let mut scope = serde_json::json!({});
    if let Some(name) = table
        .get("package")
        .and_then(|v| v.get("name"))
        .and_then(toml::Value::as_str)
    {
        scope["name"] = name.into();
    }
    for key in ["imports", "exports"] {
        if let Some(value) = table.get(key) {
            scope[key] = serde_json::to_value(value).map_err(|_| Error::Config)?;
        }
    }
    validate(scope.get("exports"), scope.get("imports"))?;
    Ok(scope)
}

impl PackageJson {
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let value: Value = serde_json::from_slice(strip_bom(bytes)).map_err(|_| Error::Config)?;
        Self::from_value(&value)
    }
    pub fn from_value(value: &Value) -> Result<Self> {
        let obj = value.as_object().ok_or(Error::Config)?;
        let string = |k: &str| value[k].as_str().map(str::to_owned);
        let exports = obj.get("exports");
        let mut imports = obj.get("imports").cloned();
        // Other runtimes also use this field for bare specifiers. Only private
        // keys participate in Node resolution, including wildcard matching.
        if let Some(Value::Object(map)) = &mut imports {
            map.retain(|key, _| key.starts_with('#'));
        }
        validate(exports, imports.as_ref())?;
        // Workspace declarations are optional package-manager metadata.
        let ws = &value["workspaces"];
        let workspaces = ws
            .get("packages")
            .unwrap_or(ws)
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .map(|v| v.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            });
        Ok(Self {
            name: string("name"),
            version: string("version"),
            main: string("main"),
            package_type: match value["type"].as_str() {
                Some("module") => Some(PackageType::Module),
                Some("commonjs") => Some(PackageType::CommonJs),
                _ => None,
            },
            exports: exports.cloned(),
            imports,
            workspaces,
            scripts: value["scripts"].clone(),
            bin: value["bin"].clone(),
            overrides: value["overrides"].clone(),
        })
    }
}
fn valid_import(key: &str) -> bool {
    key.starts_with('#') && key != "#" && !key.starts_with("#/") && !key.contains('\0')
}
pub fn validate(exports: Option<&Value>, imports: Option<&Value>) -> Result<()> {
    if let Some(map) = exports.and_then(Value::as_object) {
        let subpaths = map.keys().filter(|k| k.starts_with('.')).count();
        if subpaths != 0 && subpaths != map.len() {
            return Err(Error::Config);
        }
    }
    if let Some(map) = imports.and_then(Value::as_object) {
        if map.keys().any(|k| !valid_import(k)) {
            return Err(Error::Config);
        }
    }
    Ok(())
}

fn check_path(path: &str) -> Result<()> {
    for segment in path.split('/') {
        let decoded = percent_encoding::percent_decode_str(segment)
            .decode_utf8()
            .map_err(|_| Error::Target)?;
        if decoded.contains(['/', '\\', ':', '\0'])
            || matches!(decoded.as_ref(), "." | "..")
            || decoded.eq_ignore_ascii_case("node_modules")
        {
            return Err(Error::Target);
        }
    }
    Ok(())
}
/// Invert a local target to enumerate possible static routes. All target stars
/// receive the same capture. A file that cannot form a valid request is skipped.
pub fn pattern_key(key: &str, path: &str, file: &str) -> Option<String> {
    let (prefix, suffix) = key.split_once('*')?;
    if suffix.contains('*') {
        return None;
    }
    let (start, _) = path.split_once('*')?;
    let count = path.matches('*').count();
    let len = file.len().checked_sub(path.len() - count)?;
    let capture = file.strip_prefix(start)?.get(..len / count)?;
    if capture.contains('*') || path.replace('*', capture) != file {
        return None;
    }
    check_path(capture).ok()?;
    check_path(file).ok()?;
    let candidate = format!("{prefix}{capture}{suffix}");
    if key.starts_with('#') && !valid_import(&candidate) {
        return None;
    }
    Some(candidate)
}

fn target(value: &str, private: bool) -> Result<Target> {
    if let Some(path) = value.strip_prefix("./") {
        if path.starts_with('/') {
            return Err(Error::Target);
        }
        check_path(path)?;
        Ok(Target::Local(path.into()))
    } else if private && !value.is_empty() && !value.starts_with(['/', '#', '.']) {
        check_path(value.strip_prefix("node:").unwrap_or(value))?;
        Ok(Target::External(value.into()))
    } else {
        Err(Error::Target)
    }
}

// An unmatched condition allows the next condition. A null result stops it.
enum Selection {
    Miss,
    Blocked,
    Hit(Target),
}
fn select(v: &Value, conditions: &[&str], star: Option<&str>, private: bool) -> Result<Selection> {
    match v {
        Value::Null => Ok(Selection::Blocked),
        Value::String(path) => {
            let path = match star {
                Some(s) => {
                    check_path(s)?;
                    path.replace('*', s)
                }
                None => path.clone(),
            };
            target(&path, private).map(Selection::Hit)
        }
        Value::Array(items) => {
            let mut last = Ok(if items.is_empty() {
                Selection::Blocked
            } else {
                Selection::Miss
            });
            for item in items {
                match select(item, conditions, star, private) {
                    Ok(Selection::Miss) => continue,
                    Err(Error::Target) => last = Err(Error::Target),
                    Ok(Selection::Blocked) => {
                        if last.is_ok() {
                            last = Ok(Selection::Blocked);
                        }
                    }
                    x => return x,
                }
            }
            last
        }
        Value::Object(map) => {
            if map.keys().any(|k| {
                k.parse::<u32>()
                    .is_ok_and(|n| n != u32::MAX && n.to_string() == *k)
            }) {
                return Err(Error::Config);
            }
            for (k, v) in map {
                if k == "default" || conditions.contains(&k.as_str()) {
                    match select(v, conditions, star, private)? {
                        Selection::Miss => continue,
                        other => return Ok(other),
                    }
                }
            }
            Ok(Selection::Miss)
        }
        _ => Err(Error::Target),
    }
}
fn mapping<'a>(v: &'a Value, key: &'a str, private: bool) -> Result<(&'a Value, Option<&'a str>)> {
    let missing = if private {
        Error::Undefined
    } else {
        Error::NotExported
    };
    if private
        || v.as_object()
            .is_some_and(|m| m.keys().any(|k| k.starts_with('.')))
    {
        let map = v.as_object().ok_or(missing)?;
        if let Some(value) = map
            .get(key)
            .filter(|_| !key.contains('*') && !key.ends_with('/'))
        {
            Ok((value, None))
        } else {
            let (_, value, star) = map
                .iter()
                .filter_map(|(pattern, value)| {
                    let (prefix, suffix) = pattern.split_once('*')?;
                    if suffix.contains('*') {
                        return None;
                    }
                    let star = key.strip_prefix(prefix)?.strip_suffix(suffix)?;
                    Some(((prefix.len(), suffix.len()), value, star))
                })
                .max_by_key(|x| x.0)
                .ok_or(missing)?;
            Ok((value, Some(star)))
        }
    } else if key == "." {
        Ok((v, None))
    } else {
        Err(missing)
    }
}

/// Enumerate potential local files without assuming the conditions of a future
/// process. Only the selected key participates, including wildcard exclusions.
pub fn local_targets(map: &Value, key: &str, private: bool) -> Result<Vec<String>> {
    fn visit(v: &Value, star: Option<&str>, private: bool, out: &mut Vec<String>) {
        match v {
            Value::Array(a) => a.iter().for_each(|v| visit(v, star, private, out)),
            Value::Object(m) => m.values().for_each(|v| visit(v, star, private, out)),
            Value::String(_) => {
                // Invalid fallback arms have no file and are checked at load time.
                if let Ok(Selection::Hit(Target::Local(path))) = select(v, &[], star, private) {
                    out.push(path);
                }
            }
            _ => {}
        }
    }
    if private && !valid_import(key) {
        return Err(Error::Specifier);
    }
    let mut files = Vec::new();
    match mapping(map, key, private) {
        Ok((v, star)) => visit(v, star, private, &mut files),
        Err(Error::Undefined | Error::NotExported) => {}
        Err(err) => return Err(err),
    }
    Ok(files)
}
fn resolve(v: &Value, key: &str, conditions: &[&str], private: bool) -> Result<Target> {
    let missing = if private {
        Error::Undefined
    } else {
        Error::NotExported
    };
    let (value, star) = mapping(v, key, private)?;
    let selected = select(value, conditions, star, private)?;
    match selected {
        Selection::Hit(t) => Ok(t),
        _ => Err(missing),
    }
}
pub fn resolve_exports(exports: &Value, subpath: &str, conditions: &[&str]) -> Result<String> {
    validate(Some(exports), None)?;
    match resolve(exports, subpath, conditions, false)? {
        Target::Local(path) => Ok(path),
        Target::External(_) => Err(Error::Target),
    }
}
pub fn resolve_imports(imports: &Value, key: &str, conditions: &[&str]) -> Result<Target> {
    if !valid_import(key) {
        return Err(Error::Specifier);
    }
    validate(None, Some(imports))?;
    resolve(imports, key, conditions, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn ordered_and_blocked() {
        let e = json!({".":{"z":"./first","default":"./second","a":"./third"},"./*":"./src/*","./private/*":null,"./*bar":"./other/*","./x*bar":"./best/*","./x*r":"./less/*"});
        assert_eq!(resolve_exports(&e, ".", &["a", "z"]).unwrap(), "first");
        assert_eq!(
            resolve_exports(&e, "./private/x", &[]),
            Err(Error::NotExported)
        );
        assert_eq!(resolve_exports(&e, "./xyzbar", &[]).unwrap(), "best/yz");
        for pattern in ["./abc*bc", "./a**c"] {
            assert_eq!(
                resolve_exports(&json!({(pattern):"./*"}), "./abc", &[]),
                Err(Error::NotExported)
            );
        }
    }
    #[test]
    fn npm_imports_only_resolve_private_keys() {
        let value = json!({"imports": {
            "fs": {"bare": "./empty.js", "default": "fs"},
            "*": "./other.js",
            "#local": "./local.js"
        }});
        let package = PackageJson::from_value(&value).unwrap();
        let imports = package.imports.unwrap();
        assert_eq!(
            resolve_imports(&imports, "#local", &[]),
            Ok(Target::Local("local.js".into()))
        );
        assert_eq!(
            resolve_imports(&imports, "#unknown", &[]),
            Err(Error::Undefined)
        );
        assert_eq!(resolve_imports(&imports, "fs", &[]), Err(Error::Specifier));
        assert_eq!(validate(None, value.get("imports")), Err(Error::Config));
    }

    #[test]
    fn optional_workspace_metadata() {
        for ws in [Value::Null, json!({"nohoist":["**/a"]})] {
            assert_eq!(
                PackageJson::from_value(&json!({"workspaces":ws}))
                    .unwrap()
                    .workspaces,
                None
            );
        }
    }

    #[test]
    fn array_miss_continues_outer_conditions() {
        let e = json!({"node":[{"browser":"./web.js"}],"default":"./other.js"});
        assert_eq!(resolve_exports(&e, ".", &["node"]).unwrap(), "other.js");
        for blocked in [json!([]), json!([null,{"browser":"./web.js"}])] {
            let e = json!({"node":blocked,"default":"./other.js"});
            assert_eq!(resolve_exports(&e, ".", &["node"]), Err(Error::NotExported));
        }
    }

    #[test]
    fn validate_capture_even_when_target_changes_or_discards_it() {
        for capture in [
            "..",
            ".",
            "%2E.",
            "%6eode_modules",
            "a/Node%5fModules/x",
            "a%2fb",
            "%5C",
        ] {
            for target in ["./*js", "./fixed.js"] {
                assert_eq!(
                    resolve_exports(&json!({"./*":target}), &format!("./{capture}"), &[]),
                    Err(Error::Target)
                );
                assert_eq!(
                    resolve_imports(&json!({"#*":target}), &format!("#{capture}"), &[]),
                    Err(Error::Target)
                );
            }
        }
        assert_eq!(
            resolve_exports(&json!("./%6Eode_modules/a"), ".", &[]),
            Err(Error::Target)
        );
    }

    #[test]
    fn invalid_target_survives_null_fallback() {
        let bad = json!(["../bad", null]);
        assert_eq!(resolve_exports(&bad, ".", &[]), Err(Error::Target));
        assert_eq!(
            resolve_imports(&json!({"#a":bad}), "#a", &[]),
            Err(Error::Target)
        );
        assert_eq!(
            resolve_exports(&json!(["../bad", null, "./good"]), ".", &[]).unwrap(),
            "good"
        );
        for key in ["#", "#/x"] {
            assert_eq!(resolve_imports(&json!({}), key, &[]), Err(Error::Specifier));
            assert_eq!(
                validate(None, Some(&json!({(key):"./x"}))),
                Err(Error::Config)
            );
        }
    }
    #[test]
    fn targets() {
        for x in ["..", ".", "%2E.", "a%2Fb", "a%5cb", "a\\b", "node_modules"] {
            assert_eq!(
                resolve_exports(&json!({"./*":"./lib/*/a"}), &format!("./{x}"), &[]),
                Err(Error::Target)
            );
        }
        let i = json!({"#*":[{"x":"./bad"},"../bad",null,"pkg/*"],"#fs":"node:fs"});
        assert_eq!(
            resolve_imports(&i, "#test", &[]),
            Ok(Target::External("pkg/test".into()))
        );
        assert_eq!(
            resolve_imports(&i, "#fs", &[]),
            Ok(Target::External("node:fs".into()))
        );
        assert_eq!(
            resolve_exports(&json!(["../bad", false]), ".", &[]),
            Err(Error::Target)
        );
        for v in [
            json!({"exports":{".":null,"node":null}}),
            json!({"imports":{"#/x":null}}),
        ] {
            assert_eq!(PackageJson::from_value(&v).unwrap_err(), Error::Config);
        }
    }
}
