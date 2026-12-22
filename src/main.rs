mod batch;
mod cli;
mod commands;
mod executable;
use nanojs::njc;
#[cfg(all(feature = "node", target_os = "linux", target_env = "gnu"))]
mod process_title;
mod repl;

fn main() {
    #[cfg(feature = "async-io")]
    if std::env::var_os("BLOCKING_MAX_THREADS").is_none() {
        // Match Node's default I/O pool without reserving hundreds of stacks.
        blocking::set_max_blocking_threads(std::num::NonZeroUsize::new(4).unwrap());
    }
    #[cfg(all(unix, feature = "node"))]
    // File writes must surface EFBIG instead of terminating the process.
    unsafe {
        libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
    }
    let code = commands::run().unwrap_or_else(|message| {
        eprintln!("nanojs: {message}");
        1
    });
    std::process::exit(code);
}
