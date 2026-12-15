//! Canonical private specifiers shared by the build host and target.
pub const INTERNAL: &str = "njs:internal/";
pub const NATIVE: &str = "njs:native/";

pub fn resolve(base: &str, name: &str) -> Option<String> {
    let path = base.strip_prefix(INTERNAL)?;
    if name.starts_with(NATIVE) {
        return Some(name.into());
    }
    if !name.starts_with("./") && !name.starts_with("../") {
        return None;
    }
    let mut parts: Vec<_> = path.split('/').collect();
    parts.pop();
    for part in name.split('/') {
        match part {
            "." | "" => (),
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(format!("{INTERNAL}{}", parts.join("/")))
}
