//! File URL conversion shared by `node:module` and ESM `import.meta.url`.
//!
//! These helpers intentionally delegate encoding and decoding to the `url`
//! crate. Only the platform boundaries Node also enforces (empty host,
//! encoded separators, NUL bytes, UTF-8) are added on top.

use std::path::{Path, PathBuf};

use url::Url;

/// A file URL that cannot be represented as a local path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileUrlError {
    InvalidUrl,
    NotFile,
    Host,
    EncodedSeparator,
    InvalidPath,
    Nul,
    NonUtf8,
}

impl FileUrlError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidUrl | Self::Nul => "ERR_INVALID_ARG_VALUE",
            Self::NotFile => "ERR_INVALID_ARG_TYPE",
            Self::Host => "ERR_INVALID_FILE_URL_HOST",
            Self::EncodedSeparator | Self::InvalidPath | Self::NonUtf8 => {
                "ERR_INVALID_FILE_URL_PATH"
            }
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::InvalidUrl => "filename must be a valid file URL string",
            Self::NotFile => "filename must be a file URL",
            Self::Host => "file URL host must be empty on POSIX",
            Self::EncodedSeparator => {
                "file URL path must not include encoded '/' or '\\' characters"
            }
            Self::InvalidPath => "file URL path is not a valid local path",
            Self::Nul => "filename must not contain null bytes",
            Self::NonUtf8 => "file URL path must be valid UTF-8",
        }
    }
}

/// Convert an absolute local path to its percent-encoded `file:` URL.
pub fn from_file_path(path: &Path) -> Result<String, FileUrlError> {
    Url::from_file_path(path)
        .map(Url::into)
        .map_err(|()| FileUrlError::InvalidPath)
}

/// Convert a `file:` URL string to an absolute local path.
pub fn to_file_path(href: &str) -> Result<PathBuf, FileUrlError> {
    let url = Url::parse(href).map_err(|_| FileUrlError::InvalidUrl)?;
    if url.scheme() != "file" {
        return Err(FileUrlError::NotFile);
    }
    if !cfg!(windows) && url.host_str().is_some() {
        return Err(FileUrlError::Host);
    }
    if has_encoded_separator(url.path()) {
        return Err(FileUrlError::EncodedSeparator);
    }
    let path = url.to_file_path().map_err(|()| FileUrlError::InvalidPath)?;
    if !path.is_absolute() {
        return Err(FileUrlError::InvalidPath);
    }
    if path.to_string_lossy().contains('\0') {
        return Err(FileUrlError::Nul);
    }
    if path.to_str().is_none() {
        return Err(FileUrlError::NonUtf8);
    }
    Ok(path)
}

fn has_encoded_separator(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.windows(3).any(|window| {
        (window[0] == b'%'
            && window[1].eq_ignore_ascii_case(&b'2')
            && window[2].eq_ignore_ascii_case(&b'f'))
            || (window[0] == b'%'
                && window[1].eq_ignore_ascii_case(&b'5')
                && window[2].eq_ignore_ascii_case(&b'c'))
    })
}
