//! One stderr progress line for the lifetime of a dependency sync.
use indicatif::{ProgressBar, ProgressFinish, ProgressStyle};
use std::{cell::OnceCell, env, fmt, time::Duration};

#[derive(Default)]
pub struct Progress {
    bar: OnceCell<ProgressBar>,
    compiled: u64,
}

impl Progress {
    fn bar(&self) -> &ProgressBar {
        // A script without dependencies never starts a spinner.
        self.bar.get_or_init(|| {
            let bar = ProgressBar::new_spinner();
            if bar.is_hidden() || env::var("TERM").is_ok_and(|v| v == "dumb") {
                return ProgressBar::hidden();
            }
            let bar = bar
                .with_finish(ProgressFinish::AndClear)
                .with_style(ProgressStyle::with_template("{spinner:.cyan} {wide_msg}").unwrap());
            bar.enable_steady_tick(Duration::from_millis(100));
            bar
        })
    }

    pub fn package(&self, action: &str, name: &str) {
        let bar = self.bar();
        if !bar.is_hidden() {
            // The package label can come from an untrusted manifest.
            let name = name.replace(char::is_control, "?");
            bar.set_message(format!("{action} {name}"));
        }
    }

    pub fn warn(&self, message: fmt::Arguments<'_>) {
        self.bar().suspend(|| eprintln!("warning: {message}"));
    }

    pub fn start_install(&self, total: usize) {
        // Resolution may run several times. Count only the final graph.
        if total > 0 {
            let bar = self.bar();
            bar.set_length(total as u64);
            bar.set_style(
                ProgressStyle::with_template(
                    "{spinner:.cyan} [{bar:16.cyan/dim}] {pos}/{len} {wide_msg}",
                )
                .unwrap(),
            );
        }
    }

    pub fn compiling(&mut self, name: &str) {
        self.compiled += 1;
        self.package("Compiling", name);
    }

    pub fn installed(&self) {
        let bar = self.bar();
        bar.inc(1);
        if Some(bar.position()) == bar.length() {
            bar.set_message("Finalizing");
        }
    }

    pub fn finish(self) {
        let Some(bar) = self.bar.get().filter(|bar| !bar.is_hidden()) else {
            return;
        };
        bar.finish_and_clear();
        let total = bar.position();
        let noun = if total == 1 { "package" } else { "packages" };
        eprintln!(
            "Synced {total} {noun} ({} cached) in {:.2?}",
            total - self.compiled,
            bar.elapsed()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_graph_stays_quiet() {
        let progress = Progress::default();
        progress.start_install(0);
        assert!(progress.bar.get().is_none());
    }

    #[test]
    fn count_only_completed_packages_in_the_final_graph() {
        let mut progress = Progress {
            bar: OnceCell::from(ProgressBar::hidden()),
            ..Default::default()
        };
        progress.package("Resolving", "dep");
        progress.package("Resolving", "dep");
        progress.start_install(2);
        progress.compiling("dep");
        assert_eq!(progress.bar().position(), 0);
        progress.installed();
        progress.installed();
        assert_eq!(progress.bar().length(), Some(2));
        assert_eq!(progress.bar().position(), 2);
        assert_eq!(progress.compiled, 1);
    }
}
