// Intl.Collator and Intl.Segmenter backend.
//
// The JavaScript wrappers own all spec-level option normalization and ordinal
// bookkeeping.  This translation unit only translates already-normalized
// configuration into ICU collators and break iterators, and returns JSON.
//
// Collators are cached per-thread keyed by their exact ICU configuration.  ICU
// collator objects may not be mutated after they are published to the cache;
// the cache is per-thread so no cross-thread sharing or synchronization is
// needed (each QuickJS realm/worker runs on its own thread).

#include "bridge.hpp"

#include <unicode/brkiter.h>
#include <unicode/coll.h>
#include <unicode/locid.h>
#include <unicode/ucol.h>
#include <unicode/uenum.h>
#include <unicode/unistr.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace njs_intl {
namespace {

bool is_ascii_alnum(unsigned char value) {
    return (value >= '0' && value <= '9') || (value >= 'a' && value <= 'z') ||
           (value >= 'A' && value <= 'Z');
}

std::string ascii_lower(std::string_view value) {
    std::string out(value);
    for (char& ch : out) {
        if (ch >= 'A' && ch <= 'Z') {
            ch = static_cast<char>(ch - 'A' + 'a');
        }
    }
    return out;
}

// ICU's collation keyword values use the long/legacy spellings, while the
// Unicode canonical collation type identifiers (and ECMA-402's supported
// values) use the short spellings.
std::string canonical_collation(std::string_view raw) {
    std::string value = ascii_lower(raw);
    if (value == "phonebook") {
        return "phonebk";
    }
    if (value == "traditional") {
        return "trad";
    }
    if (value == "dictionary") {
        return "dict";
    }
    return value;
}

bool is_default_collation(std::string_view value) {
    return value.empty() || value == "standard" || value == "search" ||
           value == "default";
}

// Unicode `unicode_locale_type` accepted by the Collator `collation` option in
// V8 is a single 3..8 character alphanumeric subtag.
bool is_well_formed_collation(std::string_view value) {
    if (value.size() < 3 || value.size() > 8) {
        return false;
    }
    for (unsigned char ch : value) {
        if (!is_ascii_alnum(ch)) {
            return false;
        }
    }
    return true;
}

std::vector<std::string> collation_values_for_locale(
    const std::string& locale) {
    std::vector<std::string> result;
    UErrorCode status = U_ZERO_ERROR;
    UEnumeration* values =
        ucol_getKeywordValuesForLocale("collation", locale.c_str(), false,
                                       &status);
    if (U_FAILURE(status) || values == nullptr) {
        if (values != nullptr) {
            uenum_close(values);
        }
        return result;
    }
    for (;;) {
        int32_t length = 0;
        const char* value = uenum_next(values, &length, &status);
        if (U_FAILURE(status) || value == nullptr) {
            break;
        }
        std::string canonical = canonical_collation(
            std::string_view(value, static_cast<std::size_t>(length)));
        if (is_default_collation(canonical)) {
            continue;
        }
        if (std::find(result.begin(), result.end(), canonical) ==
            result.end()) {
            result.push_back(std::move(canonical));
        }
    }
    uenum_close(values);
    return result;
}

bool locale_supports_collation(const std::string& locale,
                               const std::string& collation) {
    std::vector<std::string> values = collation_values_for_locale(locale);
    return std::find(values.begin(), values.end(), collation) != values.end();
}

std::string icu_locale_tag(const std::string& base,
                           std::string_view collation,
                           std::string_view case_first,
                           std::string_view numeric) {
    std::vector<std::string> keys;
    if (!collation.empty()) {
        keys.push_back("co-" + std::string(collation));
    }
    if (case_first != "none" && !case_first.empty()) {
        keys.push_back("kf-" + std::string(case_first));
    }
    if (numeric == "true") {
        keys.push_back("kn");
    } else if (numeric == "false") {
        keys.push_back("kn-false");
    }
    if (keys.empty()) {
        return base;
    }
    std::string tag = base;
    tag += "-u-";
    for (std::size_t index = 0; index < keys.size(); ++index) {
        if (index != 0) {
            tag.push_back('-');
        }
        tag += keys[index];
    }
    return tag;
}

std::string actual_collation(const UCollator* collator) {
    UErrorCode status = U_ZERO_ERROR;
    const char* locale =
        ucol_getLocaleByType(collator, ULOC_ACTUAL_LOCALE, &status);
    if (U_FAILURE(status) || locale == nullptr) {
        return "default";
    }
    std::string tag(locale);
    std::size_t keyword = tag.find("@collation=");
    if (keyword == std::string::npos) {
        return "default";
    }
    std::string raw = tag.substr(keyword + std::strlen("@collation="));
    std::size_t end = raw.find_first_of(",;@");
    if (end != std::string::npos) {
        raw.resize(end);
    }
    raw = canonical_collation(raw);
    if (is_default_collation(raw)) {
        return "default";
    }
    return raw;
}

UColAttributeValue sensitivity_value(std::string_view sensitivity) {
    if (sensitivity == "base") {
        return UCOL_PRIMARY;
    }
    if (sensitivity == "accent") {
        return UCOL_SECONDARY;
    }
    // ECMA-402 "case" sensitivity ignores accents but distinguishes case.
    // ICU expresses that as primary strength with the case level enabled.
    if (sensitivity == "case") {
        return UCOL_PRIMARY;
    }
    return UCOL_TERTIARY;
}

bool sensitivity_uses_case_level(std::string_view sensitivity) {
    return sensitivity == "case";
}

UColAttributeValue case_first_value(std::string_view value) {
    if (value == "upper") {
        return UCOL_UPPER_FIRST;
    }
    if (value == "lower") {
        return UCOL_LOWER_FIRST;
    }
    return UCOL_OFF;
}

std::string case_first_name(UColAttributeValue value) {
    if (value == UCOL_UPPER_FIRST) {
        return "upper";
    }
    if (value == UCOL_LOWER_FIRST) {
        return "lower";
    }
    return "false";
}

struct CollatorCacheKey {
    std::string locale;
    std::string sensitivity;
    std::string ignore_punctuation;
    std::string numeric;
    std::string case_first;

