mod batch;
mod cli;
mod commands;
mod executable;
mod njc;
mod repl;

fn main() {
    let code = commands::run().unwrap_or_else(|message| {
        eprintln!("nanojs: {message}");
        1
    });
    std::process::exit(code);
}
