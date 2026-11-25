// Intl.NumberFormat and Intl.PluralRules ICU backend.
//
// The JavaScript layer performs ECMA-402 option validation and passes already
// normalized values here:
//
//   format        kind, value, locale, numberingSystem, style, currency,
//                 currencyDisplay, currencySign, unit, unitDisplay, notation,
//                 compactDisplay, useGrouping, minimumIntegerDigits,
//                 roundingType, minimumFractionDigits, maximumFractionDigits,
//                 minimumSignificantDigits, maximumSignificantDigits,
//                 roundingMode, roundingIncrement, trailingZeroDisplay,
//                 signDisplay
//   range         kind1, value1, kind2, value2, then the format options
//   select        kind, value, locale, type, minimumIntegerDigits,
//                 roundingType, minimumFractionDigits, maximumFractionDigits,
//                 minimumSignificantDigits, maximumSignificantDigits,
//                 roundingMode, roundingIncrement, trailingZeroDisplay
//   selectRange   kind1, value1, kind2, value2, then the select options
//   categories    locale, type
//   currencyDigits currency
//   numberingSystem locale, requested numbering system ("" when absent)
//
// `kind` is "n" for Number (formatted as a double, preserving -0, NaN and
// Infinity), "b" for BigInt and "s" for a String mathematical value (both are
// formatted with ICU's exact decimal parser).
//
// `roundingType` is one of "f" (fraction digits), "s" (significant digits),
// "m" (morePrecision) and "l" (lessPrecision).  Values that are not relevant
// for the selected rounding type are still supplied but ignored.

#include "bridge.hpp"