    bool operator==(const CollatorCacheKey& other) const {
        return locale == other.locale && sensitivity == other.sensitivity &&
               ignore_punctuation == other.ignore_punctuation &&
               numeric == other.numeric && case_first == other.case_first;
    }
};

struct CollatorCacheKeyHash {
    std::size_t operator()(const CollatorCacheKey& key) const {
        std::size_t hash = std::hash<std::string>{}(key.locale);
        auto mix = [&hash](const std::string& value) {
            hash ^= std::hash<std::string>{}(value) + 0x9e3779b97f4a7c15ULL +
                    (hash << 6) + (hash >> 2);
        };
        mix(key.sensitivity);
        mix(key.ignore_punctuation);
        mix(key.numeric);
        mix(key.case_first);
        return hash;
    }
};

constexpr std::size_t kCollatorCacheLimit = 64;

std::string collator_cache_key_string(const CollatorCacheKey& key) {
    std::string out;
    out.reserve(key.locale.size() + key.sensitivity.size() +
                key.ignore_punctuation.size() + key.numeric.size() +
                key.case_first.size() + 8);
    out += key.locale;
    out.push_back('\x1f');
    out += key.sensitivity;
    out.push_back('\x1f');
    out += key.ignore_punctuation;
    out.push_back('\x1f');
    out += key.numeric;
    out.push_back('\x1f');
    out += key.case_first;
    return out;
}

std::shared_ptr<icu::Collator> make_collator(const std::string& locale_tag,
                                             std::string_view sensitivity,
                                             std::string_view ignore_punctuation,
                                             std::string_view numeric,
                                             std::string_view case_first,
                                             UErrorCode& status) {
    icu::Locale locale = parse_locale(locale_tag, status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    std::unique_ptr<icu::Collator> collator(
        icu::Collator::createInstance(locale, status));
    if (U_FAILURE(status) || collator == nullptr) {
        return nullptr;
    }
    collator->setAttribute(UCOL_STRENGTH, sensitivity_value(sensitivity),
                           status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    collator->setAttribute(UCOL_CASE_LEVEL,
                           sensitivity_uses_case_level(sensitivity) ? UCOL_ON
                                                                   : UCOL_OFF,
                           status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    // Canonically equivalent strings must compare equal (ECMA-402 and
    // Test262).  ICU leaves normalization off by default; V8 enables it.
    collator->setAttribute(UCOL_DECOMPOSITION_MODE, UCOL_ON, status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    collator->setAttribute(UCOL_CASE_FIRST, case_first_value(case_first),
                           status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    collator->setAttribute(
        UCOL_NUMERIC_COLLATION,
        numeric == "true" ? UCOL_ON : UCOL_OFF, status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    collator->setAttribute(UCOL_ALTERNATE_HANDLING,
                           ignore_punctuation == "true" ? UCOL_SHIFTED
                                                        : UCOL_NON_IGNORABLE,
                           status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    return std::shared_ptr<icu::Collator>(collator.release());
}

std::shared_ptr<icu::Collator> cached_collator(
    const CollatorCacheKey& key, const std::string& locale_tag,
    std::string_view sensitivity, std::string_view ignore_punctuation,
    std::string_view numeric, std::string_view case_first,
    UErrorCode& status) {
    // A per-thread cache avoids publishing ICU collator state across QuickJS
    // worker threads; callers always run on the context-owning thread.
    static thread_local std::unordered_map<
        std::string, std::pair<CollatorCacheKey, std::shared_ptr<icu::Collator>>>
        cache;

    const std::string cache_key = collator_cache_key_string(key);
    auto found = cache.find(cache_key);
    if (found != cache.end()) {
        return found->second.second;
    }
    std::shared_ptr<icu::Collator> collator =
        make_collator(locale_tag, sensitivity, ignore_punctuation, numeric,
                      case_first, status);
    if (U_FAILURE(status) || collator == nullptr) {
        return nullptr;
    }
    if (cache.size() >= kCollatorCacheLimit) {
        cache.clear();
    }
    cache.emplace(cache_key, std::make_pair(key, collator));
    return collator;
}

bool is_state(std::string_view value,
              std::initializer_list<std::string_view> allowed) {
    for (std::string_view candidate : allowed) {
        if (value == candidate) {
            return true;
        }
    }
    return false;
}

// Resolves the collation type selected for the locale's Unicode extension and
// the actual collation used by ICU.  When `usage` is "search", ICU's search
// collation is selected internally and no locale extension is reported,
// matching V8/Node.
std::string resolve_collation(const std::string& locale,
                              std::string_view usage,
                              std::string_view extension_collation,
                              std::string_view explicit_collation,
                              bool has_explicit_collation) {
    if (usage == "search") {
        return std::string();
    }
    if (has_explicit_collation) {
        std::string requested = ascii_lower(explicit_collation);
        // "standard", "search", and "default" explicitly request the default
        // collation, so they also suppress a locale extension value.
        if (is_default_collation(requested)) {
            return std::string();
        }
        if (locale_supports_collation(locale, requested)) {
            return requested;
        }
        // An unsupported explicit value falls through to the locale's own
        // extension, matching ECMA-402's ResolveLocale behavior.
    }
    std::string extension = ascii_lower(extension_collation);
    if (is_default_collation(extension)) {
        return std::string();
    }
    if (locale_supports_collation(locale, extension)) {
        return extension;
    }
    return std::string();
}

std::string text_resolve(const Args& args) {
    if (args.size() < 10) {
        return error("TypeError", "invalid Intl text resolve arguments");
    }
    const std::string base(args[0]);
    const std::string extension_collation(args[1]);
    const std::string extension_numeric(args[2]);
    const std::string extension_case_first(args[3]);
    const std::string explicit_collation(args[4]);
    const bool has_explicit_collation = args[5] == "1";
    const std::string explicit_numeric(args[6]);
    const std::string explicit_case_first(args[7]);
    const std::string explicit_ignore_punctuation(args[8]);
    const std::string usage(args[9]);

    if (!is_state(usage, {"sort", "search"}) ||
        !is_state(extension_numeric, {"none", "true", "false"}) ||
        !is_state(extension_case_first,
                  {"none", "upper", "lower", "false"}) ||
        !is_state(explicit_numeric, {"none", "true", "false"}) ||
        !is_state(explicit_case_first,
                  {"none", "upper", "lower", "false"}) ||
        !is_state(explicit_ignore_punctuation, {"none", "true", "false"})) {
        return error("TypeError", "invalid Intl text resolve arguments");
    }
    if (has_explicit_collation &&
        !is_well_formed_collation(explicit_collation)) {
        return error("RangeError",
                     "Invalid collation : " + explicit_collation);
    }

    const std::string selected =
        resolve_collation(base, usage, extension_collation, explicit_collation,
                          has_explicit_collation);
    const std::string internal_collation =
        usage == "search" ? std::string("search") : selected;
    const std::string locale_tag =
        icu_locale_tag(base, internal_collation, extension_case_first,
                       extension_numeric);

    UErrorCode status = U_ZERO_ERROR;
    icu::Locale locale = parse_locale(locale_tag, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    std::unique_ptr<icu::Collator> collator(
        icu::Collator::createInstance(locale, status));
    if (U_FAILURE(status) || collator == nullptr) {
        return error("Error", "Unable to create collator");
    }
    if (explicit_numeric != "none") {
        collator->setAttribute(
            UCOL_NUMERIC_COLLATION,
            explicit_numeric == "true" ? UCOL_ON : UCOL_OFF, status);
        if (U_FAILURE(status)) {
            return error("Error", "Unable to configure collator");
        }
    }
    if (explicit_case_first != "none") {
        collator->setAttribute(UCOL_CASE_FIRST,
                               case_first_value(explicit_case_first), status);
        if (U_FAILURE(status)) {
            return error("Error", "Unable to configure collator");
        }
    }
    if (explicit_ignore_punctuation != "none") {
        collator->setAttribute(
            UCOL_ALTERNATE_HANDLING,
            explicit_ignore_punctuation == "true" ? UCOL_SHIFTED
                                                  : UCOL_NON_IGNORABLE,
            status);
        if (U_FAILURE(status)) {
            return error("Error", "Unable to configure collator");
        }
    }

    const bool numeric = collator->getAttribute(UCOL_NUMERIC_COLLATION, status) ==
                         UCOL_ON;
    if (U_FAILURE(status)) {
        return error("Error", "Unable to query collator");
    }
    const std::string case_first =
        case_first_name(collator->getAttribute(UCOL_CASE_FIRST, status));
    if (U_FAILURE(status)) {
        return error("Error", "Unable to query collator");
    }
    const bool ignore_punctuation =
        collator->getAttribute(UCOL_ALTERNATE_HANDLING, status) ==
        UCOL_SHIFTED;
    if (U_FAILURE(status)) {
        return error("Error", "Unable to query collator");
    }
    const std::string collation =
        actual_collation(collator->toUCollator());

    std::string out = object_start();
    std::size_t count = 0;
    object_field(out, count, "co", quote(selected));
    object_field(out, count, "kn", quote(extension_numeric));
    object_field(out, count, "kf", quote(extension_case_first));
    object_field(out, count, "collation", quote(collation));
    object_field(out, count, "numeric", bool_value(numeric));
    object_field(out, count, "caseFirst", quote(case_first));
    object_field(out, count, "ignorePunctuation",
                 bool_value(ignore_punctuation));
    out.push_back('}');
    return out;
}

std::string text_collate(const Args& args) {
    if (args.size() < 11) {
        return error("TypeError", "invalid Intl text collate arguments");
    }
    const std::string base(args[0]);
    const std::string selected_collation(args[1]);
    const std::string extension_numeric(args[2]);
    const std::string extension_case_first(args[3]);
    const std::string usage(args[4]);
    const std::string sensitivity(args[5]);
    const std::string ignore_punctuation(args[6]);
    const std::string numeric(args[7]);
    const std::string case_first(args[8]);

    if (!is_state(usage, {"sort", "search"}) ||
        !is_state(sensitivity, {"base", "accent", "case", "variant"}) ||
        !is_state(ignore_punctuation, {"true", "false"}) ||
        !is_state(numeric, {"true", "false"}) ||
        !is_state(case_first, {"upper", "lower", "false"}) ||
        !is_state(extension_numeric, {"none", "true", "false"}) ||
        !is_state(extension_case_first, {"none", "upper", "lower", "false"})) {
        return error("TypeError", "invalid Intl text collate arguments");
    }

    const std::string internal_collation =
        usage == "search" ? std::string("search") : selected_collation;
    const std::string locale_tag =
        icu_locale_tag(base, internal_collation, extension_case_first,
                       extension_numeric);

    CollatorCacheKey key{locale_tag, sensitivity, ignore_punctuation, numeric,
                         case_first};
    UErrorCode status = U_ZERO_ERROR;
    std::shared_ptr<icu::Collator> collator =
        cached_collator(key, locale_tag, sensitivity, ignore_punctuation, numeric,
                        case_first, status);
    if (U_FAILURE(status) || collator == nullptr) {
        return error("Error", "Unable to create collator");
    }

    const icu::UnicodeString left = from_hex(args[9]);
    const icu::UnicodeString right = from_hex(args[10]);
    icu::Collator::EComparisonResult result =
        collator->compare(left, right);
    int value = 0;
    if (result == icu::Collator::LESS) {
        value = -1;
    } else if (result == icu::Collator::GREATER) {
        value = 1;
    }
    return std::to_string(value);
}

std::string text_segment(const Args& args) {
    if (args.size() < 3) {
        return error("TypeError", "invalid Intl text segment arguments");
    }
    const std::string granularity(args[1]);
    const std::string locale_tag(args[2]);
    if (!is_state(granularity, {"grapheme", "word", "sentence"})) {
        return error("RangeError", "invalid segmenter granularity");
    }
    const icu::UnicodeString input = from_hex(args[0]);

    UErrorCode status = U_ZERO_ERROR;
    icu::Locale locale = parse_locale(locale_tag, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    std::unique_ptr<icu::BreakIterator> iterator;
    if (granularity == "word") {
        iterator.reset(icu::BreakIterator::createWordInstance(locale, status));
    } else if (granularity == "sentence") {
        iterator.reset(
            icu::BreakIterator::createSentenceInstance(locale, status));
    } else {
        iterator.reset(
            icu::BreakIterator::createCharacterInstance(locale, status));
    }
    if (U_FAILURE(status) || iterator == nullptr) {
        return error("Error", "Unable to create break iterator");
    }
    iterator->setText(input);
    if (U_FAILURE(status)) {
        return error("Error", "Unable to segment input");
    }

    std::vector<int32_t> boundaries;
    for (int32_t boundary = iterator->first();
         boundary != icu::BreakIterator::DONE;
         boundary = iterator->next()) {
        boundaries.push_back(boundary);
    }
    if (boundaries.empty() || boundaries.front() != 0) {
        boundaries.insert(boundaries.begin(), 0);
    }

    std::vector<bool> word_like;
    if (granularity == "word") {
        word_like.reserve(boundaries.size() > 0 ? boundaries.size() - 1 : 0);
        for (std::size_t index = 0; index + 1 < boundaries.size(); ++index) {
            const int32_t start = boundaries[index];
            const int32_t following = iterator->following(start);
            int32_t rule_status = UBRK_WORD_NONE;
            if (following != icu::BreakIterator::DONE) {
                rule_status = iterator->getRuleStatus();
            }
            word_like.push_back(rule_status != UBRK_WORD_NONE);
        }
    }

    std::string out = object_start();
    std::size_t count = 0;
    object_field(out, count, "boundaries", number_array(boundaries));
    std::string likes = "[";
    for (std::size_t index = 0; index < word_like.size(); ++index) {
        if (index != 0) {
            likes.push_back(',');
        }
        likes += bool_value(word_like[index]);
    }
    likes.push_back(']');
    object_field(out, count, "wordLike", likes);
    out.push_back('}');
    return out;
}

} // namespace

std::string text(std::string_view op, const Args& args) {
    if (op == "resolve") {
        return text_resolve(args);
    }
    if (op == "collate") {
        return text_collate(args);
    }
    if (op == "segment") {
        return text_segment(args);
    }
    return error("Error",
                 "unknown Intl text operation: " + std::string(op));
}

} // namespace njs_intl
