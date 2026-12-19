//! Legacy directory entry resolution shared by archive indexing and lookup.
use crate::{Error, Result};

pub const EXTENSIONS: &[&str] = &[".js", ".json", ".node", ".cjs"];

pub fn with_extensions<T>(stem: &str, file: impl Fn(&str) -> Option<T>) -> Option<T> {
    EXTENSIONS
        .iter()
        .find_map(|ext| file(&format!("{stem}{ext}")))
}

fn index(dir: &str) -> String {
    if dir.is_empty() {
        "index".to_owned()
    } else {
        format!("{dir}/index")
    }
}

/// Both loaders use legacy main resolution for bare packages. Callers decide
/// whether directory fallback is allowed for other requests.
pub fn entry<T>(
    dir: &str,
    main: Option<&str>,
    file: impl Fn(&str) -> Option<T>,
) -> Result<Option<T>> {
    if let Some(main) = main.filter(|s| !s.is_empty()) {
        if main.starts_with('/') || main.contains(['\\', ':', '\0']) {
            return Err(Error::Target);
        }
        let mut parts: Vec<_> = dir.split('/').filter(|s| !s.is_empty()).collect();
        for part in main.split('/') {
            match part {
                "." | "" => {}
                ".." => {
                    parts.pop().ok_or(Error::Target)?;
                }
                name => parts.push(name),
            }
        }
        let path = parts.join("/");
        if !path.is_empty() && !matches!(main.rsplit('/').next(), Some("" | "." | "..")) {
            if let Some(found) = file(&path).or_else(|| with_extensions(&path, &file)) {
                return Ok(Some(found));
            }
        }
        if let Some(found) = with_extensions(&index(&path), &file) {
            return Ok(Some(found));
        }
    }
    Ok(with_extensions(&index(dir), file))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_directory_entries() {
        let file = |p: &str| {
            [
                "index.js",
                "lib.js",
                "lib/index.js",
                "lib/file.js",
                "only.mjs",
            ]
            .contains(&p)
            .then(|| p.to_owned())
        };
        for (main, expected) in [
            (".", "index.js"),
            ("./", "index.js"),
            ("lib", "lib.js"),
            ("lib/", "lib/index.js"),
            ("./lib/file", "lib/file.js"),
            ("only", "index.js"),
            ("only.mjs", "only.mjs"),
        ] {
            assert_eq!(
                entry("", Some(main), file).unwrap().as_deref(),
                Some(expected)
            );
        }
        assert_eq!(
            entry("lib", Some("../"), file).unwrap().as_deref(),
            Some("index.js")
        );
        assert_eq!(entry("", Some("../"), file), Err(Error::Target));
    }
}
