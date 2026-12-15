use super::{
    data::{alias, numbering, patterns},
    parts::Parts,
    *,
};
use icu::{
    experimental::displaynames::{
        multi::{LocaleDisplayNamesFormatter, RegionDisplayNames, ScriptDisplayNames},
        DisplayNamesOptions, LanguageDisplay, Style,
    },
    list::{
        options::{ListFormatterOptions, ListLength},
        ListFormatter,
    },
    locale::subtags::{Region, Script},
};

fn list(tag: &str, kind: &str, width: &str, items: &[&str]) -> Result {
    let prefs = parse(tag)?.into();
    let opts = ListFormatterOptions::default().with_length(match width {
        "short" => ListLength::Short,
        "narrow" => ListLength::Narrow,
        _ => ListLength::Wide,
    });
    let formatter = match kind {
        "disjunction" => ListFormatter::try_new_or(prefs, opts),
        "unit" => ListFormatter::try_new_unit(prefs, opts),
        _ => ListFormatter::try_new_and(prefs, opts),
    }
    .map_err(|_| "Unsupported list format")?;
    let items: Vec<_> = items
        .iter()
        .map(|item| utf16(item).map(|u| String::from_utf16_lossy(&u)))
        .collect::<Result<_>>()?;
    let parts = Parts::collect(formatter.format(items.iter()));
    Ok(Value::Array(
        parts
            .into_iter()
            .map(|(kind, value)| json!({"type":kind,"value":value}))
            .collect(),
    ))
}

fn field(unit: &str, width: &str) -> String {
    if width == "long" {
        unit.to_string()
    } else {
        format!("{unit}-{width}")
    }
}

fn relative(tag: &str, width: &str, numeric: &str, nu: &str, input: &str, unit: &str) -> Result {
    use icu::experimental::relativetime::{
        options::Numeric, RelativeTimeFormatter as R, RelativeTimeFormatterOptions,
    };
    let prefs = parse(&format!("{}-u-nu-{nu}", parse(tag)?.id))?.into();
    let options = RelativeTimeFormatterOptions::default().with_numeric(if numeric == "auto" {
        Numeric::Auto
    } else {
        Numeric::Always
    });
    let constructor = match (width, unit) {
        ("long", "second") => R::try_new_long_second,
        ("long", "minute") => R::try_new_long_minute,
        ("long", "hour") => R::try_new_long_hour,
        ("long", "day") => R::try_new_long_day,
        ("long", "week") => R::try_new_long_week,
        ("long", "month") => R::try_new_long_month,
        ("long", "quarter") => R::try_new_long_quarter,
        ("long", "year") => R::try_new_long_year,
        ("short", "second") => R::try_new_short_second,
        ("short", "minute") => R::try_new_short_minute,
        ("short", "hour") => R::try_new_short_hour,
        ("short", "day") => R::try_new_short_day,
        ("short", "week") => R::try_new_short_week,
        ("short", "month") => R::try_new_short_month,
        ("short", "quarter") => R::try_new_short_quarter,
        ("short", "year") => R::try_new_short_year,
        ("narrow", "second") => R::try_new_narrow_second,
        ("narrow", "minute") => R::try_new_narrow_minute,
        ("narrow", "hour") => R::try_new_narrow_hour,
        ("narrow", "day") => R::try_new_narrow_day,
        ("narrow", "week") => R::try_new_narrow_week,
        ("narrow", "month") => R::try_new_narrow_month,
        ("narrow", "quarter") => R::try_new_narrow_quarter,
        ("narrow", "year") => R::try_new_narrow_year,
        _ => return Err("Unsupported relative time format"),
    };
    let formatter = constructor(prefs, options).map_err(|_| "Unsupported relative time format")?;
    let mut amount = number::parse_decimal(input)?;
    amount.round_with_mode(
        -3,
        fixed_decimal::SignedRoundingMode::Unsigned(
            fixed_decimal::UnsignedRoundingMode::HalfExpand,
        ),
    );
    amount.absolute.trim_end();
    let mut parts = Vec::new();
    for (kind, text) in Parts::collect(formatter.format(amount)) {
        let mut part = json!({"type":kind,"value":text});
        if kind != "literal" {
            part["unit"] = json!(unit);
        }
        parts.push(part);
    }
    let value: String = parts.iter().filter_map(|p| p["value"].as_str()).collect();
    Ok(json!({"value":value,"parts":parts}))
}

