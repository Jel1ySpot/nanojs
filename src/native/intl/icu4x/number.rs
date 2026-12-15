use super::{
    data::{numbering, numbers, patterns, DATA},
    parts::Parts,
    *,
};
use fixed_decimal::{
    Decimal, RoundingIncrement as Increment, Sign, SignDisplay, SignedRoundingMode as Mode,
    UnsignedRoundingMode as Unsigned,
};
use icu::{
    decimal::{options::GroupingStrategy, DecimalFormatter},
    plurals::{PluralCategory, PluralOperands, PluralRuleType, PluralRules, PluralRulesWithRanges},
};

pub(super) type Fields = Vec<(&'static str, String)>;

pub(super) fn decimal(tag: &str, nu: &str, group: &str, value: &Decimal) -> Result<Fields> {
    let locale = parse(&format!("{tag}-u-nu-{nu}"))?;
    let grouping = match group {
        "false" => GroupingStrategy::Never,
        "min2" => GroupingStrategy::Min2,
        "always" => GroupingStrategy::Always,
        _ => GroupingStrategy::Auto,
    };
    let formatter = DecimalFormatter::try_new(locale.into(), grouping.into())
        .map_err(|_| "Unsupported numbering system")?;
    Ok(Parts::collect(formatter.format(value)))
}

fn name(category: PluralCategory) -> &'static str {
    use PluralCategory::*;
    match category {
        Zero => "zero",
        One => "one",
        Two => "two",
        Few => "few",
        Many => "many",
        Other => "other",
    }
}
fn plural(tag: &str, value: &Decimal) -> Result<&'static str> {
    let rules = PluralRules::try_new_cardinal(parse(tag)?.into())
        .map_err(|_| "Unsupported plural rules")?;
    Ok(name(rules.category_for(value)))
}

fn mode(key: &str) -> Mode {
    match key {
        "ceil" => Mode::Ceil,
        "floor" => Mode::Floor,
        "halfCeil" => Mode::HalfCeil,
        "halfFloor" => Mode::HalfFloor,
        "expand" => Mode::Unsigned(Unsigned::Expand),
        "trunc" => Mode::Unsigned(Unsigned::Trunc),
        "halfTrunc" => Mode::Unsigned(Unsigned::HalfTrunc),
        "halfEven" => Mode::Unsigned(Unsigned::HalfEven),
        _ => Mode::Unsigned(Unsigned::HalfExpand),
    }
}

// The same precision record is passed by NumberFormat and PluralRules.
fn round(value: &mut Decimal, opts: &[&str], trailing: &str) {
    let int = |i: usize| opts[i].parse::<i16>().unwrap_or_default();
    let magnitude = value.absolute.nonzero_magnitude_start();
    let sig = magnitude.saturating_sub(int(5) - 1);
    let frac = -int(3);
    let significant = match opts[1] {
        "s" => true,
        "m" => sig <= frac,
        "l" => sig > frac,
        _ => false,
    };
    let mut position = if significant { sig } else { frac };
    let mut step = int(7);
    while step > 0 && step % 10 == 0 {
        step /= 10;
        position += 1;
    }
    let increment = match step {
        2 => Increment::MultiplesOf2,
        5 => Increment::MultiplesOf5,
        25 => Increment::MultiplesOf25,
        _ => Increment::MultiplesOf1,
    };
    value.round_with_mode_and_increment(position, mode(opts[6]), increment);
    value.absolute.trim_start();
    value.absolute.trim_end();
    value.absolute.pad_start(int(0));
    if trailing != "stripIfInteger" || value.absolute.nonzero_magnitude_end() < 0 {
        let minimum = if significant {
            value
                .absolute
                .nonzero_magnitude_start()
                .saturating_sub(int(4) - 1)
        } else {
            -int(2)
        };
        if minimum < 0 {
            value.absolute.pad_end(minimum);
        }
    }
}

