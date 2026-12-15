//! Minimal terminal prompt. Each expression runs in a fresh engine.
use crate::{cli::Startup, commands::source_entry};
use nanojs::{EngineOptions, Format};
use std::{
    io::{self, Write},
    path::Path,
};

pub fn run(
    program: String,
    format: Format,
    deps: Option<&Path>,
    startup: &Startup,
) -> Result<i32, String> {
    let options = EngineOptions {
        program,
        format,
        entry: "[repl]".into(),
        args: vec![],
    };
    let stdin = io::stdin();
    println!(
        "nanojs {}  Type .help for commands.",
        env!("CARGO_PKG_VERSION")
    );
    loop {
        print!("> ");
        io::stdout().flush().map_err(|e| e.to_string())?;
        let mut line = String::new();
        if stdin.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            println!();
            return Ok(0);
        }
        match line.trim() {
            "" => continue,
            ".exit" => return Ok(0),
            ".help" => println!("Enter one expression per line. Each runs in a fresh context. Use .exit or Ctrl-D to quit."),
            _ => match source_entry(options.clone(), line, deps, true, startup) {
                Ok(0) => {}
                Ok(code) => return Ok(code),
                Err(message) => eprintln!("nanojs: {message}"),
            }
        }
    }
}
