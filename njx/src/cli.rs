//! Command syntax and validation. No project or toolchain access during parsing.
use crate::toolchain::{Profile, Tool};
use clap::{Args, Parser, Subcommand};
use std::{env, path::PathBuf};

#[derive(Parser, Debug)]
#[command(
    name = "njx",
    version,
    about = "nanojs box — manage packages and build standalone applications"
)]
pub enum Cli {
    /// Create a nano.toml manifest.
    Init,
    /// Install local tool links and configure the shell PATH.
    Setup,
    /// Add dependencies to the project manifest and synchronize.
    Add {
        #[arg(long, short = 'D')]
        dev: bool,
        #[arg(long, visible_alias = "as", value_name = "NAME")]
        alias: Option<String>,
        #[arg(required = true, value_name = "SOURCE")]
        sources: Vec<String>,
    },
    /// Remove dependencies and synchronize.
    Remove {
        #[arg(required = true)]
        names: Vec<String>,
    },
    /// Resolve, lock and compile project dependencies.
    Sync(SyncOptions),
    /// Update all dependencies or one package within manifest constraints and write nano.lock.
    Update {
        package: Option<String>,
        /// Skip the minimum release age check.
        #[arg(long)]
        no_cooldown: bool,
    },
    /// Write a project or inline script lockfile.
    Lock {
        script: Option<PathBuf>,
        #[command(flatten)]
        options: SyncOptions,
    },
    /// Move an inline manifest into nano.toml.
    Eject {
        script: PathBuf,
        #[command(flatten)]
        options: SyncOptions,
    },
    /// Run a script with its locked dependencies.
    Run(Invocation),
    /// Run a project task.
    Task {
        /// Run the task in a named workspace member.
        #[arg(long, conflicts_with = "workspaces")]
        workspace: Option<String>,
        /// Run the task in dependency order across all members.
        #[arg(long)]
        workspaces: bool,
        #[arg(long, conflicts_with = "argv")]
        list: bool,
        #[command(flatten)]
        invocation: TaskInvocation,
    },
    /// Run a project or dependency command.
    Bin(Invocation),
    /// Install commands from a package or the current project (.).
    Install {
        /// Upgrade a package's installed commands, or njx itself.
        #[arg(short = 'U', long, conflicts_with = "frozen")]
        upgrade: bool,
        /// Explicitly download a verified host binary archive from a Git release.
        #[arg(long)]
        prebuilt: bool,
        package: String,
        #[command(flatten)]
        options: SyncOptions,
    },
    /// Run nanojs --test using project defaults.
    Test {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Type-check with tsgo --noEmit.
    Check {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Build a standalone executable.
    Build(Build),
    /// Package a release and its metadata.
    Pack,
    /// Stage GitHub release assets locally.
    Release {
        #[arg(long, default_value = "target/njx-release")]
        out_dir: PathBuf,
        /// Build only this runner's binary archive for a release matrix.
        #[arg(long, conflicts_with = "archives")]
        binary_only: bool,
        /// Collect binary archives built on other runners.
        #[arg(long)]
        archives: Option<PathBuf>,
    },
    /// Manage cached tools and runtimes.
    #[command(subcommand)]
    Toolchain(Toolchain),
    /// Verify an artifact against a Sigstore bundle.
    Verify {
        file: PathBuf,
        bundle: PathBuf,
        repo: String,
        commit: String,
        workflow: String,
    },
}

#[derive(Debug, Args)]
pub struct Invocation {
    // Start trailing mode at the entry itself, so even --help directly
    // following a script or command belongs to the child.
    /// Entry file or command name followed by arguments passed through unchanged.
    #[arg(required = true, num_args = 1.., trailing_var_arg = true, value_name = "ENTRY")]
    argv: Vec<String>,
}

#[derive(Debug, Args)]
pub struct TaskInvocation {
    #[arg(required_unless_present="list", num_args=1..,trailing_var_arg=true,value_name="TASK")]
    pub argv: Vec<String>,
}

impl Invocation {
    pub fn name(&self) -> &str {
        &self.argv[0]
    }
    pub fn args(&self) -> &[String] {
        &self.argv[1..]
    }
}

#[derive(Debug, Args, Clone, Default)]
pub struct SyncOptions {
    /// Require an existing, matching lockfile.
    #[arg(long)]
    pub frozen: bool,
    /// Skip the minimum release age check.
    #[arg(long)]
    pub no_cooldown: bool,
}

#[derive(Debug, Args)]
pub struct Build {
    pub file: PathBuf,
    /// Output path. Defaults to the entry path without its extension.
    #[arg(short, long)]
    pub output: Option<PathBuf>,
    /// Bundle dependencies with esbuild.
    #[arg(long)]
    pub bundle: bool,
    /// Include matching files as disk assets. May be repeated.
    #[arg(long, value_name = "GLOB", value_parser = glob::Pattern::new)]
    pub include: Vec<glob::Pattern>,
    /// Build the runtime from source with this feature profile.
    #[arg(long, value_enum)]
    pub profile: Option<Profile>,
    /// Target triple of the host runtime.
    #[arg(long, value_parser = [env!("NJX_TARGET")])]
    pub target: Option<String>,
    #[command(flatten)]
    pub options: SyncOptions,
}

#[derive(Debug, Subcommand)]
pub enum Toolchain {
    /// List cached toolchains.
    List,
    /// Install nanojs[@TAG], esbuild or tsgo.
    Install {
        #[arg(required = true, value_name = "TOOL")]
        tools: Vec<Tool>,
    },
}

pub fn parse() -> Cli {
    let mut args: Vec<_> = env::args_os().collect();
    // A shebang invokes njx with the script path as the first argument.
    match args.get(1) {
        None => args.push("--help".into()),
        Some(file) if std::path::Path::new(file).is_file() => {
            use clap::CommandFactory;
            let name = file.to_string_lossy();
            if !name.starts_with('-') && Cli::command().find_subcommand(name.as_ref()).is_none() {
                args.insert(1, "run".into());
            }
        }
        _ => {}
    }
    Cli::parse_from(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::{error::ErrorKind, CommandFactory};

    #[test]
    fn command_schema() {
        Cli::command().debug_assert();
        for args in [
            &["sync", "--unknown"][..],
            &["init", "extra"],
            &["install", "--upgrade", "--frozen", "pkg"],
            &["install", "-U"],
            &["update", "one", "two"],
            &["update", "--frozen"],
            &["build", "--profile", "unknown", "main.ts"],
            &["build", "main.ts", "-o"],
            &["toolchain", "install"],
            &["toolchain", "install", "esbuild", "unknown"],
            &["add", "--dev"],
            &["verify", "file"],
        ] {
            assert!(
                Cli::try_parse_from(["njx"].into_iter().chain(args.iter().copied())).is_err(),
                "{args:?}"
            );
        }
        assert_eq!(
            Cli::try_parse_from(["njx", "run", "--help"])
                .unwrap_err()
                .kind(),
            ErrorKind::DisplayHelp
        );
    }

    #[test]
    fn install_upgrade() {
        for flag in ["-U", "--upgrade"] {
            for name in ["njx", "npm:@scope/tool@^1"] {
                let cli = Cli::try_parse_from(["njx", "install", flag, name]).unwrap();
                assert!(
                    matches!(cli, Cli::Install { upgrade: true, package, .. } if package == name)
                );
            }
        }
    }

    #[test]
    fn forward_child_flags() {
        for command in ["run", "task", "bin"] {
            let cli = Cli::try_parse_from([
                "njx",
                command,
                "entry",
                "--help",
                "--frozen",
                "--no-cooldown",
                "two words",
            ])
            .unwrap();
            let call = match cli {
                Cli::Run(call) | Cli::Bin(call) => call,
                Cli::Task { invocation, .. } => Invocation {
                    argv: invocation.argv,
                },
                _ => panic!(),
            };
            assert_eq!(call.name(), "entry");
            assert_eq!(
                call.args(),
                ["--help", "--frozen", "--no-cooldown", "two words"]
            );
        }
        let Cli::Check { args } =
            Cli::try_parse_from(["njx", "check", "--strict", "main.ts"]).unwrap()
        else {
            panic!()
        };
        assert_eq!(args, ["--strict", "main.ts"]);
    }

    #[test]
    fn build_flags_and_aliases() {
        let Cli::Build(build) = Cli::try_parse_from([
            "njx",
            "build",
            "--profile",
            "node-io",
            "--include",
            "a/*",
            "main.ts",
            "--include",
            "b/*",
            "--bundle",
            "--frozen",
            "--output",
            "app",
        ])
        .unwrap() else {
            panic!()
        };
        assert!(build.options.frozen && build.bundle);
        assert_eq!(build.include.len(), 2);
        assert_eq!(build.output, Some("app".into()));
        let Cli::Add {
            dev,
            alias,
            sources,
        } = Cli::try_parse_from(["njx", "add", "--as", "lib", "--dev", "npm:@org/pkg@^2"]).unwrap()
        else {
            panic!()
        };
        assert!(dev);
        assert_eq!(alias.as_deref(), Some("lib"));
        assert_eq!(sources, ["npm:@org/pkg@^2"]);
    }
}