#include <unicode/currunit.h>
#include <unicode/fieldpos.h>
#include <unicode/fmtable.h>
#include <unicode/locid.h>
#include <unicode/measunit.h>
#include <unicode/numberformatter.h>
#include <unicode/numberrangeformatter.h>
#include <unicode/plurrule.h>
#include <unicode/strenum.h>
#include <unicode/ucurr.h>
#include <unicode/unistr.h>
#include <unicode/unumberformatter.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace njs_intl {
namespace {

using icu::CurrencyUnit;
using icu::Formattable;
using icu::Locale;
using icu::MeasureUnit;
using icu::NumberingSystem;
using icu::PluralRules;
using icu::StringEnumeration;
using icu::UnicodeString;
using icu::ConstrainedFieldPosition;
using icu::number::FormattedNumber;
using icu::number::FormattedNumberRange;
using icu::number::LocalizedNumberFormatter;
using icu::number::LocalizedNumberRangeFormatter;
using icu::number::NumberFormatter;
using icu::number::NumberRangeFormatter;
using icu::number::Precision;
using icu::number::Scale;
using icu::number::UnlocalizedNumberFormatter;

constexpr std::size_t kMaxIcuFormattedDigits = 999000;

std::string_view argument(const Args& args, std::size_t index) {
    return index < args.size() ? args[index] : std::string_view();
}

std::int32_t to_int(std::string_view value, std::int32_t fallback) {
    if (value.empty()) {
        return fallback;
    }
    std::int32_t result = 0;
    bool any = false;
    for (char ch : value) {
        if (ch < '0' || ch > '9') {
            return fallback;
        }
        any = true;
        if (result > 1000000) {
            return fallback;
        }
        result = result * 10 + (ch - '0');
    }
    return any ? result : fallback;
}

Locale locale_from(std::string_view tag, UErrorCode& status) {
    if (tag.empty()) {
        status = U_ILLEGAL_ARGUMENT_ERROR;
        return Locale::getRoot();
    }
    return parse_locale(tag, status);
}

UNumberFormatRoundingMode rounding_mode_from(std::string_view value) {
    if (value == "ceil") return UNUM_ROUND_CEILING;
    if (value == "floor") return UNUM_ROUND_FLOOR;
    if (value == "expand") return UNUM_ROUND_UP;
    if (value == "trunc") return UNUM_ROUND_DOWN;
    if (value == "halfCeil") return UNUM_ROUND_HALF_CEILING;
    if (value == "halfFloor") return UNUM_ROUND_HALF_FLOOR;
    if (value == "halfTrunc") return UNUM_ROUND_HALFDOWN;
    if (value == "halfEven") return UNUM_ROUND_HALFEVEN;
    return UNUM_ROUND_HALFUP;
}

UNumberGroupingStrategy grouping_from(std::string_view value) {
    if (value == "false" || value == "off") return UNUM_GROUPING_OFF;
    if (value == "min2") return UNUM_GROUPING_MIN2;
    if (value == "always") return UNUM_GROUPING_ON_ALIGNED;
    return UNUM_GROUPING_AUTO;
}

UNumberSignDisplay sign_from(std::string_view sign, std::string_view currency_sign) {
    const bool accounting = currency_sign == "accounting";
    if (sign == "never") return UNUM_SIGN_NEVER;
    if (sign == "always") {
        return accounting ? UNUM_SIGN_ACCOUNTING_ALWAYS : UNUM_SIGN_ALWAYS;
    }
    if (sign == "exceptZero") {
        return accounting ? UNUM_SIGN_ACCOUNTING_EXCEPT_ZERO : UNUM_SIGN_EXCEPT_ZERO;
    }
    if (sign == "negative") {
        return accounting ? UNUM_SIGN_ACCOUNTING_NEGATIVE : UNUM_SIGN_NEGATIVE;
    }
    return accounting ? UNUM_SIGN_ACCOUNTING : UNUM_SIGN_AUTO;
}

UNumberUnitWidth currency_width_from(std::string_view value) {
    if (value == "code") return UNUM_UNIT_WIDTH_ISO_CODE;
    if (value == "name") return UNUM_UNIT_WIDTH_FULL_NAME;
    if (value == "narrowSymbol") return UNUM_UNIT_WIDTH_NARROW;
    return UNUM_UNIT_WIDTH_SHORT;
}

UNumberUnitWidth unit_width_from(std::string_view value) {
    if (value == "long") return UNUM_UNIT_WIDTH_FULL_NAME;
    if (value == "narrow") return UNUM_UNIT_WIDTH_NARROW;
    return UNUM_UNIT_WIDTH_SHORT;
}

const std::set<std::string>& sanctioned_simple_units() {
    static const std::set<std::string>* units = new std::set<std::string>({
        "acre",         "bit",          "byte",       "celsius",
        "centimeter",   "day",          "degree",     "fahrenheit",
        "fluid-ounce",  "foot",         "gallon",     "gigabit",
        "gigabyte",     "gram",         "hectare",    "hour",
        "inch",         "kilobit",      "kilobyte",   "kilogram",
        "kilometer",    "liter",        "megabit",    "megabyte",
        "meter",        "microsecond",  "mile",       "mile-scandinavian",
        "millimeter",   "milliliter",   "millisecond", "minute",
        "month",        "nanosecond",   "ounce",      "percent",
        "petabyte",     "pound",        "second",     "stone",
        "terabit",      "terabyte",     "week",       "yard",
        "year",
    });
    return *units;
}

const std::map<std::string, MeasureUnit>& unit_map() {
    static const std::map<std::string, MeasureUnit>* map = [] {
        UErrorCode status = U_ZERO_ERROR;
        int32_t total = MeasureUnit::getAvailable(nullptr, 0, status);
        if (total <= 0) {
            return new std::map<std::string, MeasureUnit>();
        }
        std::vector<MeasureUnit> available(static_cast<std::size_t>(total));
        status = U_ZERO_ERROR;
        total = MeasureUnit::getAvailable(available.data(), total, status);
        auto* result = new std::map<std::string, MeasureUnit>();
        if (U_FAILURE(status)) {
            return result;
        }
        const std::set<std::string>& sanctioned = sanctioned_simple_units();
        for (int32_t index = 0; index < total; ++index) {
            const MeasureUnit& unit = available[static_cast<std::size_t>(index)];
            const char* subtype = unit.getSubtype();
            const char* type = unit.getType();
            if (subtype == nullptr || type == nullptr) {
                continue;
            }
            if (std::string(type) == "none") {
                continue;
            }
            if (sanctioned.find(subtype) != sanctioned.end()) {
                result->emplace(subtype, unit);
            }
        }
        return result;
    }();
    return *map;
}

bool split_unit(std::string_view identifier, MeasureUnit& numerator,
                MeasureUnit& denominator, UErrorCode& status) {
    const auto& map = unit_map();
    denominator = MeasureUnit();
    auto direct = map.find(std::string(identifier));
    if (direct != map.end()) {
        numerator = direct->second;
        return true;
    }
    std::size_t first = identifier.find("-per-");
    if (first == std::string_view::npos ||
        identifier.find("-per-", first + 5) != std::string_view::npos) {
        status = U_ILLEGAL_ARGUMENT_ERROR;
        return false;
    }
    std::string num(identifier.substr(0, first));
    std::string den(identifier.substr(first + 5));
    auto num_it = map.find(num);
    auto den_it = map.find(den);
    if (num_it == map.end() || den_it == map.end()) {
        status = U_ILLEGAL_ARGUMENT_ERROR;
        return false;
    }
    numerator = num_it->second;
    denominator = den_it->second;
    return true;
}

struct NumberOptions {
    std::string locale;
    std::string numbering_system;
    std::string style = "decimal";
    std::string currency;
    std::string currency_display = "symbol";
    std::string currency_sign = "standard";
    std::string unit;
    std::string unit_display = "short";
    std::string notation = "standard";
    std::string compact_display = "short";
    std::string use_grouping = "auto";
    std::string rounding_mode = "halfExpand";
    std::string rounding_priority = "auto";
    std::string trailing_zero = "auto";
    std::string sign_display = "auto";
    std::int32_t minimum_integer_digits = 1;
    char rounding_type = 'f';
    std::int32_t minimum_fraction_digits = 0;
    std::int32_t maximum_fraction_digits = 3;
    std::int32_t minimum_significant_digits = 0;
    std::int32_t maximum_significant_digits = 0;
    std::int32_t rounding_increment = 1;
};

NumberOptions read_number_options(const Args& args, std::size_t base) {
    NumberOptions options;
    options.locale = std::string(argument(args, base + 0));
    options.numbering_system = std::string(argument(args, base + 1));
    std::string style(argument(args, base + 2));
    if (!style.empty()) options.style = style;
    options.currency = std::string(argument(args, base + 3));
    std::string currency_display(argument(args, base + 4));
    if (!currency_display.empty()) options.currency_display = currency_display;
    std::string currency_sign(argument(args, base + 5));
    if (!currency_sign.empty()) options.currency_sign = currency_sign;
    options.unit = std::string(argument(args, base + 6));
    std::string unit_display(argument(args, base + 7));
    if (!unit_display.empty()) options.unit_display = unit_display;
    std::string notation(argument(args, base + 8));
    if (!notation.empty()) options.notation = notation;
    std::string compact_display(argument(args, base + 9));
    if (!compact_display.empty()) options.compact_display = compact_display;
    std::string grouping(argument(args, base + 10));
    if (!grouping.empty()) options.use_grouping = grouping;
    options.minimum_integer_digits = to_int(argument(args, base + 11), 1);
    std::string rounding_type(argument(args, base + 12));
    if (!rounding_type.empty()) options.rounding_type = rounding_type[0];
    options.minimum_fraction_digits = to_int(argument(args, base + 13), 0);
    options.maximum_fraction_digits = to_int(argument(args, base + 14), 3);
    options.minimum_significant_digits = to_int(argument(args, base + 15), 0);
    options.maximum_significant_digits = to_int(argument(args, base + 16), 0);
    std::string rounding_mode(argument(args, base + 17));
    if (!rounding_mode.empty()) options.rounding_mode = rounding_mode;
    options.rounding_increment = to_int(argument(args, base + 18), 1);
    std::string priority(argument(args, base + 19));
    if (!priority.empty()) options.rounding_priority = priority;
    std::string trailing_zero(argument(args, base + 20));
    if (!trailing_zero.empty()) options.trailing_zero = trailing_zero;
    std::string sign_display(argument(args, base + 21));
    if (!sign_display.empty()) options.sign_display = sign_display;
    return options;
}

struct SelectOptions {
    std::string locale;
    std::string type = "cardinal";
    std::string notation = "standard";
    std::string compact_display = "short";
    std::int32_t minimum_integer_digits = 1;
    char rounding_type = 'f';
    std::int32_t minimum_fraction_digits = 0;
    std::int32_t maximum_fraction_digits = 3;
    std::int32_t minimum_significant_digits = 0;
    std::int32_t maximum_significant_digits = 0;
    std::string rounding_mode = "halfExpand";
    std::int32_t rounding_increment = 1;
    std::string trailing_zero = "auto";
};

SelectOptions read_select_options(const Args& args, std::size_t base) {
    SelectOptions options;
    options.locale = std::string(argument(args, base + 0));
    std::string type(argument(args, base + 1));
    if (!type.empty()) options.type = type;
    std::string notation(argument(args, base + 2));
    if (!notation.empty()) options.notation = notation;
    std::string compact_display(argument(args, base + 3));
    if (!compact_display.empty()) options.compact_display = compact_display;
    options.minimum_integer_digits = to_int(argument(args, base + 4), 1);
    std::string rounding_type(argument(args, base + 5));
    if (!rounding_type.empty()) options.rounding_type = rounding_type[0];
    options.minimum_fraction_digits = to_int(argument(args, base + 6), 0);
    options.maximum_fraction_digits = to_int(argument(args, base + 7), 3);
    options.minimum_significant_digits = to_int(argument(args, base + 8), 0);
    options.maximum_significant_digits = to_int(argument(args, base + 9), 0);
    std::string rounding_mode(argument(args, base + 10));
    if (!rounding_mode.empty()) options.rounding_mode = rounding_mode;
    options.rounding_increment = to_int(argument(args, base + 11), 1);
    std::string trailing_zero(argument(args, base + 12));
    if (!trailing_zero.empty()) options.trailing_zero = trailing_zero;
    return options;
}

Precision make_precision(char rounding_type, std::int32_t minimum_fraction_digits,
                         std::int32_t maximum_fraction_digits,
                         std::int32_t minimum_significant_digits,
                         std::int32_t maximum_significant_digits,
                         std::int32_t rounding_increment,
                         std::string_view trailing_zero) {
    Precision precision = Precision::unlimited();
    switch (rounding_type) {
    case 's':
        precision = Precision::minMaxSignificantDigits(minimum_significant_digits,
                                                       maximum_significant_digits);
        break;
    case 'f':
        precision = Precision::minMaxFraction(minimum_fraction_digits,
                                              maximum_fraction_digits);
        break;
    case 'm':
    case 'l':
        precision = Precision::minMaxFraction(minimum_fraction_digits,
                                              maximum_fraction_digits)
                        .withSignificantDigits(
                            minimum_significant_digits,
                            maximum_significant_digits,
                            rounding_type == 'm' ? UNUM_ROUNDING_PRIORITY_RELAXED
                                                 : UNUM_ROUNDING_PRIORITY_STRICT);
        break;
    default:
        precision = Precision::minMaxFraction(minimum_fraction_digits,
                                              maximum_fraction_digits);
        break;
    }
    if (rounding_increment != 1) {
        precision = Precision::incrementExact(
                        static_cast<std::uint64_t>(rounding_increment),
                        static_cast<std::int16_t>(-maximum_fraction_digits))
                        .withMinFraction(minimum_fraction_digits);
    }
    if (trailing_zero == "stripIfInteger") {
        precision = precision.trailingZeroDisplay(UNUM_TRAILING_ZERO_HIDE_IF_WHOLE);
    }
    return precision;
}

LocalizedNumberFormatter build_formatter(const NumberOptions& options,
                                         UErrorCode& status) {
    Locale locale = locale_from(options.locale, status);
    if (U_FAILURE(status)) {
        return NumberFormatter::withLocale(locale);
    }
    UnlocalizedNumberFormatter settings =
        NumberFormatter::with().roundingMode(rounding_mode_from(options.rounding_mode));
    if (options.minimum_integer_digits > 1) {
        settings = settings.integerWidth(
            icu::number::IntegerWidth::zeroFillTo(options.minimum_integer_digits));
    }
    if (!options.numbering_system.empty()) {
        UErrorCode ns_status = U_ZERO_ERROR;
        NumberingSystem* numbering_system =
            NumberingSystem::createInstanceByName(options.numbering_system.c_str(),
                                                  ns_status);
        if (U_SUCCESS(ns_status) && numbering_system != nullptr) {
            // Always override the locale's default numbering system (for
            // example ar-EG-u-nu-latn must not keep Arabic-Indic digits).
            settings = settings.adoptSymbols(numbering_system);
        }
    }

    if (options.style == "currency" && !options.currency.empty()) {
        UnicodeString code = UnicodeString::fromUTF8(options.currency);
        CurrencyUnit currency_unit(code.getBuffer(), status);
        if (U_FAILURE(status)) {
            return NumberFormatter::withLocale(locale);
        }
        settings = settings.unit(currency_unit);
        UNumberUnitWidth width = currency_width_from(options.currency_display);
        if (width != UNUM_UNIT_WIDTH_SHORT) {
            settings = settings.unitWidth(width);
        }
    } else if (options.style == "unit" && !options.unit.empty()) {
        MeasureUnit numerator;
        MeasureUnit denominator;
        UErrorCode unit_status = U_ZERO_ERROR;
        if (!split_unit(options.unit, numerator, denominator, unit_status)) {
            status = U_ILLEGAL_ARGUMENT_ERROR;
            return NumberFormatter::withLocale(locale);
        }
        settings = settings.unit(numerator);
        const char* denominator_type = denominator.getType();
        if (denominator_type != nullptr && std::string(denominator_type) != "none") {
            settings = settings.perUnit(denominator);
        }
        UNumberUnitWidth width = unit_width_from(options.unit_display);
        if (width != UNUM_UNIT_WIDTH_SHORT) {
            settings = settings.unitWidth(width);
        }
    } else if (options.style == "percent") {
        settings = settings.unit(MeasureUnit::getPercent()).scale(Scale::powerOfTen(2));
    }

    settings = settings.precision(make_precision(
        options.rounding_type, options.minimum_fraction_digits,
        options.maximum_fraction_digits, options.minimum_significant_digits,
        options.maximum_significant_digits, options.rounding_increment,
        options.trailing_zero));

    if (options.notation == "scientific") {
        settings = settings.notation(icu::number::Notation::scientific());
    } else if (options.notation == "engineering") {
        settings = settings.notation(icu::number::Notation::engineering());
    } else if (options.notation == "compact") {
        settings = settings.notation(options.compact_display == "long"
                                         ? icu::number::Notation::compactLong()
                                         : icu::number::Notation::compactShort());
    }

    UNumberGroupingStrategy grouping = grouping_from(options.use_grouping);
    if (grouping != UNUM_GROUPING_AUTO) {
        settings = settings.grouping(grouping);
    }

    if (options.sign_display != "auto" || options.currency_sign == "accounting") {
        settings = settings.sign(sign_from(options.sign_display, options.currency_sign));
    }

    return settings.locale(locale);
}

LocalizedNumberFormatter build_select_formatter(const SelectOptions& options,
                                                UErrorCode& status) {
    Locale locale = locale_from(options.locale, status);
    if (U_FAILURE(status)) {
        return NumberFormatter::withLocale(locale);
    }
    UnlocalizedNumberFormatter settings =
        NumberFormatter::with().roundingMode(rounding_mode_from(options.rounding_mode));
    if (options.minimum_integer_digits > 1) {
        settings = settings.integerWidth(
            icu::number::IntegerWidth::zeroFillTo(options.minimum_integer_digits));
    }
    settings = settings.precision(make_precision(
        options.rounding_type, options.minimum_fraction_digits,
        options.maximum_fraction_digits, options.minimum_significant_digits,
        options.maximum_significant_digits, options.rounding_increment,
        options.trailing_zero));
    if (options.notation == "scientific") {
        settings = settings.notation(icu::number::Notation::scientific());
    } else if (options.notation == "engineering") {
        settings = settings.notation(icu::number::Notation::engineering());
    } else if (options.notation == "compact") {
        settings = settings.notation(options.compact_display == "long"
                                         ? icu::number::Notation::compactLong()
                                         : icu::number::Notation::compactShort());
    }
    return settings.locale(locale);
}

double parse_double(std::string_view text) {
    if (text == "NaN" || text == "nan") {
        return std::numeric_limits<double>::quiet_NaN();
    }
    if (text == "Infinity" || text == "+Infinity") {
        return std::numeric_limits<double>::infinity();
    }
    if (text == "-Infinity") {
        return -std::numeric_limits<double>::infinity();
    }
    std::string buffer(text);
    return std::strtod(buffer.c_str(), nullptr);
}

bool format_value(const LocalizedNumberFormatter& formatter, std::string_view kind,
                  std::string_view text, FormattedNumber& out, UErrorCode& status) {
    if (kind == "n") {
        out = formatter.formatDouble(parse_double(text), status);
        return U_SUCCESS(status);
    }
    if (text.size() > kMaxIcuFormattedDigits) {
        status = U_ILLEGAL_ARGUMENT_ERROR;
        return false;
    }
    out = formatter.formatDecimal(icu::StringPiece(text.data(), text.size()), status);
    return U_SUCCESS(status);
}

bool format_range_value(std::string_view kind, std::string_view text,
                        Formattable& out, UErrorCode& status) {
    if (kind == "n") {
        out = Formattable(parse_double(text));
        return true;
    }
    if (text.size() > kMaxIcuFormattedDigits) {
        status = U_ILLEGAL_ARGUMENT_ERROR;
        return false;
    }
    out = Formattable(icu::StringPiece(text.data(), text.size()), status);
    return U_SUCCESS(status);
}

struct Span {
    std::int32_t field;
    std::int32_t begin;
    std::int32_t end;
};

bool span_before(const Span& left, const Span& right) {
    if (left.begin != right.begin) return left.begin < right.begin;
    if (left.end != right.end) return left.end > right.end;
    return left.field < right.field;
}

std::vector<Span> flatten_regions(std::vector<Span> regions) {
    std::sort(regions.begin(), regions.end(), span_before);
    std::vector<std::size_t> stack;
    stack.push_back(0);
    Span top = regions[0];
    std::size_t iterator = 1;
    std::int32_t entire_size = top.end;
    std::vector<Span> parts;
    std::int32_t climber = 0;
    while (climber < entire_size) {
        std::int32_t next_begin = iterator < regions.size() ? regions[iterator].begin
                                                             : entire_size;
        if (climber < next_begin) {
            while (top.end < next_begin) {
                if (climber < top.end) {
                    parts.push_back(Span{top.field, climber, top.end});
                    climber = top.end;
                }
                stack.pop_back();
                top = regions[stack.back()];
            }
            if (climber < next_begin) {
                parts.push_back(Span{top.field, climber, next_begin});
                climber = next_begin;
            }
        }
        if (iterator < regions.size()) {
            stack.push_back(iterator++);
            top = regions[stack.back()];
        }
    }
    return parts;
}

struct RangeSourceTracker {
    bool present[2] = {false, false};
    std::int32_t start[2] = {0, 0};
    std::int32_t limit[2] = {0, 0};

