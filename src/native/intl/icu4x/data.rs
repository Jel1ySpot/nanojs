//! CLDR supplemental data and locale patterns. See scripts/intl_data.py.
use super::*;
use std::{cell::RefCell, collections::HashMap, rc::Rc, sync::LazyLock};

pub(super) static DATA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_slice(include_bytes!("../data/index.json")).expect("embedded CLDR index")
});
const BLOCKS: &[u8] = include_bytes!("../data/patterns.bin");
thread_local! {
    static CACHE: RefCell<HashMap<usize, Rc<Value>>> = RefCell::default();
}

pub(super) fn base(tag: &str) -> &str {
    let mut base = tag;
    while DATA["index"].get(base).is_none() {
        let Some((parent, _)) = base.rsplit_once('-') else {
            return "en";
        };
        base = parent;
    }
    base
}

pub(super) fn patterns(tag: &str, section: &str) -> Result<Rc<Value>> {
    let index = &DATA["index"][base(tag)][section];
    let start = index[0].as_u64().ok_or("Missing locale data")? as usize;
    let len = index[1].as_u64().ok_or("Missing locale data")? as usize;
    CACHE.with_borrow_mut(|cache| {
        if let Some(value) = cache.get(&start) {
            return Ok(value.clone());
        }
        let reader = flate2::read::ZlibDecoder::new(&BLOCKS[start..start + len]);
        let value: Rc<Value> =
            Rc::new(serde_json::from_reader(reader).map_err(|_| "Invalid locale data")?);
        if cache.len() >= 64 {
            cache.clear();
        }
        cache.insert(start, value.clone());
        Ok(value)
    })
}

pub(super) fn alias<'a>(key: &str, value: &'a str) -> &'a str {
    DATA["alias"][key][value].as_str().unwrap_or(value)
}

pub(super) fn numbering<'a>(tag: &str, requested: &'a str) -> &'a str {
    if DATA["digits"].get(requested).is_some() {
        requested
    } else {
        DATA["nu"][base(tag)].as_str().unwrap_or("latn")
    }
}

pub(super) fn numbers(tag: &str, nu: &str) -> Result<Rc<Value>> {
    let section = if DATA["index"][base(tag)].get(nu).is_some() {
        nu
    } else {
        "latn"
    };
    patterns(tag, section)
}
