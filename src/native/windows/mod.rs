//! Native Windows operations used by the system adapters.
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod child;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod child_pipe;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod console;
#[cfg(feature = "node")]
pub(super) mod constants;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod dns;
pub(super) mod errno;
#[cfg(feature = "std-api")]
pub(super) mod file;
#[cfg(feature = "std-api")]
pub(super) mod metrics;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod net;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod pipe;
#[cfg(feature = "std-api")]
pub(super) mod remove;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(super) mod socket_transfer;
#[cfg(all(feature = "node", feature = "async-io"))]
mod wait;
