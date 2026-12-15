use super::{
    data::{alias, numbering, DATA},
    *,
};
use icu::{
    casemap::CaseMapper,
    locale::{
        extensions::unicode::key, Direction, LocaleCanonicalizer, LocaleDirectionality,
        LocaleExpander,
    },
};

pub(super) fn canonical(tag: &str) -> Result<Locale> {
    let mut loc = parse(tag)?;
    LocaleCanonicalizer::new_extended().canonicalize(&mut loc);
    let keys = &mut loc.extensions.unicode.keywords;
    for (&key, value) in keys.clone().iter() {
        let value = value.to_string();
        let mapped = alias(&key.to_string(), &value);
        if mapped != value {
            if let Ok(v) = mapped.parse() {
                keys.set(key, v);
            }
        }
    }
    Ok(loc)
}

fn lookup(tag: &str) -> Option<&str> {
    let mut base = tag;
    let locales = DATA["locales"].as_array()?;
    loop {
        if locales
            .binary_search_by(|v| v.as_str().unwrap_or("").cmp(base))
            .is_ok()
        {
            return Some(base);
        }
        base = base.rsplit_once('-')?.0;
    }
}

fn default_tag() -> String {
    for name in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        let Ok(raw) = std::env::var(name) else {
            continue;
        };
        if raw.is_empty() {
            continue;
        }
        let tag = raw.split(['.', '@']).next().unwrap_or("").replace('_', "-");
        if let Ok(loc) = canonical(&tag) {
            if let Some(base) = lookup(&loc.id.to_string()) {
                return base.to_owned();
            }
        }
        break;
    }
    "en-US".into()
}

pub(super) fn region(loc: &Locale) -> String {
    if let Some(rg) = loc.extensions.unicode.keywords.get(&key!("rg")) {
        let s = rg.to_string();
        if let Some(region) = s.strip_suffix("zzzz") {
            return region.to_ascii_uppercase();
        }
    }
    if let Some(region) = loc.id.region {
        return region.to_string();
    }
    let mut id = loc.id.clone();
    LocaleExpander::new_extended().maximize(&mut id);
    id.region.map(|r| r.to_string()).unwrap_or("001".into())
}

pub(super) fn preference(key: &str, region: &str) -> &'static Value {
    DATA[key].get(region).unwrap_or(&DATA[key]["001"])
}
pub(super) fn hour_cycle(region: &str) -> &'static str {
    match preference("hour", region).as_str() {
        Some("h") => "h12",
        Some("K") => "h11",
        Some("k") => "h24",
        _ => "h23",
    }
}

fn week(loc: &Locale, region: &str) -> Value {
    let day = |s: &str| match s {
        "mon" => 1,
        "tue" => 2,
        "wed" => 3,
        "thu" => 4,
        "fri" => 5,
        "sat" => 6,
        _ => 7,
    };
    let setting = |k: &str| {
        let map = &DATA["week"][k];
        day(map
            .get(region)
            .unwrap_or(&map["001"])
            .as_str()
            .unwrap_or("sun"))
    };
    let first = loc
        .extensions
        .unicode
        .keywords
        .get(&key!("fw"))
        .map(|v| day(&v.to_string()))
        .unwrap_or_else(|| setting("firstDay"));
    let start = setting("weekendStart");
    let end = setting("weekendEnd");
    let days: Vec<_> = (1..=7)
        .filter(|d| {
            if start <= end {
                *d >= start && *d <= end
            } else {
                *d >= start || *d <= end
            }
        })
        .collect();
    json!({"firstDay":first,"weekend":days})
}

fn case_map(loc: &Locale, op: &str, hex: &str) -> Result {
    let mapper = CaseMapper::new();
    let map = |s: &str| {
        if op == "toUpper" {
            mapper.uppercase_to_string(s, &loc.id).into_owned()
        } else {
            mapper.lowercase_to_string(s, &loc.id).into_owned()
        }
    };
    let units = utf16(hex)?;
    if let Ok(s) = String::from_utf16(&units) {
        return Ok(json!(map(&s)));
    }
    let mut run = String::new();
    let mut out = Vec::new();
    for c in char::decode_utf16(units) {
        match c {
            Ok(c) => run.push(c),
            Err(e) => {
                out.extend(map(&run).encode_utf16());
                run.clear();
                out.push(e.unpaired_surrogate());
            }
        }
    }
    out.extend(map(&run).encode_utf16());
    Ok(json!(out))
}

pub(super) fn call(op: &str, a: &[&str]) -> Result {
    match (op, a) {
        ("default", []) => return Ok(json!(default_tag())),
        ("values", [key]) => {
            return Ok(match *key {
                "numberingSystem" => json!(DATA["digits"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .collect::<Vec<_>>()),
                "collation" => json!(text::COLLATIONS),
                _ => DATA.get(*key).ok_or("Invalid key")?.clone(),
            })
        }
        ("type", [k, v]) => return Ok(json!(alias(k, v))),
        ("supported", _) => {
            return Ok(json!(a
                .iter()
                .filter(|s| lookup(s).is_some())
                .collect::<Vec<_>>()))
        }
        ("resolve", [_, requested @ ..]) => {
            for tag in requested {
                if let Some(base) = lookup(tag) {
                    let extension = tag
                        .split("-x-")
                        .next()
                        .unwrap_or("")
                        .find("-u-")
                        .map(|pos| &tag[pos..])
                        .unwrap_or("");
                    return Ok(json!({"locale":format!("{base}{extension}"),"dataLocale":base}));
                }
            }
            let default = default_tag();
            return Ok(json!({"locale":default,"dataLocale":default}));
        }
        _ => {}
    }
    let tag = *a.first().ok_or("Missing locale")?;
    if op == "canonical" {
        return Ok(json!(canonical(tag)?.to_string()));
    }
    let mut loc = parse(tag)?;
    let region = region(&loc);
    Ok(match op {
        "maximize" | "minimize" => {
            let expander = LocaleExpander::new_extended();
            if op == "maximize" {
                expander.maximize(&mut loc.id);
            } else {
                expander.minimize(&mut loc.id);
            }
            json!(loc.to_string())
        }
        "toLower" | "toUpper" => return case_map(&loc, op, a.get(1).ok_or("Missing text")?),
        "weekInfo" => week(&loc, &region),
        "calendar" => preference("prefs", &region).clone(),
        "hourCycles" => json!([hour_cycle(&region)]),
        "numberingSystems" => json!([numbering(tag, "")]),
        "collations" => json!(text::collations(tag)),
        "timeZones" => DATA["zones"].get(&region).cloned().unwrap_or(json!([])),
        "textInfo" => match LocaleDirectionality::new_extended().get(&loc.id) {
            Some(Direction::RightToLeft) => json!({"direction":"rtl"}),
            Some(Direction::LeftToRight) => json!({"direction":"ltr"}),
            _ => json!({}),
        },
        _ => return Err("Unknown Intl locale operation"),
    })
}
