//! Command syntax and validation, independent of the filesystem and runtime.
use clap::{ArgAction, Args, Parser, Subcommand, ValueEnum};
use nanojs::Format;
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "nanojs",
    version,
    about = "A compact QuickJS runtime",
    args_conflicts_with_subcommands = true,
    disable_version_flag = true,
    propagate_version = true,
    after_help = "Formats:\n  .mjs       ES module\n  .js        Detect CommonJS or ES module\n  .cjs       CommonJS\n  .njc       Trusted QuickJS bytecode (signatures unverified)\n\nUse njx sync for locked packages. Trust the entry and its dependency archives."
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
    #[command(flatten)]
    pub run: Run,
    /// Print version.
    #[arg(short = 'V', visible_short_alias = 'v', long, action = ArgAction::Version, global = true)]
    version: (),
    /// Print compiler metadata for njx.
    #[arg(long, global = true, hide = true)]
    pub compiler_info: bool,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Execute a script, read stdin or start an interactive session.
    Run(Run),
    /// Compile JavaScript to a trusted NJC bytecode file.
    Compile(Compile),
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ModuleFormat {
    Auto,
    #[value(alias = "module")]
    Esm,
    #[value(alias = "commonjs")]
    Cjs,
}

impl ModuleFormat {
    pub fn explicit(self) -> Option<Format> {
        match self {
            Self::Auto => None,
            Self::Esm => Some(Format::Esm),
            Self::Cjs => Some(Format::Cjs),
        }
    }
}

#[derive(Args, Debug)]
pub struct Run {
    #[command(flatten)]
    pub startup: Startup,
    /// Script or '-' for stdin, followed by script arguments. Omit for stdin or a TTY prompt.
    #[arg(num_args = 1.., trailing_var_arg = true, value_name = "ENTRY")]
    pub argv: Vec<PathBuf>,
    /// Override the source format.
    #[arg(long, visible_alias = "input-type", help_heading = "Execution")]
    pub format: Option<ModuleFormat>,
    /// Load a locked dependency index from DIR.
    #[arg(long, value_name = "DIR", help_heading = "Execution")]
    pub deps_dir: Option<PathBuf>,
    /// Set the original filename for source read from '-'.
    #[arg(long, value_name = "PATH", help_heading = "Execution")]
    pub entry_path: Option<PathBuf>,
    /// Evaluate inline JavaScript (CommonJS by default).
    #[arg(short, long, value_name = "SOURCE", num_args = 1.., allow_hyphen_values = true, conflicts_with = "print", help_heading = "Execution")]
    pub eval: Vec<String>,
    /// Evaluate an expression and print the result.
    #[arg(short, long, value_name = "EXPR", num_args = 1.., allow_hyphen_values = true, help_heading = "Execution")]
    pub print: Vec<String>,
    /// Run JavaScript test files or discover tests in directories (default current directory).
    #[cfg(feature = "node")]
    #[arg(long, conflicts_with_all = ["eval", "print", "entry_path"], help_heading = "Testing")]
    pub test: bool,
    /// Update node:test snapshots.
    #[arg(long, help_heading = "Testing")]
    pub test_update_snapshots: bool,
}

#[derive(Args, Debug)]
pub struct Startup {
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub inline_builtins: bool,
    /// Start the interactive prompt even with piped input.
    #[arg(short, long, conflicts_with_all = ["argv", "eval", "print"])]
    pub interactive: bool,
    /// Parse the entry without running it.
    #[arg(short, long, conflicts_with_all = ["interactive", "eval", "print"])]
    pub check: bool,
    /// Load a CommonJS module before the entry.
    #[cfg(feature = "node")]
    #[arg(short, long, value_name = "MODULE")]
    pub require: Vec<String>,
    /// Import an ES module after CommonJS preloads.
    #[cfg(feature = "node")]
    #[arg(long, value_name = "MODULE")]
    pub import: Vec<String>,
    /// Suppress default warning output.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_warnings: bool,
    /// Select how to report unhandled promise rejections.
    #[cfg(feature = "node")]
    #[arg(long, value_parser = ["throw", "strict", "warn", "warn-with-error-code", "none"])]
    pub unhandled_rejections: Option<String>,
    /// Collect source maps when loading CommonJS modules.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub enable_source_maps: bool,
    /// Abort instead of exiting on an uncaught exception.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub abort_on_uncaught_exception: bool,
    /// Request VM module support (already enabled in Node builds).
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_vm_modules: bool,
    /// Enable the experimental stream/iter module.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_stream_iter: bool,
}

