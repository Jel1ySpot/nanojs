use super::{
    data::{alias, numbering, patterns, DATA},
    number::Fields,
    parts::Parts,
    *,
};
use icu::{
    calendar::{types::RataDie, Date, Gregorian, Iso},
    datetime::{
        fieldbag::DateTimeFieldBag,
        fieldsets::enums::CompositeFieldSet,
        pattern::{DateTimePattern, FixedCalendarDateTimeNames},
        DateTimeFormatter,
    },
    time::{
        zone::{
            iana::IanaParserExtended, models::AtTime, TimeZoneInfo, UtcOffset, ZoneNameTimestamp,
        },
        Time, TimeZone, ZonedDateTime,
    },
};
use jiff::{tz::TimeZone as Zone, Timestamp};
use writeable::TryWriteable;

const INVALID: &str = "Invalid time zone";
const FORMAT_ERROR: &str = "Unsupported date format";
type Input = ZonedDateTime<Iso, TimeZoneInfo<AtTime>>;

fn offset(zone: &str) -> Result<i32> {
    let sign = if zone.starts_with('-') { -1 } else { 1 };
    let time = &zone[1..];
    let (hours, minutes) = match time.as_bytes() {
        [_, _] => (time, "00"),
        [_, _, _, _] => time.split_at(2),
        [_, _, b':', _, _] => (&time[..2], &time[3..]),
        _ => return Err(INVALID),
    };
    if !hours
        .bytes()
        .chain(minutes.bytes())
        .all(|b| b.is_ascii_digit())
    {
        return Err(INVALID);
    }
    let h: i32 = hours.parse().map_err(|_| INVALID)?;
    let m: i32 = minutes.parse().map_err(|_| INVALID)?;
    if h > 23 || m > 59 {
        return Err(INVALID);
    }
    Ok(sign * (h * 3600 + m * 60))
}

fn timezone(zone: &str) -> Result<String> {
    if !zone.is_ascii() || zone.contains('\0') {
        return Err(INVALID);
    }
    if zone.starts_with(['+', '-']) {
        let secs = offset(zone)?;
        return Ok(format!(
            "{}{:02}:{:02}",
            if secs < 0 { '-' } else { '+' },
            secs.abs() / 3600,
            secs.abs() / 60 % 60
        ));
    }
    let id = IanaParserExtended::new().parse(zone);
    if id.time_zone.is_unknown() || Zone::get(id.normalized).is_err() {
        return Err(INVALID);
    }
    Ok(id.normalized.into())
}

fn input(zone: &str, text: &str) -> Result<Input> {
    let ms: i64 = text.parse().map_err(|_| "Invalid time value")?;
    let (id, seconds) = if zone.starts_with(['+', '-']) {
        (TimeZone::UNKNOWN, offset(zone)?)
    } else {
        let tz = Zone::get(zone).map_err(|_| INVALID)?;
        // Jiff's supported years are narrower than TimeClip. Only the zone
        // offset lookup is bounded; the calendar keeps the original day.
        let instant = Timestamp::from_millisecond(ms).unwrap_or(if ms < 0 {
            Timestamp::MIN
        } else {
            Timestamp::MAX
        });
        (
            TimeZone::from_iana_id(zone),
            tz.to_offset(instant).seconds(),
        )
    };
    let local = ms + 1000 * i64::from(seconds);
    let date = Date::from_rata_die(RataDie::new(719163 + local.div_euclid(86400000)), Iso);
    let t = local.rem_euclid(86400000);
    let time = Time::try_new(
        (t / 3600000) as u8,
        (t / 60000 % 60) as u8,
        (t / 1000 % 60) as u8,
        (t % 1000 * 1000000) as u32,
    )
    .map_err(|_| "Invalid time")?;
    let zone = id
        .with_offset(UtcOffset::try_from_seconds(seconds).ok())
        .with_zone_name_timestamp(ZoneNameTimestamp::from_epoch_seconds(ms.div_euclid(1000)));
    Ok(ZonedDateTime { date, time, zone })
}

