// Intl.ListFormat, Intl.RelativeTimeFormat and Intl.DisplayNames backend.
//
// The JavaScript layer performs the ECMA-402 observable work (argument
// coercion, StringListFromIterable, singular-unit validation, option reads and
// brand checks) and calls into this file through `njs_intl::names`.
//
// Every operation takes a fully resolved locale (BCP 47, possibly carrying
// Unicode extension values) plus the normalized option strings.  ICU objects
// are created per call and released with RAII; no ICU pointer escapes.

#include "bridge.hpp"

#include <unicode/dcfmtsym.h>
#include <unicode/decimfmt.h>
#include <unicode/dtptngen.h>
#include <unicode/formattedvalue.h>
#include <unicode/listformatter.h>
#include <unicode/locdspnm.h>
#include <unicode/numfmt.h>
#include <unicode/numsys.h>
#include <unicode/reldatefmt.h>
#include <unicode/udatpg.h>
#include <unicode/udisplaycontext.h>
#include <unicode/ulistformatter.h>
#include <unicode/ureldatefmt.h>

#include <charconv>
#include <cmath>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace njs_intl {
namespace {

constexpr std::string_view kInvalidArgument = "invalid_argument";
constexpr std::string_view kInvalidUnit = "invalid_unit";
constexpr std::string_view kIcuError = "icu_error";

bool ascii_alpha(std::string_view value) {
    for (char unit : value) {
        bool alpha = (unit >= 'a' && unit <= 'z') || (unit >= 'A' && unit <= 'Z');
        if (!alpha) {
            return false;
        }
    }
    return true;
}

bool ascii_alphanum(std::string_view value) {
    for (char unit : value) {
        bool alnum = (unit >= 'a' && unit <= 'z') ||
                     (unit >= 'A' && unit <= 'Z') ||
                     (unit >= '0' && unit <= '9');
        if (!alnum) {
            return false;
        }
    }
    return true;
}

bool ascii_digit(std::string_view value) {
    for (char unit : value) {
        if (unit < '0' || unit > '9') {
            return false;
        }
    }
    return true;
}

bool size_between(std::string_view value, std::size_t minimum,
                  std::size_t maximum) {
    return value.size() >= minimum && value.size() <= maximum;
}

bool is_language_subtag(std::string_view value) {
    return (size_between(value, 2, 3) || size_between(value, 5, 8)) &&
           ascii_alpha(value);
}

bool is_script_subtag(std::string_view value) {
    return value.size() == 4 && ascii_alpha(value);
}

bool is_region_subtag(std::string_view value) {
    return (value.size() == 2 && ascii_alpha(value)) ||
           (value.size() == 3 && ascii_digit(value));
}

bool is_variant_subtag(std::string_view value) {
    if (size_between(value, 5, 8) && ascii_alphanum(value)) {
        return true;
    }
    return value.size() == 4 && value[0] >= '0' && value[0] <= '9' &&
           ascii_alphanum(value.substr(1));
}

bool is_extension_singleton(std::string_view value) {
    return value.size() == 1 && ascii_alphanum(value);
}

// Mirrors the unicode_language_id prefix check used by V8: the code must have
// a language subtag first, then optional script/region/variants.  The caller
// additionally relies on ICU's full parse (extensions are rejected there by
// comparing against the locale base name).
bool starts_with_unicode_language_id(std::string_view value) {
    if (value.empty()) {
        return false;
    }
    std::vector<std::string_view> tokens;
    std::size_t start = 0;
    for (std::size_t index = 0; index <= value.size(); ++index) {
        if (index == value.size() || value[index] == '-') {
            if (index == start) {
                return false;
            }
            tokens.push_back(value.substr(start, index - start));
            start = index + 1;
        }
    }
    if (tokens.empty() || !is_language_subtag(tokens[0])) {
        return false;
    }
    std::size_t position = 1;
    if (position == tokens.size()) {
        return true;
    }
    if (is_script_subtag(tokens[position])) {
        ++position;
        if (position == tokens.size()) {
            return true;
        }
    }
    if (is_region_subtag(tokens[position])) {
        ++position;
    }
    while (position < tokens.size()) {
        if (is_extension_singleton(tokens[position])) {
            return true;
        }
        if (!is_variant_subtag(tokens[position])) {
            return false;
        }
        ++position;
    }
    return true;
}

bool has_duplicate_variants(std::string_view value) {
    std::vector<std::string_view> variants;
    std::size_t start = 0;
    for (std::size_t index = 0; index <= value.size(); ++index) {
        if (index == value.size() || value[index] == '-') {
            std::string_view token = value.substr(start, index - start);
            start = index + 1;
            if (is_variant_subtag(token)) {
                for (std::string_view existing : variants) {
                    if (existing == token) {
                        return true;
                    }
                }
                variants.push_back(token);
            }
        }
    }
    return false;
}

// type = alphanum{3,8} (sep alphanum{3,8})* -- the Unicode locale `type`
// production.  `calendar` and `numberingSystem` both use it.
bool is_unicode_type(std::string_view value) {
    if (value.empty()) {
        return false;
    }
    std::size_t start = 0;
    for (std::size_t index = 0; index <= value.size(); ++index) {
        if (index == value.size() || value[index] == '-') {
            std::string_view token = value.substr(start, index - start);
            if (!size_between(token, 3, 8) || !ascii_alphanum(token)) {
                return false;
            }
            start = index + 1;
        }
    }
    return true;
}

std::string ascii_lower(std::string_view value) {
    std::string out(value);
    for (char& unit : out) {
        if (unit >= 'A' && unit <= 'Z') {
            unit = static_cast<char>(unit - 'A' + 'a');
        }
    }
    return out;
}

std::string ascii_upper(std::string_view value) {
    std::string out(value);
    for (char& unit : out) {
        if (unit >= 'a' && unit <= 'z') {
            unit = static_cast<char>(unit - 'a' + 'A');
        }
    }
    return out;
}

std::string ascii_title(std::string_view value) {
    std::string out(value);
    if (!out.empty() && out[0] >= 'a' && out[0] <= 'z') {
        out[0] = static_cast<char>(out[0] - 'a' + 'A');
    }
    for (std::size_t index = 1; index < out.size(); ++index) {
        if (out[index] >= 'A' && out[index] <= 'Z') {
            out[index] = static_cast<char>(out[index] - 'A' + 'a');
        }
    }
    return out;
}

std::string json_string_or_null(bool present, const icu::UnicodeString& value) {
    return present ? quote16(value) : null_value();
}

std::string json_value(const icu::UnicodeString& value) {
    std::string out = "{\"value\":";
    out += quote16(value);
    out.push_back('}');
    return out;
}

std::string json_parts(const std::vector<std::pair<std::string_view,
                                                    icu::UnicodeString>>& parts) {
    std::string out = "{\"parts\":[";
    for (std::size_t index = 0; index < parts.size(); ++index) {
        if (index != 0) {
            out.push_back(',');
        }
        out += "{\"type\":";
        out += quote(parts[index].first);
        out += ",\"value\":";
        out += quote16(parts[index].second);
        out.push_back('}');
    }
    out += "]}";
    return out;
}

bool valid_numbering_system(std::string_view value) {
    if (value == "native" || value == "traditio" || value == "finance") {
        return false;
    }
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<icu::NumberingSystem> system(
        icu::NumberingSystem::createInstanceByName(std::string(value).c_str(),
                                                   status));
    return U_SUCCESS(status) && system != nullptr && !system->isAlgorithmic();
}

std::string numbering_system_name(const icu::NumberFormat& format) {
    if (format.getDynamicClassID() == icu::DecimalFormat::getStaticClassID()) {
        const auto& decimal = static_cast<const icu::DecimalFormat&>(format);
        const icu::DecimalFormatSymbols* symbols =
            decimal.getDecimalFormatSymbols();
        if (symbols != nullptr) {
            const char* name = symbols->getNumberingSystemName();
            if (name != nullptr && name[0] != '\0') {
                return name;
            }
        }
    }
    return "latn";
}

struct RelativeFormatter {
    std::unique_ptr<icu::RelativeDateTimeFormatter> formatter;
    std::string numbering_system;
};

UDateRelativeDateTimeFormatterStyle relative_style(std::string_view style) {
    if (style == "long") {
        return UDAT_STYLE_LONG;
    }
    if (style == "short") {
        return UDAT_STYLE_SHORT;
    }
    return UDAT_STYLE_NARROW;
}

URelativeDateTimeUnit relative_unit(std::string_view unit) {
    if (unit == "second") {
        return UDAT_REL_UNIT_SECOND;
    }
    if (unit == "minute") {
        return UDAT_REL_UNIT_MINUTE;
    }
    if (unit == "hour") {
        return UDAT_REL_UNIT_HOUR;
    }
    if (unit == "day") {
        return UDAT_REL_UNIT_DAY;
    }
    if (unit == "week") {
        return UDAT_REL_UNIT_WEEK;
    }
    if (unit == "month") {
        return UDAT_REL_UNIT_MONTH;
    }
    if (unit == "quarter") {
        return UDAT_REL_UNIT_QUARTER;
    }
    return UDAT_REL_UNIT_YEAR;
}

std::unique_ptr<RelativeFormatter> make_relative_formatter(
    std::string_view locale_tag, std::string_view explicit_numbering_system,
    std::string_view style, bool need_numbering_system, UErrorCode& status) {
    icu::Locale locale = parse_locale(locale_tag, status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    if (!explicit_numbering_system.empty() &&
        valid_numbering_system(explicit_numbering_system)) {
        std::string value(explicit_numbering_system);
        locale.setUnicodeKeywordValue("nu", value.c_str(), status);
        if (U_FAILURE(status)) {
            return nullptr;
        }
    }

    std::unique_ptr<icu::NumberFormat> number_format(
        icu::NumberFormat::createInstance(locale, UNUM_DECIMAL, status));
    if (U_FAILURE(status)) {
        // Intl supports only decimal, non-algorithmic numbering systems.  Fall
        // back to the locale default when a numbering system has no decimal
        // data (matches the ECMA-402 resolution fallback).  The resolved
        // locale normally arrives already sanitized by the JS core; this also
        // covers direct backend use.
        status = U_ZERO_ERROR;
        UErrorCode remove_status = U_ZERO_ERROR;
        locale.setUnicodeKeywordValue("nu", nullptr, remove_status);
        if (U_FAILURE(remove_status)) {
            return nullptr;
        }
        number_format.reset(
            icu::NumberFormat::createInstance(locale, UNUM_DECIMAL, status));
        if (U_FAILURE(status)) {
            return nullptr;
        }
    }
    if (number_format->getDynamicClassID() ==
        icu::DecimalFormat::getStaticClassID()) {
        static_cast<icu::DecimalFormat*>(number_format.get())
            ->setMinimumGroupingDigits(-2);
    }

    auto result = std::make_unique<RelativeFormatter>();
    if (need_numbering_system) {
        result->numbering_system = numbering_system_name(*number_format);
    }
    result->formatter = std::make_unique<icu::RelativeDateTimeFormatter>(
        locale, number_format.release(), relative_style(style),
        UDISPCTX_CAPITALIZATION_NONE, status);
    if (U_FAILURE(status) || result->formatter == nullptr) {
        return nullptr;
    }
    if (need_numbering_system) {
        result->numbering_system =
            numbering_system_name(result->formatter->getNumberFormat());
    }
    return result;
}

std::string number_field_type(int32_t field, const icu::UnicodeString& text,
                              int32_t start) {
    switch (static_cast<UNumberFormatFields>(field)) {
    case UNUM_INTEGER_FIELD:
        if (start < text.length()) {
            char16_t first = text.charAt(start);
            if (first == 0x221E) { // infinity symbol
                return "infinity";
            }
            if (start + 3 <= text.length() &&
                text.compare(start, 3, icu::UnicodeString("INF", -1,
                                                          US_INV)) == 0) {
                return "infinity";
            }
        }
        return "integer";
    case UNUM_FRACTION_FIELD:
        return "fraction";
    case UNUM_DECIMAL_SEPARATOR_FIELD:
        return "decimal";
    case UNUM_GROUPING_SEPARATOR_FIELD:
        return "group";
    case UNUM_CURRENCY_FIELD:
        return "currency";
    case UNUM_PERCENT_FIELD:
        return "percentSign";
    case UNUM_SIGN_FIELD:
        if (start < text.length() && text.charAt(start) == u'+') {
            return "plusSign";
        }
        return "minusSign";
    case UNUM_EXPONENT_SYMBOL_FIELD:
        return "exponentSeparator";
    case UNUM_EXPONENT_SIGN_FIELD:
        return "exponentMinusSign";
    case UNUM_EXPONENT_FIELD:
        return "exponentInteger";
    case UNUM_COMPACT_FIELD:
        return "compact";
    case UNUM_MEASURE_UNIT_FIELD:
        return "unit";
    case UNUM_APPROXIMATELY_SIGN_FIELD:
        return "approximatelySign";
    default:
        return "integer";
    }
}

bool parse_number(std::string_view text, double& value) {
    if (text.empty()) {
        return false;
    }
    const char* begin = text.data();
    const char* end = begin + text.size();
    const auto result =
        std::from_chars(begin, end, value, std::chars_format::general);
    return result.ec == std::errc() && result.ptr == end;
}

std::string list_format(std::string_view op, const Args& args) {
    if (args.size() < 3) {
        return error("TypeError", kInvalidArgument);
    }
    icu::Locale locale = icu::Locale::getRoot();
    UErrorCode status = U_ZERO_ERROR;
    locale = parse_locale(args[0], status);
    if (U_FAILURE(status)) {
        return error("RangeError", kInvalidArgument);
    }

    UListFormatterType type = ULISTFMT_TYPE_AND;
    if (args[1] == "conjunction") {
        type = ULISTFMT_TYPE_AND;
    } else if (args[1] == "disjunction") {
        type = ULISTFMT_TYPE_OR;
    } else if (args[1] == "unit") {
        type = ULISTFMT_TYPE_UNITS;
    } else {
        return error("RangeError", kInvalidArgument);
    }

    UListFormatterWidth width = ULISTFMT_WIDTH_WIDE;
    if (args[2] == "long") {
        width = ULISTFMT_WIDTH_WIDE;
    } else if (args[2] == "short") {
        width = ULISTFMT_WIDTH_SHORT;
    } else if (args[2] == "narrow") {
        width = ULISTFMT_WIDTH_NARROW;
    } else {
        return error("RangeError", kInvalidArgument);
    }

    std::unique_ptr<icu::ListFormatter> formatter(
        icu::ListFormatter::createInstance(locale, type, width, status));
    if (U_FAILURE(status) || formatter == nullptr) {
        return error("RangeError", kIcuError);
    }

    std::vector<icu::UnicodeString> items;
    items.reserve(args.size() - 3);
    for (std::size_t index = 3; index < args.size(); ++index) {
        items.push_back(from_hex(args[index]));
    }

    icu::FormattedList formatted = formatter->formatStringsToValue(
        items.empty() ? nullptr : items.data(),
        static_cast<int32_t>(items.size()), status);
    if (U_FAILURE(status)) {
        return error("TypeError", kIcuError);
    }
    icu::UnicodeString text = formatted.toString(status);
    if (U_FAILURE(status)) {
        return error("TypeError", kIcuError);
    }
    if (op == "lf-format") {
        return json_value(text);
    }

    std::vector<std::pair<std::string_view, icu::UnicodeString>> parts;
    icu::ConstrainedFieldPosition position;
    position.constrainCategory(UFIELD_CATEGORY_LIST);
    while (formatted.nextPosition(position, status)) {
        int32_t field = position.getField();
        std::string_view type_name;
        if (field == ULISTFMT_LITERAL_FIELD) {
            type_name = "literal";
        } else if (field == ULISTFMT_ELEMENT_FIELD) {
            type_name = "element";
        } else {
            return error("TypeError", kIcuError);
        }
        parts.emplace_back(type_name,
                           text.tempSubStringBetween(position.getStart(),
                                                     position.getLimit()));
    }
    if (U_FAILURE(status)) {
        return error("TypeError", kIcuError);
    }
    return json_parts(parts);
}

std::string relative_time(std::string_view op, const Args& args) {
    if (op == "rtf-init") {
        if (args.size() < 2) {
            return error("TypeError", kInvalidArgument);
        }
        UErrorCode status = U_ZERO_ERROR;
        auto formatter = make_relative_formatter(args[0], args[1], "long",
                                                 true, status);
        if (!formatter) {
            return error("RangeError", kIcuError);
        }
        std::string out = "{\"numberingSystem\":";
        out += quote(formatter->numbering_system);
        out.push_back('}');
        return out;
    }

    if (args.size() < 6) {
        return error("TypeError", kInvalidArgument);
    }
    double value = 0;
    if (!parse_number(args[4], value)) {
        return error("TypeError", kInvalidArgument);
    }
    std::string unit(args[5]);
    bool valid_unit = unit == "second" || unit == "minute" || unit == "hour" ||
                      unit == "day" || unit == "week" || unit == "month" ||
                      unit == "quarter" || unit == "year";
    if (!valid_unit) {
        return error("RangeError", kInvalidUnit);
    }
    if (!std::isfinite(value)) {
        return error("RangeError", "not_finite");
    }

    UErrorCode status = U_ZERO_ERROR;
    bool numeric = args[2] != "auto";
    auto formatter =
        make_relative_formatter(args[0], args[3], args[1], false, status);
    if (!formatter) {
        return error("RangeError", kIcuError);
    }

    icu::FormattedRelativeDateTime formatted =
        numeric ? formatter->formatter->formatNumericToValue(
                      value, relative_unit(unit), status)
                : formatter->formatter->formatToValue(
                      value, relative_unit(unit), status);
    if (U_FAILURE(status)) {
        return error("TypeError", kIcuError);
    }
    icu::UnicodeString text = formatted.toString(status);
    if (U_FAILURE(status)) {
        return error("TypeError", kIcuError);
    }
    if (op == "rtf-format") {
        return json_value(text);
    }
    if (op != "rtf-parts") {
        return error("Error", "unknown names operation");
    }

    std::string out = "{\"parts\":[";
    std::size_t count = 0;
    auto append_part = [&](std::string_view type_name, int32_t start,
                           int32_t limit, bool with_unit) {
        if (count != 0) {
            out.push_back(',');
        }
        out += "{\"type\":";
        out += quote(type_name);
        out += ",\"value\":";
        out += quote16(text.tempSubStringBetween(start, limit));
        if (with_unit) {
            out += ",\"unit\":";
            out += quote(unit);
        }
        out.push_back('}');
        ++count;
    };

    int32_t previous_end = 0;
    std::vector<std::pair<int32_t, int32_t>> groups;
    icu::ConstrainedFieldPosition position;
    position.constrainCategory(UFIELD_CATEGORY_NUMBER);
    while (formatted.nextPosition(position, status)) {
        int32_t field = position.getField();
        int32_t start = position.getStart();
        int32_t limit = position.getLimit();
        if (field == UNUM_GROUPING_SEPARATOR_FIELD) {
            groups.emplace_back(start, limit);
            continue;
        }
        if (start > previous_end) {
            append_part("literal", previous_end, start, false);
        }
        if (field == UNUM_INTEGER_FIELD) {
            for (const auto& group : groups) {
                if (group.first > start) {
                    append_part(
                        number_field_type(UNUM_INTEGER_FIELD, text, start),
                        start, group.first, true);
                    append_part(
                        number_field_type(UNUM_GROUPING_SEPARATOR_FIELD, text,
                                          group.first),
                        group.first, group.second, true);
                    start = group.second;
                }
            }
        }
        append_part(number_field_type(field, text, start), start, limit, true);
        previous_end = limit;
    }
    if (U_FAILURE(status)) {
        return error("TypeError", kIcuError);
    }
    if (text.length() > previous_end) {
        append_part("literal", previous_end, text.length(), false);
    }
    out += "]}";
    return out;
}

std::unique_ptr<icu::LocaleDisplayNames> make_display_names(
    const icu::Locale& locale, std::string_view style, bool fallback,
    bool dialect) {
    UDisplayContext contexts[4] = {
        style == "long" ? UDISPCTX_LENGTH_FULL : UDISPCTX_LENGTH_SHORT,
        dialect ? UDISPCTX_DIALECT_NAMES : UDISPCTX_STANDARD_NAMES,
        UDISPCTX_CAPITALIZATION_NONE,
        fallback ? UDISPCTX_SUBSTITUTE : UDISPCTX_NO_SUBSTITUTE,
    };
    return std::unique_ptr<icu::LocaleDisplayNames>(
        icu::LocaleDisplayNames::createInstance(locale, contexts, 4));
}

UDateTimePatternField date_time_field(std::string_view code) {
    if (code == "era") {
        return UDATPG_ERA_FIELD;
    }
    if (code == "year") {
        return UDATPG_YEAR_FIELD;
    }
    if (code == "quarter") {
        return UDATPG_QUARTER_FIELD;
    }
    if (code == "month") {
        return UDATPG_MONTH_FIELD;
    }
    if (code == "weekOfYear") {
        return UDATPG_WEEK_OF_YEAR_FIELD;
    }
    if (code == "weekday") {
        return UDATPG_WEEKDAY_FIELD;
    }
    if (code == "day") {
        return UDATPG_DAY_FIELD;
    }
    if (code == "dayPeriod") {
        return UDATPG_DAYPERIOD_FIELD;
    }
    if (code == "hour") {
        return UDATPG_HOUR_FIELD;
    }
    if (code == "minute") {
        return UDATPG_MINUTE_FIELD;
    }
    if (code == "second") {
        return UDATPG_SECOND_FIELD;
    }
    if (code == "timeZoneName") {
        return UDATPG_ZONE_FIELD;
    }
    return UDATPG_FIELD_COUNT;
}

UDateTimePGDisplayWidth date_time_width(std::string_view style) {
    if (style == "short") {
        return UDATPG_ABBREVIATED;
    }
    if (style == "narrow") {
        return UDATPG_NARROW;
    }
    return UDATPG_WIDE;
}

std::string display_name_of(const Args& args) {
    if (args.size() < 6) {
        return error("TypeError", kInvalidArgument);
    }
    std::string_view locale_tag = args[0];
    std::string_view style = args[1];
    std::string_view type = args[2];
    std::string_view fallback = args[3];
    std::string_view language_display = args[4];
    bool use_fallback = fallback == "code";
    bool dialect = language_display != "standard";
    icu::UnicodeString code = from_hex(args[5]);

    UErrorCode status = U_ZERO_ERROR;
    icu::Locale locale = parse_locale(locale_tag, status);
    if (U_FAILURE(status)) {
        return error("RangeError", kInvalidArgument);
    }

    // Codes are ASCII for every DisplayNames type.  Reject non-ASCII text up
    // front so ICU's byte-based APIs cannot see a truncated UTF-8 prefix.
    std::string code_bytes;
    code_bytes.reserve(static_cast<std::size_t>(code.length()));
    for (int32_t index = 0; index < code.length(); ++index) {
        char16_t unit = code.charAt(index);
        if (unit < 0x80) {
            code_bytes.push_back(static_cast<char>(unit));
        } else {
            return error("RangeError", kInvalidArgument);
        }
    }

    std::string canonical;
    icu::UnicodeString value;
    bool has_value = false;

    if (type == "language") {
        if (!starts_with_unicode_language_id(code_bytes) ||
            has_duplicate_variants(code_bytes)) {
            return error("RangeError", kInvalidArgument);
        }
        icu::Locale parsed;
        status = U_ZERO_ERROR;
        parsed = icu::Locale::forLanguageTag(code_bytes, status);
        icu::Locale base{parsed.getBaseName()};
        if (U_FAILURE(status) || !(parsed == base)) {
            return error("RangeError", kInvalidArgument);
        }
        status = U_ZERO_ERROR;
        base.canonicalize(status);
        if (U_FAILURE(status)) {
            return error("RangeError", kInvalidArgument);
        }
        canonical = base.toLanguageTag<std::string>(status);
        if (U_FAILURE(status) || canonical.empty()) {
            return error("RangeError", kInvalidArgument);
        }
        auto names = make_display_names(locale, style, use_fallback, dialect);
        if (!names) {
            return error("RangeError", kIcuError);
        }
        names->localeDisplayName(canonical.c_str(), value);
        has_value = !value.isBogus();
    } else if (type == "region") {
        if (!is_region_subtag(code_bytes)) {
            return error("RangeError", kInvalidArgument);
        }
        canonical = ascii_upper(code_bytes);
        auto names = make_display_names(locale, style, use_fallback, false);
        if (!names) {
            return error("RangeError", kIcuError);
        }
        names->regionDisplayName(canonical.c_str(), value);
        has_value = !value.isBogus();
    } else if (type == "script") {
        if (!is_script_subtag(code_bytes)) {
            return error("RangeError", kInvalidArgument);
        }
        canonical = ascii_title(code_bytes);
        auto names = make_display_names(locale, style, use_fallback, false);
        if (!names) {
            return error("RangeError", kIcuError);
        }
        names->scriptDisplayName(canonical.c_str(), value);
        has_value = !value.isBogus();
    } else if (type == "currency") {
        if (code_bytes.size() != 3 || !ascii_alpha(code_bytes)) {
            return error("RangeError", kInvalidArgument);
        }
        canonical = ascii_upper(code_bytes);
        auto names = make_display_names(locale, style, use_fallback, false);
        if (!names) {
            return error("RangeError", kIcuError);
        }
        names->keyValueDisplayName("currency", canonical.c_str(), value);
        if (!use_fallback && value.length() == 3 &&
            value == icu::UnicodeString(canonical.c_str(), -1, US_INV)) {
            // ICU substitutes the code even with NO_SUBSTITUTE for unknown
            // currencies; ECMA-402 wants undefined in that case.
            value.setToBogus();
        }
        has_value = !value.isBogus();
    } else if (type == "calendar") {
        if (!is_unicode_type(code_bytes)) {
            return error("RangeError", kInvalidArgument);
        }
        canonical = ascii_lower(code_bytes);
        std::string lookup = canonical;
        if (lookup == "gregory") {
            lookup = "gregorian";
        } else if (lookup == "ethioaa") {
            lookup = "ethiopic-amete-alem";
        }
        auto names = make_display_names(locale, style, use_fallback, false);
        if (!names) {
            return error("RangeError", kIcuError);
        }
        names->keyValueDisplayName("calendar", lookup.c_str(), value);
        has_value = !value.isBogus();
    } else if (type == "dateTimeField") {
        UDateTimePatternField field = date_time_field(code_bytes);
        if (field == UDATPG_FIELD_COUNT) {
            return error("RangeError", kInvalidArgument);
        }
        canonical = code_bytes;
        status = U_ZERO_ERROR;
        std::unique_ptr<icu::DateTimePatternGenerator> generator(
            icu::DateTimePatternGenerator::createInstance(locale, status));
        if (U_FAILURE(status) || generator == nullptr) {
            return error("RangeError", kIcuError);
        }
        value = generator->getFieldDisplayName(field,
                                               date_time_width(style));
        has_value = !value.isBogus();
    } else {
        return error("RangeError", kInvalidArgument);
    }

    std::string out = "{\"value\":";
    out += json_string_or_null(has_value, value);
    out += ",\"code\":";
    out += quote(canonical);
    out.push_back('}');
    return out;
}

} // namespace

std::string names(std::string_view op, const Args& args) {
    try {
        if (op == "lf-format" || op == "lf-parts") {
            return list_format(op, args);
        }
        if (op == "rtf-init" || op == "rtf-format" || op == "rtf-parts") {
            return relative_time(op, args);
        }
        if (op == "dn-of") {
            return display_name_of(args);
        }
        return error("Error", "unknown names operation");
    } catch (const std::exception& exception) {
        return error("Error", exception.what());
    } catch (...) {
        return error("Error", "internal error");
    }
}

} // namespace njs_intl
