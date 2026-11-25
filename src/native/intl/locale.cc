// `locale` group: language tag canonicalization, matching, Intl.Locale data,
// supportedValuesOf, and String.prototype.toLocale{Lower,Upper}Case.
//
// Every operation returns complete JSON text.  ECMA grammar validation and
// option merging live in src/js/intl/core.js; this unit owns CLDR/ICU data.

#include "bridge.hpp"

#include <algorithm>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

#include <unicode/calendar.h>
#include <unicode/coll.h>
#include <unicode/dtptngen.h>
#include <unicode/locid.h>
#include <unicode/numsys.h>
#include <unicode/resbund.h>
#include <unicode/smpdtfmt.h>
#include <unicode/ucal.h>
#include <unicode/ucurr.h>
#include <unicode/udat.h>
#include <unicode/uenum.h>
#include <unicode/uloc.h>
#include <unicode/unistr.h>
#include <unicode/unumsys.h>
#include <unicode/uscript.h>
#include <unicode/utypes.h>

namespace njs_intl {
namespace {

using icu::Calendar;
using icu::Collator;
using icu::DateTimePatternGenerator;
using icu::Locale;
using icu::NumberingSystem;
using icu::StringEnumeration;
using icu::UnicodeString;

std::string tag_of(const Locale& locale) {
    UErrorCode status = U_ZERO_ERROR;
    std::string tag = locale.toLanguageTag<std::string>(status);
    if (U_FAILURE(status)) {
        return std::string();
    }
    return tag;
}

std::string default_tag() {
    static const std::string tag = [] {
        Locale locale = Locale::getDefault();
        std::string value = tag_of(locale);
        if (value.empty()) {
            value = "en-US";
        }
        // ICU reports the POSIX default as the Unicode extension
        // `-u-va-posix`; V8 exposes the plain locale to scripts.
        const std::string posix = "-u-va-posix";
        if (value.size() > posix.size() &&
            value.compare(value.size() - posix.size(), posix.size(), posix) == 0) {
            value.erase(value.size() - posix.size());
        }
        return value;
    }();
    return tag;
}

std::string strip_extensions(std::string_view tag) {
    // Unicode locale identifiers start with language[-script][-region]
    // [-variants]; the first singleton subtag begins all extensions.
    std::size_t start = 0;
    while (start < tag.size()) {
        std::size_t end = tag.find('-', start);
        if (end == std::string_view::npos) {
            end = tag.size();
        }
        if (end - start == 1 && start != 0) {
            return std::string(tag.substr(0, start - 1));
        }
        start = end + 1;
    }
    return std::string(tag);
}

std::string unicode_extension(std::string_view tag) {
    std::size_t position = tag.find("-u-");
    if (position == std::string_view::npos) {
        return std::string();
    }
    return std::string(tag.substr(position));
}

std::string canonical_type(const char* key, const std::string& value) {
    const char* mapped = uloc_toUnicodeLocaleType(key, value.c_str());
    if (mapped == nullptr || *mapped == '\0') {
        return value;
    }
    return mapped;
}

struct Available {
    std::vector<std::string> tags;
    std::unordered_set<std::string> lookup;

    Available() : tags(build_tags()), lookup(tags.begin(), tags.end()) {
        if (!lookup.count(default_tag())) {
            // The default locale always participates in matching even when
            // ICU's installed locale set omits it.
            tags.push_back(default_tag());
            lookup.insert(default_tag());
        }
    }

    static std::vector<std::string> build_tags() {
        std::vector<std::string> result;
        UErrorCode status = U_ZERO_ERROR;
        UEnumeration* values =
            uloc_openAvailableByType(ULOC_AVAILABLE_WITH_LEGACY_ALIASES, &status);
        if (values == nullptr || U_FAILURE(status)) {
            if (values != nullptr) {
                uenum_close(values);
            }
            result.push_back(default_tag());
            return result;
        }
        const char* id = nullptr;
        while ((id = uenum_next(values, nullptr, &status)) != nullptr) {
            char buffer[256];
            UErrorCode local = U_ZERO_ERROR;
            int32_t length = uloc_toLanguageTag(id, buffer, sizeof(buffer), 1, &local);
            if (U_FAILURE(local) || length <= 0) {
                continue;
            }
            result.emplace_back(buffer, static_cast<std::size_t>(length));
        }
        uenum_close(values);
        std::sort(result.begin(), result.end());
        result.erase(std::unique(result.begin(), result.end()), result.end());
        return result;
    }

