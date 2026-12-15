//! Collect ICU4X Writeable spans, keeping field boundaries in the presence of
//! nested decimal annotations (e.g. grouping separators inside an integer).
use std::fmt;
use writeable::{Part, PartsWrite, Writeable};

#[derive(Default)]
pub(super) struct Parts {
    pub items: Vec<(&'static str, String)>,
    current: Option<&'static str>,
}
impl Parts {
    pub fn collect(value: impl Writeable) -> Vec<(&'static str, String)> {
        let mut sink = Self::default();
        value
            .write_to_parts(&mut sink)
            .expect("writing to a String");
        sink.items
    }
}
impl fmt::Write for Parts {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        let kind = self.current.unwrap_or("literal");
        if let Some((last, text)) = self.items.last_mut() {
            if *last == kind && kind != "element" {
                text.push_str(s);
                return Ok(());
            }
        }
        if !s.is_empty() {
            self.items.push((kind, s.into()));
        }
        Ok(())
    }
}
impl PartsWrite for Parts {
    type SubPartsWrite = Self;
    fn with_part(
        &mut self,
        part: Part,
        mut f: impl FnMut(&mut Self) -> fmt::Result,
    ) -> fmt::Result {
        let prev = self.current;
        if prev.is_none() || part.value == "group" {
            self.current = Some(part.value);
        } else if prev == Some("second") {
            self.current = match part.value {
                "decimal" => Some("literal"),
                "fraction" => Some("fractionalSecond"),
                _ => prev,
            };
        }
        f(self)?;
        self.current = prev;
        Ok(())
    }
}