    void add(int32_t field, int32_t begin, int32_t end) {
        if (field < 0 || field > 1) return;
        present[field] = true;
        start[field] = begin;
        limit[field] = end;
    }

    bool contains(int field, int32_t begin, int32_t end) const {
        return present[field] && start[field] <= begin && begin <= limit[field] &&
               start[field] <= end && end <= limit[field];
    }

    const char* source(int32_t begin, int32_t end) const {
        if (contains(0, begin, end)) return "startRange";
        if (contains(1, begin, end)) return "endRange";
        return "shared";
    }
};

const char* field_type(std::int32_t field, const UnicodeString& text,
                       std::int32_t begin, std::int32_t end, bool unit_style,
                       bool is_nan) {
    switch (static_cast<UNumberFormatFields>(field)) {
    case UNUM_INTEGER_FIELD:
        if (is_nan) return "nan";
        if (begin >= 0 && begin < text.length()) {
            UChar32 first = text.char32At(begin);
            if (first == 0x221E) return "infinity";
        }
        if (end - begin == 3 && text.tempSubStringBetween(begin, end) == "INF") {
            return "infinity";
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
        return unit_style ? "unit" : "percentSign";
    case UNUM_SIGN_FIELD:
        return begin < text.length() && text.charAt(begin) == '+'
                   ? "plusSign"
                   : "minusSign";
    case UNUM_EXPONENT_SYMBOL_FIELD:
        return "exponentSeparator";
    case UNUM_EXPONENT_SIGN_FIELD:
        return "exponentMinusSign";
    case UNUM_EXPONENT_FIELD:
        return "exponentInteger";
    case UNUM_PERMILL_FIELD:
        return "percentSign";
    case UNUM_COMPACT_FIELD:
        return "compact";
    case UNUM_MEASURE_UNIT_FIELD:
        return "unit";
    case UNUM_APPROXIMATELY_SIGN_FIELD:
        return "approximatelySign";
    default:
        return "literal";
    }
}

bool append_parts(std::string& out, const icu::FormattedValue& formatted,
                  bool unit_style, bool is_nan, bool output_source,
                  RangeSourceTracker* tracker) {
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString text = formatted.toString(status);
    if (U_FAILURE(status)) {
        return false;
    }
    std::vector<Span> regions;
    regions.push_back(Span{-1, 0, text.length()});
    ConstrainedFieldPosition position;
    while (formatted.nextPosition(position, status)) {
        std::int32_t category = position.getCategory();
        std::int32_t field = position.getField();
        if (category == UFIELD_CATEGORY_NUMBER_RANGE_SPAN) {
            if (tracker != nullptr) {
                tracker->add(field, position.getStart(), position.getLimit());
            }
        } else {
            regions.push_back(
                Span{field, position.getStart(), position.getLimit()});
        }
    }
    if (U_FAILURE(status)) {
        return false;
    }
    std::vector<Span> parts = flatten_regions(std::move(regions));
    out.push_back('[');
    bool first = true;
    for (const Span& part : parts) {
        if (!first) out.push_back(',');
        first = false;
        const char* type = "literal";
        if (part.field != -1) {
            type = field_type(part.field, text, part.begin, part.end, unit_style,
                              is_nan);
        }
        out += "{\"t\":";
        out += quote(type);
        out += ",\"v\":";
        out += quote16(text.tempSubStringBetween(part.begin, part.end));
        if (output_source) {
            out += ",\"src\":";
            out += quote(tracker != nullptr
                             ? tracker->source(part.begin, part.end)
                             : "shared");
        }
        out.push_back('}');
    }
    out.push_back(']');
    return true;
}

std::string format_result(const icu::FormattedValue& formatted, bool unit_style,
                          bool is_nan, bool output_source,
                          RangeSourceTracker* tracker) {
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString text = formatted.toString(status);
    if (U_FAILURE(status)) {
        return error("TypeError", "ICU error while formatting the number");
    }
    std::string out = "{\"s\":";
    out += quote16(text);
    out += ",\"p\":";
    if (!append_parts(out, formatted, unit_style, is_nan, output_source, tracker)) {
        return error("TypeError", "ICU error while formatting the number");
    }
    out.push_back('}');
    return out;
}

bool is_nan_kind(std::string_view kind, std::string_view text) {
    return kind == "n" && (text == "NaN" || text == "nan");
}

std::string op_format(const Args& args) {
    const std::string_view kind = argument(args, 0);
    const std::string_view text = argument(args, 1);
    NumberOptions options = read_number_options(args, 2);
    UErrorCode status = U_ZERO_ERROR;
    LocalizedNumberFormatter formatter = build_formatter(options, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    FormattedNumber formatted;
    if (!format_value(formatter, kind, text, formatted, status)) {
        return error("TypeError", "ICU error while formatting the number");
    }
    return format_result(formatted, options.style == "unit",
                         is_nan_kind(kind, text), false, nullptr);
}

std::string op_range(const Args& args) {
    const std::string_view kind1 = argument(args, 0);
    const std::string_view text1 = argument(args, 1);
    const std::string_view kind2 = argument(args, 2);
    const std::string_view text2 = argument(args, 3);
    NumberOptions options = read_number_options(args, 4);
    UErrorCode status = U_ZERO_ERROR;
    LocalizedNumberFormatter formatter = build_formatter(options, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    Locale locale = locale_from(options.locale, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    LocalizedNumberRangeFormatter range_formatter;
    {
        UErrorCode build_status = U_ZERO_ERROR;
        range_formatter = NumberRangeFormatter::with()
                              .numberFormatterBoth(formatter.withoutLocale())
                              .locale(locale);
        status = build_status;
    }
    Formattable first;
    Formattable second;
    if (!format_range_value(kind1, text1, first, status) ||
        !format_range_value(kind2, text2, second, status)) {
        return error("TypeError", "ICU error while formatting the number range");
    }
    status = U_ZERO_ERROR;
    FormattedNumberRange formatted =
        range_formatter.formatFormattableRange(first, second, status);
    if (U_FAILURE(status)) {
        return error("TypeError", "ICU error while formatting the number range");
    }
    RangeSourceTracker tracker;
    return format_result(formatted, options.style == "unit", false, true, &tracker);
}

std::string op_select(const Args& args) {
    const std::string_view kind = argument(args, 0);
    const std::string_view text = argument(args, 1);
    SelectOptions options = read_select_options(args, 2);
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from(options.locale, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    UPluralType plural_type =
        options.type == "ordinal" ? UPLURAL_TYPE_ORDINAL : UPLURAL_TYPE_CARDINAL;
    PluralRules* rules = PluralRules::forLocale(locale, plural_type, status);
    if (U_FAILURE(status) || rules == nullptr) {
        delete rules;
        return error("RangeError", "Incorrect locale information provided");
    }
    LocalizedNumberFormatter formatter = build_select_formatter(options, status);
    if (U_FAILURE(status)) {
        delete rules;
        return error("RangeError", "Incorrect locale information provided");
    }
    FormattedNumber formatted;
    if (!format_value(formatter, kind, text, formatted, status)) {
        delete rules;
        return error("TypeError", "ICU error while selecting plural category");
    }
    status = U_ZERO_ERROR;
    UnicodeString category = rules->select(formatted, status);
    delete rules;
    if (U_FAILURE(status)) {
        return error("TypeError", "ICU error while selecting plural category");
    }
    std::string out = "{\"c\":";
    out += quote16(category);
    out.push_back('}');
    return out;
}

std::string op_select_range(const Args& args) {
    const std::string_view kind1 = argument(args, 0);
    const std::string_view text1 = argument(args, 1);
    const std::string_view kind2 = argument(args, 2);
    const std::string_view text2 = argument(args, 3);
    SelectOptions options = read_select_options(args, 4);
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from(options.locale, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    UPluralType plural_type =
        options.type == "ordinal" ? UPLURAL_TYPE_ORDINAL : UPLURAL_TYPE_CARDINAL;
    PluralRules* rules = PluralRules::forLocale(locale, plural_type, status);
    if (U_FAILURE(status) || rules == nullptr) {
        delete rules;
        return error("RangeError", "Incorrect locale information provided");
    }
    LocalizedNumberFormatter formatter = build_select_formatter(options, status);
    if (U_FAILURE(status)) {
        delete rules;
        return error("RangeError", "Incorrect locale information provided");
    }
    LocalizedNumberRangeFormatter range_formatter =
        NumberRangeFormatter::with()
            .numberFormatterBoth(formatter.withoutLocale())
            .locale(locale);
    Formattable first;
    Formattable second;
    if (!format_range_value(kind1, text1, first, status) ||
        !format_range_value(kind2, text2, second, status)) {
        delete rules;
        return error("TypeError", "ICU error while selecting plural category");
    }
    status = U_ZERO_ERROR;
    FormattedNumberRange range =
        range_formatter.formatFormattableRange(first, second, status);
    if (U_FAILURE(status)) {
        delete rules;
        return error("TypeError", "ICU error while selecting plural category");
    }
    status = U_ZERO_ERROR;
    UnicodeString category = rules->select(range, status);
    delete rules;
    if (U_FAILURE(status)) {
        return error("TypeError", "ICU error while selecting plural category");
    }
    std::string out = "{\"c\":";
    out += quote16(category);
    out.push_back('}');
    return out;
}

std::string op_categories(const Args& args) {
    const std::string_view locale_tag = argument(args, 0);
    const std::string_view type = argument(args, 1);
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from(locale_tag, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    UPluralType plural_type =
        type == "ordinal" ? UPLURAL_TYPE_ORDINAL : UPLURAL_TYPE_CARDINAL;
    PluralRules* rules = PluralRules::forLocale(locale, plural_type, status);
    if (U_FAILURE(status) || rules == nullptr) {
        delete rules;
        return error("RangeError", "Incorrect locale information provided");
    }
    status = U_ZERO_ERROR;
    StringEnumeration* keywords = rules->getKeywords(status);
    if (U_FAILURE(status) || keywords == nullptr) {
        delete keywords;
        delete rules;
        return error("TypeError", "ICU error while reading plural categories");
    }
    std::set<std::string> available;
    keywords->reset(status);
    for (;;) {
        std::int32_t length = 0;
        const char* keyword = keywords->next(&length, status);
        if (keyword == nullptr || U_FAILURE(status)) {
            break;
        }
        available.insert(std::string(keyword, static_cast<std::size_t>(length)));
    }
    delete keywords;
    delete rules;
    static const char* const order[] = {"zero", "one", "two",
                                        "few",  "many", "other"};
    std::string out = "{\"categories\":[";
    bool first = true;
    for (const char* category : order) {
        if (available.find(category) == available.end()) {
            continue;
        }
        if (!first) out.push_back(',');
        first = false;
        out += quote(category);
    }
    out += "]}";
    return out;
}


const std::set<std::string>& plural_rules_locales() {
    static const std::set<std::string>* locales = [] {
        auto* result = new std::set<std::string>();
        UErrorCode status = U_ZERO_ERROR;
        std::unique_ptr<StringEnumeration> enumeration(
            PluralRules::getAvailableLocales(status));
        if (U_FAILURE(status) || enumeration == nullptr) {
            return result;
        }
        status = U_ZERO_ERROR;
        const char* locale = nullptr;
        while ((locale = enumeration->next(nullptr, status)) != nullptr &&
               U_SUCCESS(status)) {
            std::string tag(locale);
            std::replace(tag.begin(), tag.end(), '_', '-');
            result->insert(tag);
        }
        return result;
    }();
    return *locales;
}

std::string op_plural_locale(const Args& args) {
    const std::string base(argument(args, 0));
    const std::set<std::string>& available = plural_rules_locales();
    std::string candidate = base;
    while (!candidate.empty()) {
        if (available.find(candidate) != available.end()) {
            return "{\"locale\":" + quote(candidate) + "}";
        }
        std::size_t pos = candidate.rfind('-');
        if (pos == std::string::npos) {
            break;
        }
        candidate.erase(pos);
    }
    return "{\"locale\":" + quote(base) + "}";
}

std::string op_currency_digits(const Args& args) {
    const std::string_view currency = argument(args, 0);
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString code = UnicodeString::fromUTF8(std::string(currency));
    std::uint32_t digits =
        ucurr_getDefaultFractionDigits(code.getBuffer(), &status);
    if (U_FAILURE(status)) {
        digits = 2;
    }
    std::string out = "{\"digits\":";
    out += std::to_string(digits);
    out.push_back('}');
    return out;
}

bool valid_numbering_system(const std::string& value) {
    if (value == "native" || value == "traditio" || value == "finance") {
        return false;
    }
    UErrorCode status = U_ZERO_ERROR;
    NumberingSystem* system =
        NumberingSystem::createInstanceByName(value.c_str(), status);
    bool ok = U_SUCCESS(status) && system != nullptr && !system->isAlgorithmic();
    delete system;
    return ok;
}

std::string op_numbering_system_valid(const Args& args) {
    const std::string requested(argument(args, 0));
    const bool valid = !requested.empty() && valid_numbering_system(requested);
    return std::string("{\"valid\":") + (valid ? "true" : "false") + "}";
}

std::string op_numbering_system(const Args& args) {
    const std::string_view locale_tag = argument(args, 0);
    const std::string requested(argument(args, 1));
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from(locale_tag, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    if (!requested.empty() && valid_numbering_system(requested)) {
        UErrorCode name_status = U_ZERO_ERROR;
        NumberingSystem* system =
            NumberingSystem::createInstanceByName(requested.c_str(), name_status);
        std::string name = "latn";
        if (U_SUCCESS(name_status) && system != nullptr) {
            name = system->getName();
        }
        delete system;
        return "{\"nu\":" + quote(name) + "}";
    }
    status = U_ZERO_ERROR;
    NumberingSystem* system = NumberingSystem::createInstance(locale, status);
    std::string name = "latn";
    if (U_SUCCESS(status) && system != nullptr && !system->isAlgorithmic()) {
        name = system->getName();
    }
    delete system;
    return "{\"nu\":" + quote(name) + "}";
}

} // namespace

std::string number(std::string_view op, const Args& args) {
    try {
        if (op == "format") return op_format(args);
        if (op == "range") return op_range(args);
        if (op == "select") return op_select(args);
        if (op == "selectRange") return op_select_range(args);
        if (op == "categories") return op_categories(args);
        if (op == "currencyDigits") return op_currency_digits(args);
        if (op == "numberingSystem") return op_numbering_system(args);
        if (op == "pluralLocale") return op_plural_locale(args);
        if (op == "numberingSystemValid") return op_numbering_system_valid(args);
        return error("Error", "unknown intl number operation");
    } catch (...) {
        return error("Error", "internal error in the intl number backend");
    }
}

} // namespace njs_intl