fn compact_pattern<'a>(
    data: &'a Value,
    width: &str,
    magnitude: i16,
    plural: &str,
) -> Option<&'a str> {
    let table = &data["decimalFormats"][width]["decimalFormat"];
    let prefix = format!("1{}-count-", "0".repeat(magnitude.clamp(0, 14) as usize));
    table[format!("{prefix}{plural}")]
        .as_str()
        .or_else(|| table[format!("{prefix}other")].as_str())
        .filter(|s| *s != "0")
}
fn exponent(notation: &str, width: &str, data: &Value, magnitude: i16) -> i16 {
    match notation {
        "scientific" => magnitude,
        "engineering" => magnitude.div_euclid(3) * 3,
        "compact" => compact_pattern(data, width, magnitude, "other")
            .map(|p| magnitude.min(14) + 1 - p.matches('0').count().max(1) as i16)
            .unwrap_or(0),
        _ => 0,
    }
}
// Normalize JavaScript's decimal grammar without a lossy float conversion.
// fixed_decimal accepts neither a trailing dot nor an explicit exponent plus.
pub(super) fn parse_decimal(text: &str) -> Result<Decimal> {
    let text = text.strip_prefix('+').unwrap_or(text);
    let normalized;
    let decimal = if let Some((mantissa, exp)) = text.split_once(['E', 'e']) {
        let mantissa = mantissa.strip_suffix('.').unwrap_or(mantissa);
        let exp = exp.strip_prefix('+').unwrap_or(exp);
        normalized = format!("{mantissa}e{exp}");
        &normalized
    } else {
        text.strip_suffix('.').unwrap_or(text)
    };
    decimal.parse().map_err(|_| "Invalid decimal value")
}

fn prepare(
    text: &str,
    percent: bool,
    notation: &str,
    width: &str,
    data: &Value,
    digits: &[&str],
    trailing: &str,
) -> Result<(Decimal, i16)> {
    let mut original = parse_decimal(text)?;
    if percent {
        original.absolute.multiply_pow10(2);
    }
    let mag = original.absolute.nonzero_magnitude_start();
    if !(-32000..=32000).contains(&mag) {
        return Err("Decimal exponent out of range");
    }
    let mut exp = exponent(notation, width, data, mag);
    let scaled = |exp: i16| {
        let mut value = original.clone();
        value.absolute.multiply_pow10(-exp);
        round(&mut value, digits, trailing);
        value
    };
    let mut value = scaled(exp);
    if value.absolute.nonzero_magnitude_start() + exp > mag {
        exp = exponent(notation, width, data, mag + 1);
        value = scaled(exp)
    }
    Ok((value, exp))
}

fn select(a: &[&str], inputs: &[&str]) -> Result {
    let kind = if a[1] == "ordinal" {
        PluralRuleType::Ordinal
    } else {
        PluralRuleType::Cardinal
    };
    let rules = PluralRulesWithRanges::try_new(parse(a[0])?.into(), kind.into())
        .map_err(|_| "Unsupported plural rules")?;
    let data = numbers(a[0], numbering(a[0], ""))?;
    let category = |text: &str| -> Result<PluralCategory> {
        if matches!(text, "NaN" | "Infinity" | "-Infinity") {
            return Ok(PluralCategory::Other);
        }
        let (value, exp) = prepare(text, false, a[2], a[3], &data, &a[4..], a[12])?;
        let operands =
            PluralOperands::from_significand_and_exponent(&value.absolute, exp.clamp(0, 255) as u8);
        Ok(rules.rules().category_for(operands))
    };
    let start = category(inputs[1])?;
    let result = if inputs.len() == 4 {
        rules.resolve_range(start, category(inputs[3])?)
    } else {
        start
    };
    Ok(json!({"c":name(result)}))
}

fn affix(parts: &mut Fields, kind: &'static str, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        if !text.is_empty() {
            parts.push(("literal", text.into()));
        }
        return;
    }
    let left = text.len() - text.trim_start().len();
    if left > 0 {
        parts.push(("literal", text[..left].into()));
    }
    parts.push((kind, trimmed.into()));
    if !text.ends_with(trimmed) {
        parts.push(("literal", text[left + trimmed.len()..].into()));
    }
}
fn wrap(parts: Fields, pattern: &str, kind: &'static str) -> Fields {
    let mut out = vec![];
    if let Some((before, after)) = pattern.split_once("{0}") {
        affix(&mut out, kind, before);
        out.extend(parts);
        affix(&mut out, kind, after);
    } else {
        affix(&mut out, kind, pattern)
    }
    out
}
fn counted<'a>(data: &'a Value, key: &str, category: &str) -> Option<&'a str> {
    data[format!("{key}-count-{category}")]
        .as_str()
        .or_else(|| data[format!("{key}-count-other")].as_str())
}
fn unit_pattern(tag: &str, width: &str, unit: &str, category: &str) -> Result<String> {
    let data = patterns(tag, width)?;
    let pattern = |unit: &str, cat: &str| counted(&data[unit], "unitPattern", cat);
    if let Some(p) = pattern(unit, category) {
        return Ok(p.to_owned());
    }
    let (num, den) = unit.split_once("-per-").ok_or("Missing unit pattern")?;
    let num = pattern(num, category).ok_or("Missing unit numerator")?;
    if let Some(per) = data[den]["perUnitPattern"].as_str() {
        return Ok(per.replace("{0}", num));
    }
    let den = pattern(den, "one")
        .ok_or("Missing unit denominator")?
        .replace("{0}", "");
    Ok(data["per"]["compoundUnitPattern"]
        .as_str()
        .ok_or("Missing compound unit pattern")?
        .replace("{0}", num)
        .replace("{1}", den.trim()))
}