fn display(tag: &str, width: &str, kind: &str, language_display: &str, input: &str) -> Result {
    const INVALID: &str = "Invalid display name code";
    let input = String::from_utf16(&utf16(input)?).map_err(|_| INVALID)?;
    if !input.is_ascii() || input.contains('_') {
        return Err(INVALID);
    }
    let mut options = DisplayNamesOptions::default();
    options.style = match width {
        "short" => Some(Style::Short),
        "narrow" => Some(Style::Narrow),
        _ => None,
    };
    if language_display == "standard" {
        options.language_display = LanguageDisplay::Standard;
    }
    let prefs = parse(tag)?.into();
    let (code, value) = match kind {
        "language" => {
            let loc = locale::canonical(&input)?;
            if !loc.extensions.is_empty() || input.split('-').next().is_some_and(|s| s.len() == 4) {
                return Err(INVALID);
            }
            let code = loc.to_string();
            let names =
                LocaleDisplayNamesFormatter::try_new(prefs, options).map_err(|_| INVALID)?;
            let label = names.of(&loc).into_owned();
            let label = (label != code).then_some(label);
            (code, label)
        }
        "region" => {
            let region: Region = input.parse().map_err(|_| INVALID)?;
            let names = RegionDisplayNames::try_new(prefs, options).map_err(|_| INVALID)?;
            (region.to_string(), names.of(region).map(str::to_owned))
        }
        "script" => {
            let script: Script = input.parse().map_err(|_| INVALID)?;
            let names = ScriptDisplayNames::try_new(prefs, options).map_err(|_| INVALID)?;
            (script.to_string(), names.of(script).map(str::to_owned))
        }
        "currency" => {
            if input.len() != 3 || !input.bytes().all(|c| c.is_ascii_alphabetic()) {
                return Err(INVALID);
            }
            let code = input.to_ascii_uppercase();
            let label = patterns(tag, "currency")?[&code]["displayName"]
                .as_str()
                .map(str::to_owned);
            (code, label)
        }
        "calendar" => {
            if !input
                .split('-')
                .all(|s| (3..=8).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric()))
            {
                return Err(INVALID);
            }
            let code = alias("ca", &input.to_ascii_lowercase()).to_owned();
            let key = match code.as_str() {
                "gregory" => "gregorian",
                "ethioaa" => "ethiopic-amete-alem",
                s => s,
            };
            let label = patterns(tag, "calendar")?[key].as_str().map(str::to_owned);
            (code, label)
        }
        "dateTimeField" => {
            let key = match input.as_str() {
                "era" | "year" | "quarter" | "month" | "weekday" | "day" | "hour" | "minute"
                | "second" => input.as_str(),
                "weekOfYear" => "week",
                "dayPeriod" => "dayperiod",
                "timeZoneName" => "zone",
                _ => return Err(INVALID),
            };
            let data = patterns(tag, "fields")?;
            let label = data[field(key, width)]
                .as_str()
                .or_else(|| data[key].as_str())
                .map(str::to_owned);
            (input, label)
        }
        _ => return Err(INVALID),
    };
    Ok(json!({"code":code,"value":value}))
}

pub(super) fn call(op: &str, a: &[&str]) -> Result {
    match (op, a) {
        ("lf-parts", [tag, kind, width, items @ ..]) => list(tag, kind, width, items),
        ("rtf-init", [tag, nu]) => Ok(json!({"numberingSystem":numbering(tag,nu)})),
        ("rtf-format" | "rtf-parts", [tag, width, numeric, nu, input, unit]) => {
            relative(tag, width, numeric, nu, input, unit)
        }
        ("dn-of", [tag, width, kind, _, language_display, code]) => {
            display(tag, width, kind, language_display, code)
        }
        _ => Err("Unknown Intl names operation"),
    }
}