fn calendar<'a>(value: &'a str, region: &str) -> &'a str {
    match alias("ca", value) {
        "islamic" | "islamic-rgsa" => locale::preference("prefs", region)
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .find(|id| matches!(*id, "islamic-civil" | "islamic-tbla" | "islamic-umalqura"))
            })
            .unwrap_or("islamic-civil"),
        "" => locale::preference("prefs", region)[0]
            .as_str()
            .unwrap_or("gregory"),
        other => other,
    }
}

const FIELDS: [&str; 11] = [
    "weekday",
    "era",
    "year",
    "month",
    "day",
    "dayPeriod",
    "hour",
    "minute",
    "second",
    "fractionalSecondDigits",
    "timeZoneName",
];
fn width(s: &str) -> usize {
    match s {
        "2-digit" => 2,
        "short" => 3,
        "long" => 4,
        "narrow" => 5,
        _ => 1,
    }
}

// Iterate over TR35 pattern fields while keeping quoted literals intact.
fn rewrite(pattern: &str, mut field: impl FnMut(char, usize) -> String) -> String {
    let mut quoted = false;
    let mut result = String::new();
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\'' {
            quoted = !quoted;
        }
        if quoted || !c.is_ascii_alphabetic() {
            result.push(c);
            continue;
        }
        let mut count = 1;
        while chars.peek() == Some(&c) {
            chars.next();
            count += 1;
        }
        result.push_str(&field(c, count));
    }
    result
}

// Skeletons describe fields, not their layout. For a combination absent from
// availableFormats, append the missing field with the locale's TR35 template.
fn pattern_for(tag: &str, available: &Value, key: &str) -> Result<String> {
    if let Some(pattern) = available[key].as_str() {
        return Ok(pattern.to_owned());
    }
    let Some(symbol) = key.chars().last() else {
        return Ok(String::new());
    };
    let prefix = key.trim_end_matches(symbol);
    if prefix.is_empty() {
        return Ok(key.to_owned());
    }
    let (item, field) = match symbol {
        'y' => ("Year", "year"),
        'M' => ("Month", "month"),
        'E' => ("Day-Of-Week", "weekday"),
        'd' => ("Day", "day"),
        'h' | 'H' => ("Hour", "hour"),
        'm' => ("Minute", "minute"),
        's' => ("Second", "second"),
        _ => return Err(FORMAT_ERROR),
    };
    let templates = patterns(tag, "append")?;
    let template = templates[item].as_str().ok_or(FORMAT_ERROR)?;
    let first = pattern_for(tag, available, prefix)?;
    let last = pattern_for(tag, available, &key[prefix.len()..])?;
    let mut pattern = template.replace("{0}", &first).replace("{1}", &last);
    if template.contains("{2}") {
        let names = patterns(tag, "fields")?;
        let name = names[field].as_str().ok_or(FORMAT_ERROR)?;
        pattern = pattern.replace("{2}", &format!("'{}'", name.replace('\'', "''")));
    }
    Ok(pattern)
}

#[derive(Clone)]
struct Format<'a> {
    tag: &'a str,
    zone: &'a str,
    cal: &'a str,
    nu: &'a str,
    cycle: &'a str,
    requested_month: usize,
    fraction_only: bool,
    date: String,
    time: String,
    join: String,
    meta: Value,
}