fn currency(
    mut parts: Fields,
    a: &[&str],
    formats: &Value,
    category: &str,
    negative: bool,
) -> Result<Fields> {
    let code = a[3];
    let currencies = patterns(a[0], "currency")?;
    let data = &currencies[code];
    if a[4] == "name" {
        let name = counted(data, "displayName", category)
            .or_else(|| data["displayName"].as_str())
            .unwrap_or(code);
        let pattern = counted(formats, "unitPattern", category)
            .unwrap_or("{0} {1}")
            .replace("{1}", name);
        return Ok(wrap(parts, &pattern, "currency"));
    }
    let symbol = match a[4] {
        "code" => code,
        "narrowSymbol" => data["symbol-alt-narrow"]
            .as_str()
            .or_else(|| data["symbol"].as_str())
            .unwrap_or(code),
        _ => data["symbol"].as_str().unwrap_or(code),
    };
    let pattern = formats[a[5]]
        .as_str()
        .or_else(|| formats["standard"].as_str())
        .ok_or("Missing currency format")?;
    let (positive, neg) = pattern.split_once(';').unwrap_or((pattern, ""));
    let accounting = negative && neg.contains('(');
    let mut out = vec![];
    if accounting {
        out.push(("literal", "(".into()));
    }
    if parts
        .first()
        .is_some_and(|p| matches!(p.0, "minusSign" | "plusSign"))
    {
        let sign = parts.remove(0);
        if !accounting {
            out.push(sign);
        }
    }
    let spaced = positive.contains(' ')
        || if positive.starts_with('¤') {
            symbol.ends_with(char::is_alphabetic)
        } else {
            symbol.starts_with(char::is_alphabetic)
        };
    let prefix = positive.find('¤') < positive.find('#');
    if prefix {
        out.push(("currency", symbol.into()));
    } else {
        out.append(&mut parts);
    }
    if spaced {
        out.push(("literal", " ".into()));
    }
    if prefix {
        out.append(&mut parts)
    } else {
        out.push(("currency", symbol.into()));
    }
    if accounting {
        out.push(("literal", ")".into()));
    }
    Ok(out)
}

fn format(text: &str, a: &[&str]) -> Result<Fields> {
    let (tag, nu, style) = (a[0], a[1], a[2]);
    let data = numbers(tag, nu)?;
    let symbols = &data["symbols"];
    let special = matches!(text, "NaN" | "Infinity" | "-Infinity");
    let (mut value, exp) = prepare(
        if special {
            if text == "-Infinity" {
                "-1"
            } else if text == "Infinity" {
                "1"
            } else {
                "0"
            }
        } else {
            text
        },
        !special && style == "percent",
        a[8],
        a[9],
        &data,
        &a[11..],
        a[20],
    )?;
    value.apply_sign_display(match a[21] {
        "always" => SignDisplay::Always,
        "never" => SignDisplay::Never,
        "negative" => SignDisplay::Negative,
        "exceptZero" => SignDisplay::ExceptZero,
        _ => SignDisplay::Auto,
    });
    let negative = value.sign() == Sign::Negative;
    let mut parts = decimal(tag, nu, a[10], &value)?;
    if special {
        parts.retain(|p| matches!(p.0, "minusSign" | "plusSign"));
        if text == "NaN" {
            parts.push(("nan", symbols["nan"].as_str().unwrap_or("NaN").into()));
        } else {
            parts.push((
                "infinity",
                symbols["infinity"].as_str().unwrap_or("∞").into(),
            ));
        }
    }
    let category = if special {
        "other"
    } else {
        plural(tag, &value)?
    };
    if !special && matches!(a[8], "scientific" | "engineering") {
        parts.push((
            "exponentSeparator",
            symbols["exponential"].as_str().unwrap_or("E").into(),
        ));
        for (kind, text) in decimal(tag, nu, "false", &Decimal::from(exp))? {
            parts.push((
                if kind == "minusSign" {
                    "exponentMinusSign"
                } else {
                    "exponentInteger"
                },
                text,
            ))
        }
    } else if exp > 0 && a[8] == "compact" {
        let mag = value.absolute.nonzero_magnitude_start() + exp;
        if let Some(pattern) = compact_pattern(&data, a[9], mag, category) {
            let layout = if let Some((prefix, suffix)) = pattern.split_once('0') {
                format!("{prefix}{{0}}{}", suffix.trim_start_matches('0'))
            } else {
                pattern.to_owned()
            }
            .replace('\'', "");
            parts = wrap(parts, &layout, "compact");
        }
    }
    match style {
        "currency" => currency(parts, a, &data["currencyFormats"], category, negative),
        "percent" => {
            let pattern = data["percentFormats"]["standard"]
                .as_str()
                .unwrap_or("#,##0%");
            let sign = symbols["percentSign"].as_str().unwrap_or("%");
            let space = if pattern.contains(' ') { " " } else { "" };
            let layout = if pattern.starts_with('%') {
                format!("{sign}{space}{{0}}")
            } else {
                format!("{{0}}{space}{sign}")
            };
            Ok(wrap(parts, &layout, "percentSign"))
        }
        "unit" => Ok(wrap(
            parts,
            &unit_pattern(tag, a[7], a[6], category)?,
            "unit",
        )),
        _ => Ok(parts),
    }
}

