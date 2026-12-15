//! nanojs: a compact QuickJS runtime with an async-io driven event loop.
//!
//! The public surface is intentionally small; most behavior lives behind the
//! CLI. Library users mainly need [`Engine`] and [`EngineOptions`].

pub mod builtins;
#[path = "engine/cjs_exports.rs"]
pub mod cjs_exports;
pub mod engine;
pub mod info;
#[cfg(any(feature = "std-api", feature = "winter-tc"))]
pub mod native;
#[cfg(feature = "node")]
pub mod node_url;
pub mod signatures;

pub use engine::{Engine, EngineError, EngineOptions, Format, RunOutcome};