impl<'a> Format<'a> {
    fn new(a: &[&'a str]) -> Result<Self> {
        let tag = a[0];
        let region = locale::region(&parse(tag)?);
        let cal = calendar(a[1], &region);
        let nu = numbering(tag, a[2]);
        let requested = if !a[17].is_empty() { a[17] } else { a[19] };
        let cycle = match a[18] {
            "true" if tag.split('-').next() == Some("ja") => "h11",
            "true" => "h12",
            "false" => "h23",
            _ if matches!(requested, "h11" | "h12" | "h23" | "h24") => requested,
            _ => locale::hour_cycle(&region),
        };
        let twelve = matches!(cycle, "h11" | "h12");
        let mut meta = json!({"calendar":cal,"numberingSystem":nu});
        if !a[12].is_empty() || !a[5].is_empty() {
            meta["hourCycle"] = json!(cycle);
            meta["hour12"] = json!(twelve);
        }
        for (k, value) in FIELDS.iter().zip(&a[6..]) {
            if !value.is_empty() {
                meta[k] = if *k == "fractionalSecondDigits" {
                    json!(value.parse::<u8>().map_err(|_| FORMAT_ERROR)?)
                } else {
                    json!(value)
                };
            }
        }
        let skeleton = patterns(tag, "skeleton")?;
        let mut date = String::new();
        let mut time = String::new();
        let mut join_style = a[4];
        if !a[4].is_empty() {
            date = patterns(tag, "date")?[a[4]]
                .as_str()
                .ok_or(FORMAT_ERROR)?
                .to_owned();
        } else {
            let mut key = String::new();
            for (i, symbol) in [
                (7, "G"),
                (8, "y"),
                (9, if width(a[9]) >= 3 { "MMM" } else { "M" }),
                (6, "E"),
                (10, "d"),
            ] {
                if !a[i].is_empty() {
                    key.push_str(symbol);
                }
            }
            if !key.is_empty() {
                let raw = pattern_for(tag, &skeleton, &key)?;
                date = rewrite(&raw, |c, n| {
                    let i = match c {
                        'E' | 'c' => 6,
                        'G' => 7,
                        'y' => 8,
                        'M' | 'L' => 9,
                        'd' => 10,
                        _ => 0,
                    };
                    let count = if i == 0 || (i == 9 && n < 3 && width(a[i]) >= 3) {
                        n
                    } else if i == 6 || i == 7 || i == 8 || i == 9 && n >= 3 {
                        width(a[i])
                    } else {
                        n.max(width(a[i]))
                    };
                    if i == 9 || i == 10 {
                        meta[FIELDS[i - 6]] = json!(match count {
                            1 => "numeric",
                            2 => "2-digit",
                            3 => "short",
                            4 => "long",
                            _ => "narrow",
                        });
                    }
                    c.to_string().repeat(count)
                });
                join_style = if a[9] == "long" { "long" } else { "short" };
                if cal == "japanese" && !a[8].is_empty() && !a[9].is_empty() && a[7].is_empty() {
                    meta["era"] = json!(if width(a[9]) <= 2 { "narrow" } else { "short" });
                }
                if matches!(cal, "chinese" | "dangi") {
                    meta.as_object_mut().unwrap().remove("year");
                }
            }
        }
        if !a[5].is_empty() {
            time = patterns(tag, "time")?[a[5]]
                .as_str()
                .ok_or(FORMAT_ERROR)?
                .to_owned();
        }
        let change_cycle = !time.is_empty() && time.contains('h') != twelve;
        if time.is_empty() || change_cycle {
            let mut key = String::new();
            if !a[11].is_empty() {
                key.push('B');
            }
            if !a[12].is_empty() || change_cycle {
                key.push(if twelve { 'h' } else { 'H' });
            }
            if !a[13].is_empty() || change_cycle {
                key.push('m');
            }
            if !a[14].is_empty() || change_cycle && a[5] != "short" {
                key.push('s');
            }
            let raw = pattern_for(tag, &skeleton, &key)?;
            time = rewrite(&raw, |mut c, n| {
                let mut len = n;
                if matches!(c, 'h' | 'H' | 'K' | 'k') {
                    c = if twelve { 'h' } else { 'H' };
                    if a[12] == "2-digit" {
                        len = 2;
                    }
                    if !change_cycle {
                        meta["hour"] = json!(if len == 2 { "2-digit" } else { "numeric" });
                    }
                }
                if matches!(c, 'm' | 's') && n == 2 && !change_cycle {
                    meta[if c == 'm' { "minute" } else { "second" }] = json!("2-digit");
                }
                c.to_string().repeat(len)
            });
            let zone = match a[16] {
                "long" => "zzzz",
                "short" => "z",
                "longOffset" => "OOOO",
                "shortOffset" => "O",
                "longGeneric" => "vvvv",
                "shortGeneric" => "v",
                _ => match a[5] {
                    "full" => "zzzz",
                    "long" => "z",
                    _ => "",
                },
            };
            if !a[15].is_empty() {
                let sub = "S".repeat(a[15].parse::<usize>().map_err(|_| FORMAT_ERROR)?);
                if let Some(pos) = time.rfind('s') {
                    time.insert_str(pos + 1, &format!(".{sub}"));
                } else {
                    // TR35 attaches fractional seconds to a second field.
                    // Supply that field for ICU and discard its span below.
                    time.push_str("s.");
                    time.push_str(&sub);
                }
            }
            if !zone.is_empty() {
                if !time.is_empty() {
                    time.push(' ');
                }
                time.push_str(zone);
            }
        }
        if cycle == "h11" {
            time = rewrite(&time, |c, n| {
                if c == 'h' {
                    "K".repeat(n)
                } else {
                    c.to_string().repeat(n)
                }
            });
        }
        let join = patterns(tag, "join")?[join_style]
            .as_str()
            .unwrap_or("{1}, {0}")
            .to_owned();
        Ok(Self {
            requested_month: width(a[9]),
            fraction_only: !a[15].is_empty() && a[14].is_empty(),
            tag,
            zone: a[3],
            cal,
            nu,
            cycle,
            date,
            time,
            join,
            meta,
        })
    }

    fn render(&self, dt: &Input) -> Result<Fields> {
        let locale = parse(&format!(
            "{}-u-ca-{}-hc-{}-nu-{}",
            self.tag, self.cal, self.cycle, self.nu
        ))?;
        let pattern = if self.date.is_empty() {
            self.time.clone()
        } else if self.time.is_empty() {
            self.date.clone()
        } else {
            self.join
                .replace("{1}", &self.date)
                .replace("{0}", &self.time)
        };
        let mut parts = if self.cal == "gregory" || self.date.is_empty() {
            let pattern: DateTimePattern = pattern.parse().map_err(|_| FORMAT_ERROR)?;
            let mut names =
                FixedCalendarDateTimeNames::<Gregorian, CompositeFieldSet>::try_new(locale.into())
                    .map_err(|_| FORMAT_ERROR)?;
            let fmt = names
                .include_for_pattern(&pattern)
                .map_err(|_| FORMAT_ERROR)?;
            let gregorian = ZonedDateTime {
                date: dt.date.to_calendar(Gregorian),
                time: dt.time,
                zone: dt.zone,
            };
            let mut sink = Parts::default();
            fmt.format(&gregorian)
                .try_write_to_parts(&mut sink)
                .map_err(|_| FORMAT_ERROR)?
                .map_err(|_| FORMAT_ERROR)?;
            sink.items
        } else {
            let mut skeleton = String::new();
            rewrite(&pattern, |c, n| {
                let n = if c == 'M' {
                    n.max(self.requested_month)
                } else {
                    n
                };
                skeleton.push_str(&c.to_string().repeat(n));
                String::new()
            });
            let fields = DateTimeFieldBag::from_skeleton(&skeleton).to_composite_field_set();
            let formatter =
                DateTimeFormatter::try_new(locale.into(), fields).map_err(|_| FORMAT_ERROR)?;
            Parts::collect(formatter.format(dt))
        };
        if self.fraction_only {
            if let Some(pos) = parts.iter().position(|p| p.0 == "second") {
                let end = parts
                    .iter()
                    .position(|p| p.0 == "fractionalSecond")
                    .ok_or(FORMAT_ERROR)?;
                parts.drain(pos..end);
            }
        }
        // ICU4X represents 24-hour time as 0–23. ECMA-402 h24 uses 24
        // for midnight. Format that hour with the selected numbering system.
        if self.cycle == "h24" && dt.time.hour.number() == 0 {
            if let Some((_, hour)) = parts.iter_mut().find(|p| p.0 == "hour") {
                *hour = number::decimal(self.tag, self.nu, "false", &24.into())?
                    .into_iter()
                    .map(|p| p.1)
                    .collect();
            }
        }
        Ok(parts)
    }
}

fn range(fmt: &Format, start: &Input, end: &Input) -> Result<Vec<Value>> {
    let mut first = fmt.render(start)?;
    let mut last = fmt.render(end)?;
    if fmt.date.is_empty() && start.date != end.date {
        let mut with_date = Format {
            date: patterns(fmt.tag, "skeleton")?["yMd"]
                .as_str()
                .ok_or(FORMAT_ERROR)?
                .into(),
            ..fmt.clone()
        };
        with_date.join = patterns(fmt.tag, "join")?["short"]
            .as_str()
            .unwrap_or("{1}, {0}")
            .into();
        first = with_date.render(start)?;
        last = with_date.render(end)?;
    }
    let mut result = vec![];
    if first == last {
        return Ok(first
            .into_iter()
            .map(|(kind, value)| json!([kind, value, "shared"]))
            .collect());
    }
    // ICU4X 2.4's range writer can assert on month/era widths when it
    // loads different fields for the interval and the single-date pattern.
    // Reuse the actual endpoint parts, including their calendar and digits.
    let fallback = patterns(fmt.tag, "interval")?;
    let separator = fallback
        .as_str()
        .ok_or(FORMAT_ERROR)?
        .replace("{0}", "")
        .replace("{1}", "");
    let mut lo = 0;
    let mut hi = first.len();
    let same_layout = first.len() == last.len() && first.iter().zip(&last).all(|(l, r)| l.0 == r.0);
    if same_layout && start.date == end.date {
        lo = first
            .iter()
            .position(|p| matches!(p.0, "hour" | "minute" | "second" | "dayPeriod"))
            .unwrap_or(0);
        if first[..lo] != last[..lo] {
            lo = 0;
        }
    } else if same_layout
        && fmt.time.is_empty()
        && first
            .iter()
            .any(|p| p.0 == "month" && !p.1.chars().all(char::is_numeric))
    {
        lo = first
            .iter()
            .zip(&last)
            .position(|(l, r)| l != r)
            .unwrap_or(0);
        hi = first
            .iter()
            .zip(&last)
            .rposition(|(l, r)| l != r)
            .unwrap_or(hi - 1)
            + 1;
    }
    let mut append = |values: &[(&str, String)], source: &str| {
        result.extend(
            values
                .iter()
                .map(|(kind, value)| json!([kind, value, source])),
        );
    };
    append(&first[..lo], "shared");
    append(&first[lo..hi], "startRange");
    append(&[("literal", separator)], "shared");
    append(
        &last[lo..if same_layout { hi } else { last.len() }],
        "endRange",
    );
    append(&first[hi..], "shared");
    Ok(result)
}

pub(super) fn call(op: &str, args: &[&str]) -> Result {
    match (op, args) {
        ("default-timezone", []) => {
            // The system zone can be cached by jiff. Check the application's
            // current IANA override each time a new formatter is created.
            if let Some(zone) = std::env::var("TZ").ok().and_then(|z| timezone(&z).ok()) {
                return Ok(json!(zone));
            }
            Ok(json!(Zone::system().iana_name().unwrap_or("UTC")))
        }
        ("timezone", [zone]) => Ok(json!(timezone(zone)?)),
        ("validate", [kind, tag, value]) => {
            let lower = value.to_ascii_lowercase();
            let (value, valid) = if *kind == "calendar" {
                let value = calendar(&lower, &locale::region(&parse(tag)?));
                (
                    value,
                    DATA["calendar"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|c| c == value),
                )
            } else {
                (lower.as_str(), DATA["digits"].get(&lower).is_some())
            };
            Ok(json!({"value":value,"valid":valid}))
        }
        ("resolved", a) if a.len() == 20 => Ok(Format::new(a)?.meta),
        ("format" | "parts", [ms, a @ ..]) if a.len() == 20 => {
            let fmt = Format::new(a)?;
            let parts = fmt.render(&input(fmt.zone, ms)?)?;
            if op == "format" {
                Ok(json!(parts.into_iter().map(|p| p.1).collect::<String>()))
            } else {
                Ok(Value::Array(
                    parts
                        .into_iter()
                        .map(|(kind, text)| json!({"type":kind,"value":text}))
                        .collect(),
                ))
            }
        }
        ("range" | "rangeToParts", [first, last, a @ ..]) if a.len() == 20 => {
            let fmt = Format::new(a)?;
            let parts = range(&fmt, &input(fmt.zone, first)?, &input(fmt.zone, last)?)?;
            if op == "range" {
                Ok(json!(parts
                    .iter()
                    .filter_map(|p| p[1].as_str())
                    .collect::<String>()))
            } else {
                Ok(Value::Array(parts))
            }
        }
        _ => Err("Unknown Intl date operation"),
    }
}