fn output(parts: Fields, source: Option<&str>) -> Vec<Value> {
    parts
        .into_iter()
        .map(|(kind, text)| {
            let mut part = json!({"t":kind,"v":text});
            if let Some(source) = source {
                part["src"] = json!(source);
            }
            part
        })
        .collect()
}
fn formatted(a: &[&str], inputs: &[&str]) -> Result {
    let first = format(inputs[1], a)?;
    let parts = if inputs.len() == 2 {
        output(first, None)
    } else {
        let last = format(inputs[3], a)?;
        let data = numbers(a[0], a[1])?;
        if first == last {
            let mut parts = vec![(
                "approximatelySign",
                data["symbols"]["approximatelySign"]
                    .as_str()
                    .unwrap_or("~")
                    .to_owned(),
            )];
            parts.extend(first);
            output(parts, Some("shared"))
        } else {
            let range = data["miscPatterns"]["range"].as_str().unwrap_or("{0}–{1}");
            let mut sep = range.replace("{0}", "").replace("{1}", "");
            if (a[2] == "currency" || last.first().is_some_and(|p| p.0.ends_with("Sign")))
                && sep.trim() == sep
            {
                sep = format!(" {sep} ");
            }
            let mut parts = output(first, Some("startRange"));
            parts.push(json!({"t":"literal","v":sep,"src":"shared"}));
            parts.extend(output(last, Some("endRange")));
            parts
        }
    };
    let text: String = parts.iter().filter_map(|part| part["v"].as_str()).collect();
    Ok(json!({"s":text,"p":parts}))
}

pub(super) fn call(op: &str, a: &[&str]) -> Result {
    match (op, a) {
        ("currencyDigits", [code]) => {
            Ok(json!({"digits":DATA["fractions"][code].as_u64().unwrap_or(2)}))
        }
        ("numberingSystemValid", [nu]) => {
            Ok(json!({"valid":DATA["digits"].get(nu.to_ascii_lowercase()).is_some()}))
        }
        ("numberingSystem", [tag, nu]) => Ok(json!({"nu":numbering(tag,&nu.to_ascii_lowercase())})),
        ("pluralLocale", [tag]) => Ok(
            json!({"locale":if DATA["pluralLocales"].as_array().unwrap().iter().any(|id|id==tag){tag}else{tag.split('-').next().unwrap_or(tag)}}),
        ),
        ("categories", [tag, kind]) => {
            let kind = if *kind == "ordinal" {
                PluralRuleType::Ordinal
            } else {
                PluralRuleType::Cardinal
            };
            let rules = PluralRules::try_new(parse(tag)?.into(), kind.into())
                .map_err(|_| "Unsupported plural rules")?;
            Ok(json!({"categories":rules.categories().map(name).collect::<Vec<_>>() }))
        }
        ("select", _) if a.len() == 15 => select(&a[2..], &a[..2]),
        ("selectRange", _) if a.len() == 17 => select(&a[4..], &a[..4]),
        ("format", _) if a.len() == 24 => formatted(&a[2..], &a[..2]),
        ("range", _) if a.len() == 26 => formatted(&a[4..], &a[..4]),
        _ => Err("Unknown Intl number operation"),
    }
}