impl Startup {
    pub fn configure(&self, engine: nanojs::Engine) -> Result<nanojs::Engine, String> {
        #[cfg(feature = "node")]
        let engine = engine.with_startup(nanojs::engine::Startup {
            require: self.require.clone(),
            import: self.import.clone(),
            no_warnings: self.no_warnings,
            enable_source_maps: self.enable_source_maps,
            abort_on_uncaught_exception: self.abort_on_uncaught_exception,
            unhandled_rejections: self.unhandled_rejections.clone(),
            stream_iter: self.experimental_stream_iter,
            vm_modules: self.experimental_vm_modules,
            inline_builtins: self.inline_builtins,
        })?;
        Ok(engine)
    }
}

impl Run {
    pub fn validate(&self) -> Result<(), String> {
        #[cfg(feature = "node")]
        if self.test && (self.startup.check || self.startup.interactive) {
            return Err("--test conflicts with --check and --interactive".into());
        }
        if self.entry_path.is_some() && !self.argv.first().is_some_and(|p| p.as_os_str() == "-") {
            return Err("--entry-path requires '-' as the entry".into());
        }
        if (!self.eval.is_empty() || !self.print.is_empty()) && !self.argv.is_empty() {
            return Err("inline evaluation cannot take an entry file".into());
        }
        Ok(())
    }
}

#[derive(Args, Debug)]
pub struct Compile {
    /// JavaScript source file.
    #[arg(required_unless_present = "stdio")]
    pub source: Option<PathBuf>,
    /// Write bytecode to FILE (default source with .njc extension).
    #[arg(short, long, value_name = "FILE")]
    pub output: Option<PathBuf>,
    /// Override the source format.
    #[arg(long)]
    pub format: Option<ModuleFormat>,
    /// Serve framed compiler requests over standard input and output.
    #[arg(long, exclusive = true)]
    pub stdio: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argument_boundaries() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
        let cli = Cli::try_parse_from(["nanojs", "app.js", "--help", "--", "-v"]).unwrap();
        assert_eq!(
            cli.run.argv,
            ["app.js", "--help", "--", "-v"].map(PathBuf::from)
        );
        let cli = Cli::try_parse_from(["nanojs", "-p", "-1", "--version"]).unwrap();
        assert_eq!(cli.run.print, ["-1", "--version"]);
        let cli = Cli::try_parse_from(["nanojs", "--entry-path", "a.ts", "-", "--help"]).unwrap();
        cli.run.validate().unwrap();
        assert_eq!(cli.run.argv, ["-", "--help"].map(PathBuf::from));
        let cli = Cli::try_parse_from(["nanojs", "run", "app.njc", "--help"]).unwrap();
        let Some(Command::Run(run)) = cli.command else {
            panic!()
        };
        assert_eq!(run.argv, ["app.njc", "--help"].map(PathBuf::from));
        Cli::try_parse_from(["nanojs", "compile", "--stdio"]).unwrap();
        assert!(Cli::try_parse_from(["nanojs", "compile", "--stdio", "x.js"]).is_err());
    }

    #[test]
    fn help_and_version() {
        use clap::error::ErrorKind;
        for flag in ["-v", "-V", "--version"] {
            assert_eq!(
                Cli::try_parse_from(["nanojs", flag]).unwrap_err().kind(),
                ErrorKind::DisplayVersion
            );
        }
        for cmd in ["run", "compile"] {
            assert_eq!(
                Cli::try_parse_from(["nanojs", cmd, "--help"])
                    .unwrap_err()
                    .kind(),
                ErrorKind::DisplayHelp
            );
        }
    }
}
