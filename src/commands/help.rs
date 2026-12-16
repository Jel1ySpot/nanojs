use super::{Cli, CommandFactory};

pub(super) fn completion() {
    let command = Cli::command();
    let mut flags = vec!["--help".to_owned(), "-h".to_owned()];
    for arg in command.get_arguments().filter(|arg| !arg.is_hide_set()) {
        if let Some(long) = arg.get_long() {
            flags.push(format!("--{long}"));
        }
        if let Some(short) = arg.get_short() {
            flags.push(format!("-{short}"));
        }
    }
    println!(
        r#"_node_complete() {{
  local cur_word options
  cur_word="${{COMP_WORDS[COMP_CWORD]}}"
  if [[ "${{cur_word}}" == -* ]] ; then
    COMPREPLY=( $(compgen -W '{}' -- "${{cur_word}}") )
    return 0
  else
    COMPREPLY=( $(compgen -f "${{cur_word}}") )
    return 0
  fi
}}
complete -o filenames -o nospace -o bashdefault -F _node_complete node node_g nanojs"#,
        flags.join(" ")
    );
}

#[cfg(feature = "node")]
pub(super) fn print(text: &str) {
    use std::{
        env,
        io::{self, IsTerminal},
    };
    const URL: &str = "https://jel1yspot.github.io/nanojs/docs/runtime/";
    let color = match env::var("FORCE_COLOR").as_deref() {
        Ok("0" | "false") => false,
        Ok(_) => true,
        Err(_) => {
            io::stdout().is_terminal()
                && env::var_os("NO_COLOR").is_none()
                && env::var_os("NODE_DISABLE_COLORS").is_none()
        }
    };
    let plain=format!("{}\n\nEnvironment:\n  NODE_OPTIONS     Additional Node startup options\n  NODE_PATH        CommonJS package search directories\n\nDocumentation: {URL}\n",text.trim_end());
    if !color {
        print!("{plain}");
        return;
    }
    let mut output = String::with_capacity(plain.len());
    for line in plain.split_inclusive('\n') {
        if !line.starts_with(' ') && line.trim_end().ends_with(':') {
            output.push_str("\x1b[1m");
            output.push_str(line.trim_end());
            output.push_str("\x1b[0m\n");
            continue;
        }
        for token in line.split_inclusive(char::is_whitespace) {
            let word = token.trim_end();
            let suffix = &token[word.len()..];
            let style = if word.starts_with('-') {
                "\x1b[32m"
            } else if word.starts_with("NODE_") {
                "\x1b[35m"
            } else if word == URL {
                "\x1b[34m\x1b[4m"
            } else {
                ""
            };
            output.push_str(style);
            output.push_str(word);
            if !style.is_empty() {
                output.push_str("\x1b[0m");
            }
            output.push_str(suffix);
        }
    }
    print!("{output}");
}
