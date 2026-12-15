use super::*;
use icu::collator::{
    options::{AlternateHandling, CaseLevel, CollatorOptions, Strength},
    preferences::CollationCaseFirst,
    Collator,
};
use icu::segmenter::{GraphemeClusterSegmenter, SentenceSegmenter, WordSegmenter};

// Tailorings in ICU4X's compiled collation metadata. ICU accepts unknown
// names via fallback, so ResolveLocale must check availability separately.
pub(super) const COLLATIONS: &[&str] = &[
    "compat", "dict", "emoji", "eor", "phonebk", "pinyin", "stroke", "trad", "unihan", "zhuyin",
];
pub(super) fn collations(tag: &str) -> Vec<&'static str> {
    let lang = tag.split('-').next().unwrap_or("");
    COLLATIONS
        .iter()
        .copied()
        .filter(|v| match *v {
            "emoji" | "eor" => true,
            "compat" => lang == "ar",
            "dict" => lang == "si",
            "phonebk" => lang == "de",
            "trad" => matches!(lang, "es" | "sv" | "fi" | "bn" | "kn" | "vi"),
            "unihan" => matches!(lang, "ja" | "ko" | "zh" | "yue"),
            "pinyin" | "stroke" | "zhuyin" => matches!(lang, "zh" | "yue"),
            _ => false,
        })
        .collect()
}

fn resolve(a: &[&str]) -> Result {
    let supported = collations(a[0]);
    let option = a[4].to_ascii_lowercase();
    let co = if a[9] == "search" || matches!(option.as_str(), "standard" | "default" | "search") {
        ""
    } else if supported.contains(&option.as_str()) {
        &option
    } else if supported.contains(&a[1]) {
        a[1]
    } else {
        ""
    };
    let lang = a[0].split('-').next().unwrap_or("");
    let traditional =
        a[0].contains("-Hant") || matches!(a[0], "zh-TW" | "zh-MO" | "zh-HK") || lang == "yue";
    let default = if traditional { "stroke" } else { "pinyin" };
    let collation = if co.is_empty() || co == default {
        "default"
    } else {
        co
    };
    let numeric = if a[6] == "none" { a[2] } else { a[6] } == "true";
    let defaults = Collator::try_new(parse(a[0])?.into(), CollatorOptions::default())
        .map_err(|_| "Unsupported collation")?
        .resolved_options();
    let case_first = match (a[7], a[3]) {
        ("none", "none") => match defaults.case_first {
            CollationCaseFirst::Upper => "upper",
            CollationCaseFirst::Lower => "lower",
            _ => "false",
        },
        ("none", kf) => kf,
        (kf, _) => kf,
    };
    let ignore = if a[8] == "none" {
        defaults.alternate_handling == AlternateHandling::Shifted
    } else {
        a[8] == "true"
    };
    Ok(
        json!({"co":co,"caseFirst":case_first,"ignorePunctuation":ignore,"numeric":numeric,"collation":collation}),
    )
}

fn compare(a: &[&str]) -> Result {
    let base = a[0];
    let mut tag = format!("{}-u-kf-{}-kn-{}", base, a[6], a[5]);
    let co = if a[2] == "search" { "search" } else { a[1] };
    if !co.is_empty() {
        tag.push_str("-co-");
        tag.push_str(co);
    }
    let mut opt = CollatorOptions::default();
    opt.strength = Some(match a[3] {
        "base" | "case" => Strength::Primary,
        "accent" => Strength::Secondary,
        _ => Strength::Tertiary,
    });
    opt.case_level = Some(if a[3] == "case" {
        CaseLevel::On
    } else {
        CaseLevel::Off
    });
    opt.alternate_handling = Some(if a[4] == "true" {
        AlternateHandling::Shifted
    } else {
        AlternateHandling::NonIgnorable
    });
    let collator =
        Collator::try_new(parse(&tag)?.into(), opt).map_err(|_| "Unsupported collation")?;
    Ok(json!(
        collator.compare_utf16(&utf16(a[7])?, &utf16(a[8])?) as i8
    ))
}

pub(super) fn call(op: &str, a: &[&str]) -> Result {
    match (op, a) {
        ("resolve", _) if a.len() == 10 => resolve(a),
        ("collate", _) if a.len() == 9 => compare(a),
        ("segment", [hex, kind, _]) => {
            let units = utf16(hex)?;
            let mut words = vec![];
            let boundaries: Vec<usize> = match *kind {
                "grapheme" => GraphemeClusterSegmenter::new()
                    .segment_utf16(&units)
                    .collect(),
                "sentence" => SentenceSegmenter::new(Default::default())
                    .segment_utf16(&units)
                    .collect(),
                "word" => {
                    let mut iter =
                        WordSegmenter::new_auto(Default::default()).segment_utf16(&units);
                    let mut result = Vec::new();
                    while let Some(i) = iter.next() {
                        if i != 0 {
                            words.push(iter.is_word_like());
                        }
                        result.push(i);
                    }
                    result
                }
                _ => return Err("Unknown granularity"),
            };
            Ok(json!({"boundaries":boundaries,"wordLike":words}))
        }
        _ => Err("Unknown Intl text operation"),
    }
}
