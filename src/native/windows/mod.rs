//! Native Windows operations used by the system adapters.
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod console;
#[cfg(feature = "node")]
pub(super) mod constants;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod dns;
pub(super) mod errno;
pub(super) mod file;
pub(super) mod metrics;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod net;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod pipe;
