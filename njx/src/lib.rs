//! njx (nanojs box) prepares immutable package graphs for nanojs.
mod app;
mod archive;
mod artifact;
mod bins;
mod bundle;
mod cache;
mod cli;
mod commands;
mod compiler;
mod distribution;
mod exports;
mod files;
mod graph;
mod install;
mod lockfile;
mod manifest;
mod model;
mod pack;
mod progress;
mod project;
mod provenance;
mod registry;
mod resolve;
mod setup;
mod source;
mod spec;
mod startup;
mod sync;
mod toolchain;
mod transport;
mod update;
mod util;
mod verification;
mod version;
mod workspace;

type Map = std::collections::BTreeMap<String, String>;

/// Parse and execute an njx command.
pub fn run() -> anyhow::Result<()> {
    commands::execute(cli::parse())
}