    const std::string* best_available(const std::string& candidate) const {
        std::string current = candidate;
        for (;;) {
            auto found = lookup.find(current);
            if (found != lookup.end()) {
                return &*found;
            }
            if (current.empty()) {
                return nullptr;
            }
            std::size_t separator = current.rfind('-');
            if (separator == std::string::npos) {
                current.clear();
            } else {
                current.erase(separator);
            }
        }
    }

    std::string match_lookup(const std::string& candidate) const {
        const std::string* match = best_available(candidate);
        return match == nullptr ? std::string() : *match;
    }
};

const Available& available() {
    static const Available value;
    return value;
}

std::string resolve_json(std::string_view matcher, const Args& args,
                         std::size_t first_locale) {
    // Node 24 resolves both `lookup` and `best fit` with the ECMA lookup
    // algorithm over the ICU legacy-alias locale set; V8's implementation
    // returns the same locale for the two matchers in practice.
    (void)matcher;
    std::string matched;
    std::string extension;
    for (std::size_t index = first_locale; index < args.size(); ++index) {
        std::string requested(args[index]);
        std::string base = strip_extensions(requested);
        std::string candidate = available().match_lookup(base);
        if (!candidate.empty()) {
            matched = candidate;
            extension = unicode_extension(requested);
            break;
        }
    }
    if (matched.empty()) {
        matched = default_tag();
    }

    std::string out = "{\"locale\":";
    out += quote(matched + extension);
    out += ",\"dataLocale\":";
    out += quote(matched);
    out += '}';
    return out;
}

template <typename Enum>
std::vector<std::string> collect(Enum* enumeration, UErrorCode& status) {
    std::vector<std::string> result;
    if (enumeration == nullptr) {
        return result;
    }
    int32_t count = enumeration->count(status);
    if (U_FAILURE(status)) {
        delete enumeration;
        return result;
    }
    for (int32_t index = 0; index < count; ++index) {
        const UnicodeString* value = enumeration->snext(status);
        if (value == nullptr || U_FAILURE(status)) {
            break;
        }
        std::string utf8;
        value->toUTF8String(utf8);
        result.push_back(std::move(utf8));
    }
    delete enumeration;
    return result;
}

std::vector<std::string> keyword_values(const char* key, const Locale& locale,
                                        UBool commonly_used) {
    UErrorCode status = U_ZERO_ERROR;
    StringEnumeration* values =
        std::strcmp(key, "calendar") == 0
            ? Calendar::getKeywordValuesForLocale(key, locale, commonly_used, status)
            : Collator::getKeywordValuesForLocale(key, locale, commonly_used, status);
    return collect(values, status);
}

std::string canonical_calendar(const std::string& value) {
    return canonical_type("ca", value);
}

std::string canonical_collation(const std::string& value) {
    return canonical_type("co", value);
}

std::string values_json(std::string_view key) {
    std::vector<std::string> values;
    if (key == "calendar") {
        for (const std::string& value :
             keyword_values("calendar", Locale::getRoot(), false)) {
            const std::string canonical = canonical_calendar(value);
            // ECMA-402's era-monthcode required set does not include the
            // coarse `islamic` / `islamic-rgsa` identifiers; DateTimeFormat
            // resolves `islamic` to `islamic-civil`, so exposing them here
            // would make the enumeration inconsistent with formatting.
            if (canonical == "islamic" || canonical == "islamic-rgsa") {
                continue;
            }
            values.push_back(canonical);
        }
    } else if (key == "collation") {
        int32_t count = 0;
        const Locale* locales = Locale::getAvailableLocales(count);
        for (int32_t index = 0; index < count; ++index) {
            for (const std::string& value :
                 keyword_values("collation", locales[index], true)) {
                if (value == "standard" || value == "search") {
                    continue;
                }
                values.push_back(canonical_collation(value));
            }
        }
    } else if (key == "currency") {
        // Every ISO code known to ICU is a candidate; the JS layer keeps the
        // ones the installed DisplayNames backend actually resolves.
        UErrorCode status = U_ZERO_ERROR;
        UEnumeration* enumeration = ucurr_openISOCurrencies(UCURR_ALL, &status);
        const char* code = nullptr;
        while (enumeration != nullptr &&
               (code = uenum_next(enumeration, nullptr, &status)) != nullptr) {
            values.push_back(code);
        }
        if (enumeration != nullptr) {
            uenum_close(enumeration);
        }
    } else if (key == "numberingSystem") {
        UErrorCode status = U_ZERO_ERROR;
        UEnumeration* enumeration = unumsys_openAvailableNames(&status);
        const char* name = nullptr;
        while (enumeration != nullptr &&
               (name = uenum_next(enumeration, nullptr, &status)) != nullptr) {
            UErrorCode local = U_ZERO_ERROR;
            UNumberingSystem* system = unumsys_openByName(name, &local);
            if (system != nullptr) {
                UBool algorithmic = unumsys_isAlgorithmic(system);
                unumsys_close(system);
                if (U_SUCCESS(local) && algorithmic) {
                    continue;
                }
            }
            values.push_back(name);
        }
        if (enumeration != nullptr) {
            uenum_close(enumeration);
        }
    } else if (key == "timeZone") {
        UErrorCode status = U_ZERO_ERROR;
        UEnumeration* enumeration =
            ucal_openTimeZoneIDEnumeration(UCAL_ZONE_TYPE_CANONICAL, nullptr, nullptr,
                                           &status);
        const char* zone = nullptr;
        bool has_utc = false;
        while (enumeration != nullptr &&
               (zone = uenum_next(enumeration, nullptr, &status)) != nullptr) {
            if (std::strncmp(zone, "SystemV/", 8) == 0 ||
                std::strcmp(zone, "Etc/UTC") == 0 ||
                std::strcmp(zone, "Etc/GMT") == 0) {
                continue;
            }
            if (std::strcmp(zone, "UTC") == 0) {
                has_utc = true;
            }
            values.push_back(zone);
        }
        if (enumeration != nullptr) {
            uenum_close(enumeration);
        }
        if (!has_utc) {
            values.push_back("UTC");
        }
    } else if (key == "unit") {
        values = {"acre",       "bit",        "byte",       "celsius",
                  "centimeter", "day",        "degree",     "fahrenheit",
                  "fluid-ounce", "foot",      "gallon",     "gigabit",
                  "gigabyte",   "gram",       "hectare",    "hour",
                  "inch",       "kilobit",    "kilobyte",   "kilogram",
                  "kilometer",  "liter",      "megabit",    "megabyte",
                  "meter",      "microsecond", "mile",      "mile-scandinavian",
                  "milliliter", "millimeter", "millisecond", "minute",
                  "month",      "nanosecond", "ounce",      "percent",
                  "petabyte",   "pound",      "second",     "stone",
                  "terabit",    "terabyte",   "week",       "yard",
                  "year"};
    } else {
        return error("RangeError", "Invalid key : " + std::string(key));
    }

    std::sort(values.begin(), values.end());
    values.erase(std::unique(values.begin(), values.end()), values.end());
    return string_array(values);
}

std::string localized_values(std::string_view op, const Args& args) {
    if (args.empty()) {
        return error("TypeError", "Intl locale operation requires a locale");
    }
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = parse_locale(args[0], status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }

    if (op == "calendar" || op == "collations" || op == "hourCycles" ||
        op == "numberingSystems") {
        const char* keyword = op == "calendar" ? "ca"
                              : op == "collations" ? "co"
                              : op == "hourCycles" ? "hc"
                                                   : "nu";
        UErrorCode local = U_ZERO_ERROR;
        std::string explicit_value =
            locale.getUnicodeKeywordValue<std::string>(keyword, local);
        if (U_SUCCESS(local) && !explicit_value.empty()) {
            if (op == "calendar") {
                explicit_value = canonical_calendar(explicit_value);
            } else if (op == "collations") {
                explicit_value = canonical_collation(explicit_value);
            } else if (op == "hourCycles") {
                if (explicit_value == "h11" || explicit_value == "h12" ||
                    explicit_value == "h23" || explicit_value == "h24") {
                    return string_array({explicit_value});
                }
            }
            return string_array({explicit_value});
        }
    }

    if (op == "calendar") {
        std::vector<std::string> values;
        for (const std::string& value :
             keyword_values("calendar", locale, true)) {
            values.push_back(canonical_calendar(value));
        }
        return string_array(values);
    }
    if (op == "collations") {
        std::vector<std::string> values;
        for (const std::string& value :
             keyword_values("collation", locale, true)) {
            if (value == "standard" || value == "search") {
                continue;
            }
            values.push_back(canonical_collation(value));
        }
        std::sort(values.begin(), values.end());
        values.erase(std::unique(values.begin(), values.end()), values.end());
        return string_array(values);
    }
    if (op == "hourCycles") {
        UErrorCode local = U_ZERO_ERROR;
        std::unique_ptr<DateTimePatternGenerator> generator(
            DateTimePatternGenerator::createInstance(locale, local));
        if (generator == nullptr || U_FAILURE(local)) {
            return error("RangeError", "Internal error. Icu error.");
        }
        UDateFormatHourCycle cycle = generator->getDefaultHourCycle(local);
        if (U_FAILURE(local)) {
            return error("RangeError", "Internal error. Icu error.");
        }
        const char* value = "h12";
        switch (cycle) {
        case UDAT_HOUR_CYCLE_11:
            value = "h11";
            break;
        case UDAT_HOUR_CYCLE_12:
            value = "h12";
            break;
        case UDAT_HOUR_CYCLE_23:
            value = "h23";
            break;
        case UDAT_HOUR_CYCLE_24:
            value = "h24";
            break;
        }
        return string_array({value});
    }
    if (op == "numberingSystems") {
        UErrorCode local = U_ZERO_ERROR;
        UNumberingSystem* system = unumsys_open(locale.getName(), &local);
        if (system == nullptr || U_FAILURE(local)) {
            return error("Error", "ICU numbering system unavailable");
        }
        std::string name = unumsys_getName(system);
        unumsys_close(system);
        return string_array({name});
    }
    if (op == "textInfo") {
        UErrorCode script_status = U_ZERO_ERROR;
        Locale maximal = locale;
        std::string script = locale.getScript();
        if (script.empty()) {
            maximal.addLikelySubtags(script_status);
            if (U_FAILURE(script_status)) {
                return "{}";
            }
            script = maximal.getScript();
        }
        if (script.empty()) {
            return "{}";
        }
        UScriptCode codes[1] = {USCRIPT_INVALID_CODE};
        int32_t count = uscript_getCode(script.c_str(), codes, 1, &script_status);
        if (U_FAILURE(script_status) || count <= 0 ||
            codes[0] == USCRIPT_INVALID_CODE) {
            return "{}";
        }
        const UScriptCode code = codes[0];
        if (code == USCRIPT_COMMON || code == USCRIPT_INHERITED ||
            code == USCRIPT_UNKNOWN || code == USCRIPT_UNWRITTEN_LANGUAGES ||
            code == USCRIPT_BRAILLE) {
            return "{}";
        }
        const char* direction =
            (code == USCRIPT_ARABIC_NASTALIQ || uscript_isRightToLeft(code)) ? "rtl"
                                                                             : "ltr";
        std::string out = "{\"direction\":";
        out += quote(direction);
        out += '}';
        return out;
    }
    if (op == "weekInfo") {
        UErrorCode local = U_ZERO_ERROR;
        std::unique_ptr<Calendar> calendar(Calendar::createInstance(locale, local));
        if (calendar == nullptr || U_FAILURE(local)) {
            return error("Error", "ICU calendar unavailable");
        }
        int32_t first = calendar->getFirstDayOfWeek();
        std::vector<int32_t> weekend;
        for (int32_t day = 1; day <= 7; ++day) {
            UErrorCode day_status = U_ZERO_ERROR;
            int32_t type =
                calendar->getDayOfWeekType(static_cast<UCalendarDaysOfWeek>(day),
                                           day_status);
            if (U_FAILURE(day_status)) {
                continue;
            }
            if (type == UCAL_WEEKEND || type == UCAL_WEEKEND_ONSET ||
                type == UCAL_WEEKEND_CEASE) {
                // ICU numbers Sunday=1; ECMA uses ISO Monday=1, Sunday=7.
                int32_t iso = ((day + 5) % 7) + 1;
                weekend.push_back(iso);
            }
        }
        std::sort(weekend.begin(), weekend.end());
        int32_t first_iso = ((first + 5) % 7) + 1;
        std::string out = "{\"firstDay\":";
        out += std::to_string(first_iso);
        out += ",\"weekend\":";
        out += number_array(weekend);
        out += '}';
        return out;
    }
    if (op == "timeZones") {
        std::string region = locale.getCountry();
        if (region.empty()) {
            return "null";
        }
        UErrorCode local = U_ZERO_ERROR;
        UEnumeration* enumeration = ucal_openTimeZoneIDEnumeration(
            UCAL_ZONE_TYPE_CANONICAL, region.c_str(), nullptr, &local);
        std::vector<std::string> zones;
        const char* zone = nullptr;
        while (enumeration != nullptr &&
               (zone = uenum_next(enumeration, nullptr, &local)) != nullptr) {
            zones.push_back(zone);
        }
        if (enumeration != nullptr) {
            uenum_close(enumeration);
        }
        std::sort(zones.begin(), zones.end());
        zones.erase(std::unique(zones.begin(), zones.end()), zones.end());
        return string_array(zones);
    }
    return error("Error", "Unknown Intl locale operation: " + std::string(op));
}

std::string case_map(std::string_view op, const Args& args) {
    if (args.size() < 2) {
        return error("TypeError", "Intl case mapping requires a locale and text");
    }
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = parse_locale(args[0], status);
    if (U_FAILURE(status)) {
        locale = Locale::getRoot();
    }
    UnicodeString text = from_hex(args[1]);
    if (op == "toLower") {
        text.toLower(locale);
    } else {
        text.toUpper(locale);
    }
    return quote16(text);
}

} // namespace

std::string locale(std::string_view op, const Args& args) {
    if (op == "canonical" || op == "maximize" || op == "minimize") {
        if (args.empty()) {
            return error("RangeError", "Incorrect locale information provided");
        }
        UErrorCode status = U_ZERO_ERROR;
        Locale parsed = parse_locale(args[0], status);
        if (U_FAILURE(status)) {
            return error("RangeError", "Incorrect locale information provided");
        }
        if (op == "maximize") {
            parsed.addLikelySubtags(status);
        } else if (op == "minimize") {
            parsed.minimizeSubtags(status);
        } else {
            // CLDR alias rules (language/territory/script/subdivision) are
            // part of CanonicalizeUnicodeLocaleId for ECMA-402.
            parsed.canonicalize(status);
        }
        if (U_FAILURE(status)) {
            return error("RangeError", "Incorrect locale information provided");
        }
        std::string tag = tag_of(parsed);
        if (U_FAILURE(status) || tag.empty()) {
            return error("RangeError", "Incorrect locale information provided");
        }
        return quote(tag);
    }
    if (op == "default") {
        return quote(default_tag());
    }
    if (op == "resolve") {
        if (args.empty()) {
            return error("TypeError", "Intl resolve requires a locale matcher");
        }
        return resolve_json(args[0], args, 1);
    }
    if (op == "supported") {
        std::vector<std::string> supported;
        for (std::size_t index = 0; index < args.size(); ++index) {
            std::string requested(args[index]);
            std::string base = strip_extensions(requested);
            if (available().best_available(base) != nullptr) {
                supported.push_back(requested);
            }
        }
        return string_array(supported);
    }
    if (op == "values") {
        if (args.empty()) {
            return error("RangeError", "Invalid key : undefined");
        }
        return values_json(args[0]);
    }
    if (op == "type") {
        if (args.size() < 2) {
            return error("TypeError", "Intl type canonicalization requires a key and value");
        }
        const char* mapped =
            uloc_toUnicodeLocaleType(std::string(args[0]).c_str(),
                                     std::string(args[1]).c_str());
        return quote(mapped == nullptr || *mapped == '\0' ? std::string(args[1])
                                                           : std::string(mapped));
    }
    if (op == "toLower" || op == "toUpper") {
        return case_map(op, args);
    }
    return localized_values(op, args);
}

} // namespace njs_intl
