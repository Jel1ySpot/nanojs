// Intl.DateTimeFormat ICU backend.
//
// ECMA-402 option validation, locale canonicalization, Date clipping and the
// public object model live in src/js/intl/date.js.  This translation unit
// receives only normalized values and drives ICU:
//
//   resolved  locale, calendar, numberingSystem, timeZone, dateStyle,
//             timeStyle, weekday, era, year, month, day, dayPeriod, hour,
//             minute, second, fractionalSecondDigits, timeZoneName,
//             hourCycle, hour12, hourCycleExtension
//   format    milliseconds followed by the resolved fields above
//   parts     milliseconds followed by the resolved fields above
//   range     start milliseconds, end milliseconds, resolved fields
//   rangeToParts  start milliseconds, end milliseconds, resolved fields
//   validate  kind ("calendar" or "numberingSystem"), locale, candidate
//   timezone  requested time zone identifier
//   default-timezone
//
// Empty strings mean "not requested" / "use the locale default".  The
// JavaScript layer has already resolved explicit calendar and numberingSystem
// options; this backend additionally verifies them because ICU has no separate
// validity predicate.

#include "bridge.hpp"

#include <unicode/calendar.h>
#include <unicode/datefmt.h>
#include <unicode/dcfmtsym.h>
#include <unicode/dtfmtsym.h>
#include <unicode/decimfmt.h>
#include <unicode/dtitvfmt.h>
#include <unicode/dtptngen.h>
#include <unicode/fieldpos.h>
#include <unicode/formattedvalue.h>
#include <unicode/gregocal.h>
#include <unicode/locid.h>
#include <unicode/numfmt.h>
#include <unicode/numsys.h>
#include <unicode/smpdtfmt.h>
#include <unicode/strenum.h>
#include <unicode/timezone.h>
#include <unicode/ucal.h>
#include <unicode/udat.h>
#include <unicode/unistr.h>
#include <unicode/utypes.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdlib>
#include <map>
#include <set>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace njs_intl {
namespace {

using icu::Calendar;
using icu::ConstrainedFieldPosition;
using icu::DateFormat;
using icu::DateInterval;
using icu::DateIntervalFormat;
using icu::DateFormatSymbols;
using icu::DateTimePatternGenerator;
using icu::DecimalFormat;
using icu::FieldPosition;
using icu::FieldPositionIterator;
using icu::FormattedDateInterval;
using icu::GregorianCalendar;
using icu::Locale;
using icu::NumberFormat;
using icu::SimpleDateFormat;
using icu::StringEnumeration;
using icu::TimeZone;
using icu::UnicodeString;

constexpr double kMaxTime = 8640000000000000.0;
// ECMAScript time, the beginning of time for the Gregorian cutover.  This
// makes ICU's Gregorian calendar proleptic, matching Date.
constexpr double kGregorianChange = -9007199254740992.0;

enum class HourCycle : int8_t {
    kUndefined = 0,
    kH11,
    kH12,
    kH23,
    kH24,
};

struct State {
    std::string locale;
    std::string calendar;
    std::string numbering_system;
    std::string time_zone;
    std::string date_style;
    std::string time_style;
    std::string weekday;
    std::string era;
    std::string year;
    std::string month;
    std::string day;
    std::string day_period;
    std::string hour;
    std::string minute;
    std::string second;
    std::string fractional_second_digits;
    std::string time_zone_name;
    std::string hour_cycle;
    std::string hour12;
    std::string hour_cycle_extension;

    bool has_hour() const { return !hour.empty(); }
    bool has_date_style() const { return !date_style.empty(); }
    bool has_time_style() const { return !time_style.empty(); }
    bool has_style() const { return has_date_style() || has_time_style(); }
};

std::string_view argument(const Args& args, std::size_t index) {
    return index < args.size() ? args[index] : std::string_view();
}

bool parse_time(std::string_view text, double& value) {
    if (text.empty()) {
        return false;
    }
    // The JavaScript layer clips to the Date range before calling here, so a
    // signed 64-bit integer is sufficient and avoids locale-sensitive strtod.
    std::size_t index = 0;
    bool negative = false;
    if (text[index] == '+' || text[index] == '-') {
        negative = text[index] == '-';
        ++index;
    }
    if (index == text.size()) {
        return false;
    }
    std::uint64_t magnitude = 0;
    for (; index < text.size(); ++index) {
        unsigned char ch = static_cast<unsigned char>(text[index]);
        if (ch < '0' || ch > '9') {
            return false;
        }
        magnitude = magnitude * 10 + static_cast<std::uint64_t>(ch - '0');
        if (magnitude > static_cast<std::uint64_t>(kMaxTime)) {
            return false;
        }
    }
    value = static_cast<double>(magnitude);
    if (negative) {
        value = -value;
    }
    return true;
}

std::string ascii_upper(std::string_view text) {
    std::string out(text);
    for (char& ch : out) {
        unsigned char value = static_cast<unsigned char>(ch);
        if (value >= 'a' && value <= 'z') {
            ch = static_cast<char>(value - ('a' - 'A'));
        }
    }
    return out;
}


Locale locale_from_tag(std::string_view tag, UErrorCode& status) {
    return parse_locale(tag, status);
}

HourCycle hour_cycle_from_string(std::string_view value) {
    if (value == "h11") return HourCycle::kH11;
    if (value == "h12") return HourCycle::kH12;
    if (value == "h23") return HourCycle::kH23;
    if (value == "h24") return HourCycle::kH24;
    return HourCycle::kUndefined;
}

const char* hour_cycle_name(HourCycle cycle) {
    switch (cycle) {
    case HourCycle::kH11:
        return "h11";
    case HourCycle::kH12:
        return "h12";
    case HourCycle::kH23:
        return "h23";
    case HourCycle::kH24:
        return "h24";
    case HourCycle::kUndefined:
    default:
        return "";
    }
}

HourCycle hour_cycle_from_icu(UDateFormatHourCycle value) {
    switch (value) {
    case UDAT_HOUR_CYCLE_11:
        return HourCycle::kH11;
    case UDAT_HOUR_CYCLE_12:
        return HourCycle::kH12;
    case UDAT_HOUR_CYCLE_23:
        return HourCycle::kH23;
    case UDAT_HOUR_CYCLE_24:
        return HourCycle::kH24;
    default:
        return HourCycle::kUndefined;
    }
}

bool is_twelve_hour(HourCycle cycle) {
    return cycle == HourCycle::kH11 || cycle == HourCycle::kH12;
}

bool is_twenty_four_hour(HourCycle cycle) {
    return cycle == HourCycle::kH23 || cycle == HourCycle::kH24;
}

HourCycle resolve_hour_cycle(const State& state, HourCycle default_cycle,
                             const Locale& locale) {
    if (!state.hour12.empty()) {
        if (state.hour12 == "true") {
            if (is_twelve_hour(default_cycle)) {
                return default_cycle;
            }
            if (std::string_view(locale.getLanguage()) == "ja" ||
                std::string_view(locale.getCountry()) == "JP") {
                return HourCycle::kH11;
            }
            return HourCycle::kH12;
        }
        if (state.hour12 == "false") {
            if (is_twenty_four_hour(default_cycle)) {
                return default_cycle;
            }
            return HourCycle::kH23;
        }
    }
    if (!state.hour_cycle.empty()) {
        HourCycle cycle = hour_cycle_from_string(state.hour_cycle);
        if (cycle != HourCycle::kUndefined) {
            return cycle;
        }
    }
    if (!state.hour_cycle_extension.empty()) {
        HourCycle cycle = hour_cycle_from_string(state.hour_cycle_extension);
        if (cycle != HourCycle::kUndefined) {
            return cycle;
        }
    }
    return default_cycle;
}

char16_t hour_cycle_letter(HourCycle cycle) {
    switch (cycle) {
    case HourCycle::kH11:
        return u'K';
    case HourCycle::kH12:
        return u'h';
    case HourCycle::kH23:
        return u'H';
    case HourCycle::kH24:
        return u'k';
    case HourCycle::kUndefined:
    default:
        return u'j';
    }
}

HourCycle hour_cycle_from_pattern(const UnicodeString& pattern) {
    bool quoted = false;
    for (int32_t index = 0; index < pattern.length(); ++index) {
        char16_t ch = pattern.charAt(index);
        if (ch == u'\'') {
            quoted = !quoted;
            continue;
        }
        if (quoted) {
            continue;
        }
        switch (ch) {
        case u'K':
            return HourCycle::kH11;
        case u'h':
            return HourCycle::kH12;
        case u'H':
            return HourCycle::kH23;
        case u'k':
            return HourCycle::kH24;
        default:
            break;
        }
    }
    return HourCycle::kUndefined;
}

// V8 applies the requested hour cycle by rewriting only the hour symbol and
// preserving everything else in the best-fit pattern.
UnicodeString replace_hour_cycle(const UnicodeString& pattern,
                                 HourCycle cycle) {
    if (cycle == HourCycle::kUndefined) {
        return pattern;
    }
    char16_t replacement = hour_cycle_letter(cycle);
    UnicodeString result;
    bool replace = true;
    char16_t previous = 0;
    for (int32_t index = 0; index < pattern.length(); ++index) {
        char16_t ch = pattern.charAt(index);
        switch (ch) {
        case u'\'':
            replace = !replace;
            result.append(ch);
            break;
        case u'H':
        case u'h':
        case u'K':
        case u'k':
            // ICU can join a day number and an hour without a separator when
            // the hour symbol changes; keep the visible gap V8 inserts.
            if (replace && previous == u'd') {
                result.append(u' ');
            }
            result.append(replace ? replacement : ch);
            break;
        default:
            result.append(ch);
            break;
        }
        previous = ch;
    }
    return result;
}

UnicodeString replace_skeleton_hour(const UnicodeString& skeleton,
                                    HourCycle cycle) {
    if (cycle == HourCycle::kUndefined) {
        return skeleton;
    }
    char16_t replacement = hour_cycle_letter(cycle);
    UnicodeString result;
    for (int32_t index = 0; index < skeleton.length(); ++index) {
        char16_t ch = skeleton.charAt(index);
        switch (ch) {
        // ICU-20437: the day-period markers are regenerated by getBestPattern.
        case u'a':
        case u'b':
        case u'B':
            break;
        case u'h':
        case u'H':
        case u'K':
        case u'k':
            result.append(replacement);
            break;
        default:
            result.append(ch);
            break;
        }
    }
    return result;
}

void set_hour_letter_skeleton(std::string& skeleton, HourCycle cycle,
                              bool two_digit) {
    char letter = 'j';
    switch (cycle) {
    case HourCycle::kH11:
        letter = 'K';
        break;
    case HourCycle::kH12:
        letter = 'h';
        break;
    case HourCycle::kH23:
        letter = 'H';
        break;
    case HourCycle::kH24:
        letter = 'k';
        break;
    case HourCycle::kUndefined:
    default:
        letter = 'j';
        break;
    }
    skeleton.push_back(letter);
    if (two_digit) {
        skeleton.push_back(letter);
    }
}

std::string skeleton_from_state(const State& state, HourCycle cycle) {
    std::string skeleton;
    if (!state.weekday.empty()) {
        if (state.weekday == "narrow") skeleton += "EEEEE";
        else if (state.weekday == "long") skeleton += "EEEE";
        else skeleton += "EEE";
    }
    if (!state.era.empty()) {
        if (state.era == "narrow") skeleton += "GGGGG";
        else if (state.era == "long") skeleton += "GGGG";
        else skeleton += "GGG";
    }
    if (!state.year.empty()) {
        skeleton += state.year == "2-digit" ? "yy" : "y";
    }
    if (!state.month.empty()) {
        if (state.month == "narrow") skeleton += "MMMMM";
        else if (state.month == "long") skeleton += "MMMM";
        else if (state.month == "short") skeleton += "MMM";
        else if (state.month == "2-digit") skeleton += "MM";
        else skeleton += "M";
    }
    if (!state.day.empty()) {
        skeleton += state.day == "2-digit" ? "dd" : "d";
    }
    if (!state.day_period.empty()) {
        if (state.day_period == "narrow") skeleton += "BBBBB";
        else if (state.day_period == "long") skeleton += "BBBB";
        else skeleton += "B";
    }
    if (!state.hour.empty()) {
        set_hour_letter_skeleton(skeleton, cycle, state.hour == "2-digit");
    }
    if (!state.minute.empty()) {
        skeleton += state.minute == "2-digit" ? "mm" : "m";
    }
    if (!state.second.empty()) {
        skeleton += state.second == "2-digit" ? "ss" : "s";
    }
    if (!state.fractional_second_digits.empty()) {
        for (char ch : state.fractional_second_digits) {
            if (ch >= '1' && ch <= '3') {
                int count = ch - '0';
                for (int index = 0; index < count; ++index) {
                    skeleton.push_back('S');
                }
                break;
            }
        }
    }
    if (!state.time_zone_name.empty()) {
        if (state.time_zone_name == "long") skeleton += "zzzz";
        else if (state.time_zone_name == "short") skeleton += "z";
        else if (state.time_zone_name == "longOffset") skeleton += "OOOO";
        else if (state.time_zone_name == "shortOffset") skeleton += "O";
        else if (state.time_zone_name == "longGeneric") skeleton += "vvvv";
        else if (state.time_zone_name == "shortGeneric") skeleton += "v";
    }
    return skeleton;
}

bool parse_offset_identifier(std::string_view input, std::string& canonical) {
    if (input.size() < 3 || (input[0] != '+' && input[0] != '-')) {
        return false;
    }
    auto digit = [](char ch) { return ch >= '0' && ch <= '9'; };
    if (!digit(input[1]) || !digit(input[2])) {
        return false;
    }
    int hours = (input[1] - '0') * 10 + (input[2] - '0');
    int minutes = 0;
    if (input.size() == 3) {
        // Hours only.
    } else if (input.size() == 5 && digit(input[3]) && digit(input[4])) {
        minutes = (input[3] - '0') * 10 + (input[4] - '0');
    } else if (input.size() == 6 && input[3] == ':' && digit(input[4]) &&
               digit(input[5])) {
        minutes = (input[4] - '0') * 10 + (input[5] - '0');
    } else {
        return false;
    }
    if (hours > 23 || minutes > 59) {
        return false;
    }
    if (hours == 0 && minutes == 0) {
        canonical = "+00:00";
        return true;
    }
    canonical.clear();
    canonical.push_back(input[0]);
    canonical.push_back(static_cast<char>('0' + hours / 10));
    canonical.push_back(static_cast<char>('0' + hours % 10));
    canonical.push_back(':');
    canonical.push_back(static_cast<char>('0' + minutes / 10));
    canonical.push_back(static_cast<char>('0' + minutes % 10));
    return true;
}

std::string offset_to_icu_id(std::string_view canonical) {
    // canonical is [+-]HH:MM.
    std::string id("GMT");
    id.append(canonical.data(), canonical.size());
    return id;
}

const std::vector<std::string>& available_zone_ids() {
    static const std::vector<std::string> ids = [] {
        std::vector<std::string> result;
        UErrorCode status = U_ZERO_ERROR;
        std::unique_ptr<StringEnumeration> enumeration(
            TimeZone::createEnumeration(status));
        if (U_FAILURE(status) || enumeration == nullptr) {
            return result;
        }
        for (;;) {
            const UnicodeString* id = enumeration->snext(status);
            if (id == nullptr || U_FAILURE(status)) {
                break;
            }
            std::string value;
            id->toUTF8String(value);
            result.push_back(std::move(value));
        }
        return result;
    }();
    return ids;
}

const std::set<std::string>& legacy_zone_ids() {
    // ICU's tzcode adds these aliases from its private icuzones data; they are
    // not IANA Zone or Link names and ECMA-402 rejects them.
    static const std::set<std::string> values = {
        "ACT", "AET", "AGT", "ART", "AST", "BET", "BST", "CAT", "CNT",
        "CST", "CTT", "EAT", "ECT", "IET", "IST", "JST", "MIT", "NET",
        "NST", "PLT", "PNT", "PRT", "PST", "SST", "VST",
    };
    return values;
}

const std::map<std::string, std::string>& zone_id_map() {
    static const std::map<std::string, std::string> map = [] {
        std::map<std::string, std::string> result;
        for (const std::string& id : available_zone_ids()) {
            std::string upper = ascii_upper(id);
            if (legacy_zone_ids().count(upper) != 0) {
                continue;
            }
            result.emplace(std::move(upper), id);
        }
        return result;
    }();
    return map;
}

std::string map_canonical_zone(const UnicodeString& canonical) {
    if (canonical == UnicodeString("Etc/UTC", -1, US_INV) ||
        canonical == UnicodeString("Etc/GMT", -1, US_INV)) {
        return "UTC";
    }
    if (canonical.startsWith(UnicodeString("GMT", -1, US_INV))) {
        std::string result;
        canonical.tempSubString(3).toUTF8String(result);
        return result;
    }
    std::string result;
    canonical.toUTF8String(result);
    return result;
}

struct ZoneResult {
    std::unique_ptr<TimeZone> zone;
    std::string canonical;
};

bool canonicalize_zone(std::string_view input, ZoneResult& result,
                       std::string& message) {
    std::string offset;
    if (parse_offset_identifier(input, offset)) {
        std::string icu_id = offset_to_icu_id(offset);
        result.zone.reset(
            TimeZone::createTimeZone(UnicodeString::fromUTF8(icu_id)));
        if (result.zone == nullptr) {
            message = "Invalid time zone specified: " + std::string(input);
            return false;
        }
        result.canonical = offset;
        return true;
    }

    std::string upper = ascii_upper(input);
    const auto& map = zone_id_map();
    auto found = map.find(upper);
    if (found == map.end()) {
        message = "Invalid time zone specified: " + std::string(input);
        return false;
    }
    const std::string& id = found->second;

    std::unique_ptr<TimeZone> zone(
        TimeZone::createTimeZone(UnicodeString::fromUTF8(id)));
    if (zone == nullptr) {
        message = "Invalid time zone specified: " + std::string(input);
        return false;
    }
    UnicodeString name;
    zone->getID(name);
    if (name.isEmpty() || name == UnicodeString("Etc/Unknown", -1, US_INV)) {
        message = "Invalid time zone specified: " + std::string(input);
        return false;
    }
    // ECMA-402 2026 stores the matched [[Identifier]]; it must not be replaced
    // with a primary identifier, preserving e.g. Asia/Calcutta and
    // Australia/Canberra exactly as given.
    result.canonical = id;
    result.zone = std::move(zone);
    return true;
}

std::string default_time_zone() {
    std::unique_ptr<TimeZone> zone(TimeZone::createDefault());
    if (zone == nullptr) {
        return "UTC";
    }
    UnicodeString name;
    zone->getID(name);
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString canonical;
    TimeZone::getCanonicalID(name, canonical, status);
    if (U_FAILURE(status)) {
        return "UTC";
    }
    return map_canonical_zone(canonical);
}

std::string default_numbering_system(const Locale& locale) {
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<NumberFormat> format(
        NumberFormat::createInstance(locale, UNUM_DECIMAL, status));
    if (format == nullptr || U_FAILURE(status)) {
        return "latn";
    }
    DecimalFormat* decimal = dynamic_cast<DecimalFormat*>(format.get());
    if (decimal == nullptr || decimal->getDecimalFormatSymbols() == nullptr) {
        return "latn";
    }
    const char* name = decimal->getDecimalFormatSymbols()->getNumberingSystemName();
    return (name == nullptr || *name == '\0') ? "latn" : std::string(name);
}

std::string calendar_from_icu(const char* type) {
    if (type == nullptr) {
        return "";
    }
    if (std::string_view(type) == "gregorian") {
        return "gregory";
    }
    if (std::string_view(type) == "ethiopic-amete-alem") {
        return "ethioaa";
    }
    return std::string(type);
}


// The calendar option accepts BCP-47 calendar values.  ICU reports legacy
// calendar type names, so convert them before comparing.
std::string bcp47_calendar_from_type(const char* type) {
    if (type == nullptr) {
        return "";
    }
    if (std::string_view(type) == "gregorian") return "gregory";
    if (std::string_view(type) == "ethiopic-amete-alem") return "ethioaa";
    return std::string(type);
}

const std::set<std::string>& supported_calendars() {
    static const std::set<std::string> values = [] {
        std::set<std::string> result;
        UErrorCode status = U_ZERO_ERROR;
        std::unique_ptr<StringEnumeration> enumeration(
            Calendar::getKeywordValuesForLocale("calendar", Locale::getRoot(),
                                                false, status));
        if (U_FAILURE(status) || enumeration == nullptr) {
            return result;
        }
        for (;;) {
            const char* value = enumeration->next(nullptr, status);
            if (value == nullptr || U_FAILURE(status)) {
                break;
            }
            result.insert(bcp47_calendar_from_type(value));
        }
        return result;
    }();
    return values;
}

std::string fallback_islamic_calendar(const Locale& locale) {
    static const std::set<std::string> accepted = {
        "islamic-umalqura", "islamic-civil", "islamic-tbla",
    };
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<StringEnumeration> enumeration(
        Calendar::getKeywordValuesForLocale("calendar", locale, false, status));
    if (U_SUCCESS(status) && enumeration != nullptr) {
        for (;;) {
            const char* value = enumeration->next(nullptr, status);
            if (value == nullptr || U_FAILURE(status)) {
                break;
            }
            std::string calendar = bcp47_calendar_from_type(value);
            if (accepted.count(calendar) != 0) {
                return calendar;
            }
        }
    }
    return "islamic-civil";
}

bool canonical_calendar(std::string_view candidate, const Locale& locale,
                        std::string& canonical) {
    // ICU canonicalizes the CLDR aliases (islamicc -> islamic-civil and
    // ethiopic-amete-alem -> ethioaa) when parsing a Unicode keyword value.
    std::string tag = "und-u-ca-";
    tag.append(candidate.data(), candidate.size());
    UErrorCode status = U_ZERO_ERROR;
    Locale probe = Locale::createFromName(tag.c_str());
    std::string keyword =
        probe.getUnicodeKeywordValue<std::string>("ca", status);
    if (U_FAILURE(status) || keyword.empty()) {
        return false;
    }
    std::string value = bcp47_calendar_from_type(keyword.c_str());
    // ICU reports the legacy keyword "yes" for "gregorian"; ECMA-402 exposes
    // the BCP-47 value "gregory".
    if (value == "yes") {
        value = "gregory";
    }
    if (supported_calendars().count(value) == 0) {
        return false;
    }
    // ECMA-402 2026 replaces the deprecated "islamic" and "islamic-rgsa"
    // calendars with an implementation-defined calendar from AvailableCalendars.
    if (value == "islamic" || value == "islamic-rgsa") {
        value = fallback_islamic_calendar(locale);
    }
    canonical = value;
    return true;
}

bool canonical_numbering_system(std::string_view candidate,
                                std::string& canonical) {
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<icu::NumberingSystem> system(
        icu::NumberingSystem::createInstanceByName(candidate.data(), status));
    if (system == nullptr || U_FAILURE(status) || system->isAlgorithmic()) {
        return false;
    }
    const char* name = system->getName();
    if (name == nullptr || *name == '\0') {
        return false;
    }
    canonical = name;
    return true;
}


const char* part_type_for_field(int32_t field) {
    switch (field) {
    case UDAT_YEAR_FIELD:
    case UDAT_EXTENDED_YEAR_FIELD:
    case UDAT_YEAR_WOY_FIELD:
        return "year";
    case UDAT_YEAR_NAME_FIELD:
        return "yearName";
    case UDAT_MONTH_FIELD:
    case UDAT_STANDALONE_MONTH_FIELD:
        return "month";
    case UDAT_DATE_FIELD:
        return "day";
    case UDAT_HOUR_OF_DAY1_FIELD:
    case UDAT_HOUR_OF_DAY0_FIELD:
    case UDAT_HOUR1_FIELD:
    case UDAT_HOUR0_FIELD:
        return "hour";
    case UDAT_MINUTE_FIELD:
        return "minute";
    case UDAT_SECOND_FIELD:
        return "second";
    case UDAT_DAY_OF_WEEK_FIELD:
    case UDAT_DOW_LOCAL_FIELD:
    case UDAT_STANDALONE_DAY_FIELD:
        return "weekday";
    case UDAT_AM_PM_FIELD:
    case UDAT_AM_PM_MIDNIGHT_NOON_FIELD:
    case UDAT_FLEXIBLE_DAY_PERIOD_FIELD:
        return "dayPeriod";
    case UDAT_TIMEZONE_FIELD:
    case UDAT_TIMEZONE_RFC_FIELD:
    case UDAT_TIMEZONE_GENERIC_FIELD:
    case UDAT_TIMEZONE_SPECIAL_FIELD:
    case UDAT_TIMEZONE_LOCALIZED_GMT_OFFSET_FIELD:
    case UDAT_TIMEZONE_ISO_FIELD:
    case UDAT_TIMEZONE_ISO_LOCAL_FIELD:
        return "timeZoneName";
    case UDAT_ERA_FIELD:
        return "era";
    case UDAT_FRACTIONAL_SECOND_FIELD:
        return "fractionalSecond";
    case UDAT_RELATED_YEAR_FIELD:
        return "relatedYear";
    default:
        return nullptr;
    }
}

void append_part(std::string& out, bool& first, const char* type,
                 const UnicodeString& value, const char* source = nullptr) {
    if (!first) {
        out.push_back(',');
    }
    first = false;
    out += "{\"type\":";
    out += quote(type);
    out += ",\"value\":";
    out += quote16(value);
    if (source != nullptr) {
        out += ",\"source\":";
        out += quote(source);
    }
    out.push_back('}');
}


struct Formatter {
    std::unique_ptr<SimpleDateFormat> date_format;
    HourCycle hour_cycle = HourCycle::kUndefined;
    bool hour_cycle_active = false;
    std::string calendar;
    std::string numbering_system;
    UnicodeString pattern;
    Locale locale;
};

std::string icu_failure(const char* operation) {
    return error("Error", std::string("Intl.DateTimeFormat failed during ") +
                              operation);
}

bool build_formatter(const State& state, Formatter& result,
                     std::string& error_text) {
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from_tag(state.locale, status);
    if (U_FAILURE(status)) {
        error_text = "Incorrect locale information provided";
        return false;
    }

    if (!state.calendar.empty()) {
        status = U_ZERO_ERROR;
        locale.setUnicodeKeywordValue("ca", state.calendar, status);
        if (U_FAILURE(status)) {
            error_text = "Invalid calendar : " + state.calendar;
            return false;
        }
    }
    if (!state.numbering_system.empty()) {
        status = U_ZERO_ERROR;
        locale.setUnicodeKeywordValue("nu", state.numbering_system, status);
        if (U_FAILURE(status)) {
            error_text = "Invalid numberingSystem : " + state.numbering_system;
            return false;
        }
    }

    status = U_ZERO_ERROR;
    std::unique_ptr<DateTimePatternGenerator> generator(
        DateTimePatternGenerator::createInstance(locale, status));
    if (generator == nullptr || U_FAILURE(status)) {
        error_text = "Cannot create a date time pattern generator";
        return false;
    }

    status = U_ZERO_ERROR;
    UDateFormatHourCycle default_icu_cycle = generator->getDefaultHourCycle(status);
    HourCycle default_cycle =
        U_SUCCESS(status) ? hour_cycle_from_icu(default_icu_cycle)
                          : HourCycle::kH23;
    HourCycle cycle = resolve_hour_cycle(state, default_cycle, locale);
    bool active = false;

    ZoneResult zone;
    std::string zone_message;
    if (!canonicalize_zone(state.time_zone, zone, zone_message)) {
        error_text = zone_message;
        return false;
    }

    std::unique_ptr<SimpleDateFormat> date_format;

    if (state.has_style()) {
        DateFormat::EStyle date_style = DateFormat::kDefault;
        DateFormat::EStyle time_style = DateFormat::kDefault;
        auto convert_style = [](const std::string& value) {
            if (value == "full") return DateFormat::kFull;
            if (value == "long") return DateFormat::kLong;
            if (value == "medium") return DateFormat::kMedium;
            return DateFormat::kShort;
        };
        if (state.has_date_style()) {
            date_style = convert_style(state.date_style);
        }
        if (state.has_time_style()) {
            time_style = convert_style(state.time_style);
            active = true;
        }

        DateFormat* created = nullptr;
        if (state.has_date_style() && state.has_time_style()) {
            created = DateFormat::createDateTimeInstance(date_style, time_style,
                                                         locale);
        } else if (state.has_date_style()) {
            created = DateFormat::createDateInstance(date_style, locale);
        } else {
            created = DateFormat::createTimeInstance(time_style, locale);
        }
        if (created == nullptr) {
            error_text = "Cannot create a date time formatter";
            return false;
        }
        date_format.reset(static_cast<SimpleDateFormat*>(created));

        status = U_ZERO_ERROR;
        UnicodeString pattern;
        date_format->toPattern(pattern);
        if (state.has_time_style()) {
            HourCycle pattern_cycle = hour_cycle_from_pattern(pattern);
            if (pattern_cycle != cycle) {
                status = U_ZERO_ERROR;
                UnicodeString skeleton =
                    DateTimePatternGenerator::staticGetSkeleton(pattern, status);
                if (U_FAILURE(status)) {
                    error_text = "Cannot build a date time skeleton";
                    return false;
                }
                skeleton = replace_skeleton_hour(skeleton, cycle);
                if (!skeleton.isEmpty()) {
                    status = U_ZERO_ERROR;
                    pattern = generator->getBestPattern(
                        skeleton, UDATPG_MATCH_HOUR_FIELD_LENGTH, status);
                    if (U_FAILURE(status)) {
                        error_text = "Cannot create a date time pattern";
                        return false;
                    }
                    pattern = replace_hour_cycle(pattern, cycle);
                    status = U_ZERO_ERROR;
                    std::unique_ptr<SimpleDateFormat> replaced(
                        new SimpleDateFormat(pattern, locale, status));
                    if (U_FAILURE(status) || replaced == nullptr) {
                        error_text = "Cannot create a date time formatter";
                        return false;
                    }
                    date_format = std::move(replaced);
                }
            }
        }
        status = U_ZERO_ERROR;
        date_format->toPattern(result.pattern);
    } else {
        std::string skeleton = skeleton_from_state(state, cycle);
        active = state.has_hour();
        status = U_ZERO_ERROR;
        UnicodeString pattern;
        if (skeleton.empty()) {
            // No component was requested; the JavaScript layer normally adds
            // the locale defaults, but keep an ICU-valid fallback.
            skeleton = "yMd";
        }
        pattern = generator->getBestPattern(
            UnicodeString::fromUTF8(skeleton), UDATPG_MATCH_HOUR_FIELD_LENGTH,
            status);
        if (U_FAILURE(status)) {
            error_text = "Cannot create a date time pattern";
            return false;
        }
        if (active) {
            pattern = replace_hour_cycle(pattern, cycle);
        }
        status = U_ZERO_ERROR;
        date_format.reset(new SimpleDateFormat(pattern, locale, status));
        if (U_FAILURE(status) || date_format == nullptr) {
            error_text = "Cannot create a date time formatter";
            return false;
        }
        status = U_ZERO_ERROR;
        date_format->toPattern(result.pattern);
    }

    status = U_ZERO_ERROR;
    std::unique_ptr<Calendar> calendar(
        Calendar::createInstance(zone.zone.release(), locale, status));
    if (calendar == nullptr || U_FAILURE(status)) {
        error_text = "Cannot create a calendar for the requested time zone";
        return false;
    }
    if (std::string_view(calendar->getType()) == "gregorian" ||
        std::string_view(calendar->getType()) == "iso8601") {
        status = U_ZERO_ERROR;
        static_cast<GregorianCalendar*>(calendar.get())
            ->setGregorianChange(kGregorianChange, status);
        if (U_FAILURE(status)) {
            error_text = "Cannot configure the Gregorian calendar";
            return false;
        }
    }
    date_format->adoptCalendar(calendar.release());

    result.date_format = std::move(date_format);
    result.hour_cycle = cycle;
    result.hour_cycle_active = active;
    result.calendar = calendar_from_icu(
        result.date_format->getCalendar()->getType());
    result.numbering_system = state.numbering_system.empty()
                                  ? default_numbering_system(locale)
                                  : state.numbering_system;
    result.locale = locale;
    return true;
}

bool create_state(const Args& args, std::size_t base, State& state,
                  std::string& error_text) {
    if (args.size() < base + 20) {
        error_text = "Invalid Intl.DateTimeFormat backend arguments";
        return false;
    }
    state.locale = std::string(argument(args, base + 0));
    state.calendar = std::string(argument(args, base + 1));
    state.numbering_system = std::string(argument(args, base + 2));
    state.time_zone = std::string(argument(args, base + 3));
    state.date_style = std::string(argument(args, base + 4));
    state.time_style = std::string(argument(args, base + 5));
    state.weekday = std::string(argument(args, base + 6));
    state.era = std::string(argument(args, base + 7));
    state.year = std::string(argument(args, base + 8));
    state.month = std::string(argument(args, base + 9));
    state.day = std::string(argument(args, base + 10));
    state.day_period = std::string(argument(args, base + 11));
    state.hour = std::string(argument(args, base + 12));
    state.minute = std::string(argument(args, base + 13));
    state.second = std::string(argument(args, base + 14));
    state.fractional_second_digits =
        std::string(argument(args, base + 15));
    state.time_zone_name = std::string(argument(args, base + 16));
    state.hour_cycle = std::string(argument(args, base + 17));
    state.hour12 = std::string(argument(args, base + 18));
    state.hour_cycle_extension = std::string(argument(args, base + 19));
    return true;
}


void normalize_narrow_space(UnicodeString& text) {
    text.findAndReplace(UnicodeString(0x202f), UnicodeString(0x20));
}

bool is_islamic_calendar(std::string_view calendar) {
    return calendar.rfind("islamic", 0) == 0;
}

bool has_negative_islamic_year(const Formatter& formatter, UDate time) {
    if (!is_islamic_calendar(formatter.calendar) ||
        formatter.date_format->getCalendar() == nullptr) {
        return false;
    }
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<Calendar> calendar(
        formatter.date_format->getCalendar()->clone());
    if (calendar == nullptr) {
        return false;
    }
    calendar->setTime(time, status);
    if (U_FAILURE(status)) {
        return false;
    }
    int32_t year = calendar->get(UCAL_YEAR, status);
    return U_SUCCESS(status) && year < 1;
}

UnicodeString era_override_for(const UnicodeString& pattern,
                               std::string_view requested_style) {
    int count = 0;
    for (int32_t index = 0; index < pattern.length() && count < 4; ++index) {
        if (pattern.charAt(index) == u'G') {
            ++count;
        }
    }
    if (requested_style == "long" || count >= 4) {
        return UnicodeString("Before Hijra", -1, US_INV);
    }
    if (requested_style == "short" || count == 3) {
        return UnicodeString("BH", -1, US_INV);
    }
    return UnicodeString("B", -1, US_INV);
}

UnicodeString format_with_era_override(SimpleDateFormat& format, UDate time,
                                       const UnicodeString* era_override,
                                       const UnicodeString* missing_era) {
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString raw;
    FieldPositionIterator iterator;
    format.format(time, raw, &iterator, status);
    if (U_FAILURE(status)) {
        return raw;
    }
    UnicodeString result;
    int32_t previous = 0;
    bool saw_era = false;
    FieldPosition position;
    while (iterator.next(position)) {
        int32_t begin = position.getBeginIndex();
        int32_t end = position.getEndIndex();
        if (begin < 0 || end < begin || end > raw.length()) {
            continue;
        }
        if (previous < begin) {
            result.append(raw.tempSubStringBetween(previous, begin));
        }
        if (position.getField() == UDAT_ERA_FIELD) {
            const UnicodeString value = raw.tempSubStringBetween(begin, end);
            if (era_override != nullptr) {
                result.append(*era_override);
                saw_era = true;
            } else if (value.isEmpty() && missing_era != nullptr) {
                result.append(*missing_era);
                saw_era = true;
            } else {
                result.append(value);
                saw_era = !value.isEmpty();
            }
        } else {
            result.append(raw.tempSubStringBetween(begin, end));
        }
        previous = end;
    }
    if (previous < raw.length()) {
        result.append(raw.tempSubString(previous));
    }
    if (!saw_era && missing_era != nullptr) {
        if (result.isEmpty() || result.charAt(result.length() - 1) != u' ') {
            result.append(u' ');
        }
        result.append(*missing_era);
    }
    return result;
}

const UnicodeString* coptic_era_name(SimpleDateFormat& format,
                                     std::string_view style,
                                     UnicodeString& storage) {
    const DateFormatSymbols* symbols = format.getDateFormatSymbols();
    if (symbols == nullptr) {
        return nullptr;
    }
    int32_t count = 0;
    const UnicodeString* names = nullptr;
    if (style == "long") {
        names = symbols->getEraNames(count);
    } else if (style == "narrow") {
        names = symbols->getNarrowEras(count);
    } else {
        names = symbols->getEras(count);
    }
    if (names == nullptr || count <= 0) {
        return nullptr;
    }
    for (int32_t index = 0; index < count; ++index) {
        if (!names[index].isEmpty()) {
            storage = names[index];
            return &storage;
        }
    }
    return nullptr;
}

std::string field_parts(const UnicodeString& formatted,
                        FieldPositionIterator& iterator,
                        const UnicodeString* era_override,
                        const UnicodeString* missing_era, bool& saw_era) {
    std::string out("[");
    bool first = true;
    int32_t previous = 0;
    FieldPosition position;
    while (iterator.next(position)) {
        int32_t begin = position.getBeginIndex();
        int32_t end = position.getEndIndex();
        if (begin < 0 || end < begin || end > formatted.length()) {
            continue;
        }
        if (previous < begin) {
            append_part(out, first, "literal",
                        formatted.tempSubStringBetween(previous, begin));
        }
        const char* type = part_type_for_field(position.getField());
        if (type != nullptr) {
            if (position.getField() == UDAT_ERA_FIELD) {
                const UnicodeString value =
                    formatted.tempSubStringBetween(begin, end);
                if (era_override != nullptr) {
                    append_part(out, first, type, *era_override);
                    saw_era = true;
                } else if (value.isEmpty() && missing_era != nullptr) {
                    append_part(out, first, type, *missing_era);
                    saw_era = true;
                } else {
                    append_part(out, first, type, value);
                    saw_era = !value.isEmpty();
                }
            } else {
                append_part(out, first, type,
                            formatted.tempSubStringBetween(begin, end));
            }
        }
        previous = end;
    }
    if (previous < formatted.length()) {
        append_part(out, first, "literal",
                    formatted.tempSubString(previous));
    }
    if (!saw_era && missing_era != nullptr) {
        if (formatted.isEmpty() ||
            formatted.charAt(formatted.length() - 1) != u' ') {
            append_part(out, first, "literal", UnicodeString(" ", -1, US_INV));
        }
        append_part(out, first, "era", *missing_era);
    }
    out.push_back(']');
    return out;
}

struct RangeEvent {
    bool span = false;
    int32_t field = 0;
    int32_t start = 0;
    int32_t limit = 0;
};

struct RangeTracker {
    int32_t start[2] = {0, 0};
    int32_t limit[2] = {0, 0};

    const char* source(int32_t begin, int32_t end) const {
        for (int index = 0; index < 2; ++index) {
            if (start[index] <= begin && begin <= limit[index] &&
                start[index] <= end && end <= limit[index]) {
                return index == 0 ? "startRange" : "endRange";
            }
        }
        return "shared";
    }
};

std::string range_parts_from_events(const UnicodeString& formatted,
                                    const std::vector<RangeEvent>& events) {
    std::string out("[");
    bool first = true;
    int32_t previous = 0;
    RangeTracker tracker;
    for (const RangeEvent& event : events) {
        if (event.span) {
            if (event.field >= 0 && event.field <= 1) {
                tracker.start[event.field] = event.start;
                tracker.limit[event.field] = event.limit;
            }
            continue;
        }
        if (event.start < previous || event.limit < event.start ||
            event.limit > formatted.length()) {
            continue;
        }
        if (previous < event.start) {
            append_part(out, first, "literal",
                        formatted.tempSubStringBetween(previous, event.start),
                        tracker.source(previous, event.start));
        }
        const char* type = part_type_for_field(event.field);
        if (type != nullptr) {
            append_part(out, first, type,
                        formatted.tempSubStringBetween(event.start, event.limit),
                        tracker.source(event.start, event.limit));
        }
        previous = event.limit;
    }
    if (previous < formatted.length()) {
        append_part(out, first, "literal", formatted.tempSubString(previous),
                    tracker.source(previous, formatted.length()));
    }
    out.push_back(']');
    return out;
}

bool collect_range_events(FormattedDateInterval& formatted,
                          UErrorCode& status,
                          std::vector<RangeEvent>& events, bool& has_span) {
    ConstrainedFieldPosition position;
    while (formatted.nextPosition(position, status)) {
        int32_t category = position.getCategory();
        int32_t field = position.getField();
        int32_t start = position.getStart();
        int32_t limit = position.getLimit();
        if (category == UFIELD_CATEGORY_DATE_INTERVAL_SPAN) {
            has_span = true;
            events.push_back(RangeEvent{true, field, start, limit});
        } else if (category == UFIELD_CATEGORY_DATE) {
            events.push_back(RangeEvent{false, field, start, limit});
        }
    }
    return U_SUCCESS(status);
}

std::string op_resolved(const Args& args) {
    State state;
    std::string error_text;
    if (!create_state(args, 0, state, error_text)) {
        return error("TypeError", error_text);
    }
    Formatter formatter;
    if (!build_formatter(state, formatter, error_text)) {
        return error("RangeError", error_text);
    }

    const UnicodeString& pattern = formatter.pattern;
    std::string out("{");
    std::size_t count = 0;
    object_field(out, count, "calendar", quote(formatter.calendar));
    if (!formatter.numbering_system.empty()) {
        object_field(out, count, "numberingSystem",
                     quote(formatter.numbering_system));
    }
    if (formatter.hour_cycle_active &&
        formatter.hour_cycle != HourCycle::kUndefined) {
        object_field(out, count, "hourCycle",
                     quote(hour_cycle_name(formatter.hour_cycle)));
        object_field(out, count, "hour12",
                     bool_value(is_twelve_hour(formatter.hour_cycle)));
    }

    struct FieldPair {
        const char* option;
        const char* key;
        const char* value;
    };
    // Longer spellings must be tested first when one contains another.
    static const FieldPair pairs[] = {
        {"weekday", "EEEEE", "narrow"}, {"weekday", "EEEE", "long"},
        {"weekday", "EEE", "short"},    {"weekday", "ccccc", "narrow"},
        {"weekday", "cccc", "long"},    {"weekday", "ccc", "short"},
        {"era", "GGGGG", "narrow"},     {"era", "GGGG", "long"},
        {"era", "GGG", "short"},        {"year", "yy", "2-digit"},
        {"year", "y", "numeric"},       {"year", "YY", "2-digit"},
        {"year", "Y", "numeric"},       {"month", "MMMMM", "narrow"},
        {"month", "MMMM", "long"},      {"month", "MMM", "short"},
        {"month", "MM", "2-digit"},     {"month", "M", "numeric"},
        {"month", "LLLLL", "narrow"},   {"month", "LLLL", "long"},
        {"month", "LLL", "short"},      {"month", "LL", "2-digit"},
        {"month", "L", "numeric"},      {"day", "dd", "2-digit"},
        {"day", "d", "numeric"},        {"dayPeriod", "BBBBB", "narrow"},
        {"dayPeriod", "bbbbb", "narrow"}, {"dayPeriod", "BBBB", "long"},
        {"dayPeriod", "bbbb", "long"},  {"dayPeriod", "B", "short"},
        {"dayPeriod", "b", "short"},    {"hour", "HH", "2-digit"},
        {"hour", "H", "numeric"},       {"hour", "hh", "2-digit"},
        {"hour", "h", "numeric"},       {"hour", "kk", "2-digit"},
        {"hour", "k", "numeric"},       {"hour", "KK", "2-digit"},
        {"hour", "K", "numeric"},       {"minute", "mm", "2-digit"},
        {"minute", "m", "numeric"},     {"second", "ss", "2-digit"},
        {"second", "s", "numeric"},     {"timeZoneName", "zzzz", "long"},
        {"timeZoneName", "z", "short"}, {"timeZoneName", "OOOO", "longOffset"},
        {"timeZoneName", "O", "shortOffset"},
        {"timeZoneName", "vvvv", "longGeneric"},
        {"timeZoneName", "v", "shortGeneric"},
    };

    if (state.date_style.empty() && state.time_style.empty()) {
        const char* field_options[] = {"weekday", "era", "year", "month",
                                       "day", "dayPeriod", "hour", "minute",
                                       "second"};
        for (std::size_t index = 0; index < 9; ++index) {
            for (const FieldPair& pair : pairs) {
                if (field_options[index] == std::string_view(pair.option) &&
                    pattern.indexOf(UnicodeString(pair.key, -1, US_INV)) >= 0) {
                    object_field(out, count, field_options[index],
                                 quote(pair.value));
                    break;
                }
            }
        }

        int digits = 0;
        for (int32_t index = 0; index < pattern.length() && digits < 3;
             ++index) {
            if (pattern.charAt(index) == u'S') {
                ++digits;
            }
        }
        if (digits > 0) {
            object_field(out, count, "fractionalSecondDigits",
                         std::to_string(digits));
        }

        for (const FieldPair& pair : pairs) {
            if (std::string_view(pair.option) == "timeZoneName" &&
                pattern.indexOf(UnicodeString(pair.key, -1, US_INV)) >= 0) {
                object_field(out, count, "timeZoneName", quote(pair.value));
                break;
            }
        }
    }

    out.push_back('}');
    return out;
}

std::string op_format(const Args& args, bool as_parts) {
    double time = 0;
    if (!parse_time(argument(args, 0), time)) {
        return error("RangeError", "Invalid time value");
    }
    State state;
    std::string error_text;
    if (!create_state(args, 1, state, error_text)) {
        return error("TypeError", error_text);
    }
    Formatter formatter;
    if (!build_formatter(state, formatter, error_text)) {
        return error("RangeError", error_text);
    }
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString formatted;
    UnicodeString era_override;
    UnicodeString missing_era;
    const UnicodeString* era_override_ptr = nullptr;
    const UnicodeString* missing_era_ptr = nullptr;
    if (has_negative_islamic_year(formatter, time)) {
        era_override = era_override_for(formatter.pattern, state.era);
        era_override_ptr = &era_override;
    } else if (formatter.calendar == "coptic" && !state.era.empty()) {
        missing_era_ptr = coptic_era_name(*formatter.date_format, state.era,
                                          missing_era);
    }
    if (as_parts) {
        FieldPositionIterator iterator;
        formatter.date_format->format(time, formatted, &iterator, status);
        if (U_FAILURE(status)) {
            return icu_failure("formatting");
        }
        normalize_narrow_space(formatted);
        bool saw_era = false;
        return field_parts(formatted, iterator, era_override_ptr,
                           missing_era_ptr, saw_era);
    }
    if (era_override_ptr != nullptr || missing_era_ptr != nullptr) {
        formatted = format_with_era_override(
            *formatter.date_format, time, era_override_ptr, missing_era_ptr);
    } else {
        formatter.date_format->format(time, formatted);
    }
    normalize_narrow_space(formatted);
    return quote16(formatted);
}

std::unique_ptr<DateIntervalFormat> create_interval_formatter(
    Formatter& formatter) {
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString skeleton =
        DateTimePatternGenerator::staticGetSkeleton(formatter.pattern, status);
    if (U_FAILURE(status)) {
        return nullptr;
    }
    Locale locale = formatter.locale;
    if (formatter.hour_cycle_active &&
        formatter.hour_cycle != HourCycle::kUndefined) {
        status = U_ZERO_ERROR;
        locale.setUnicodeKeywordValue(
            "hc", hour_cycle_name(formatter.hour_cycle), status);
        if (U_FAILURE(status)) {
            return nullptr;
        }
    }
    status = U_ZERO_ERROR;
    std::unique_ptr<DateIntervalFormat> interval(
        DateIntervalFormat::createInstance(skeleton, locale, status));
    if (interval == nullptr || U_FAILURE(status)) {
        return nullptr;
    }
    if (formatter.date_format->getCalendar() != nullptr) {
        interval->setTimeZone(formatter.date_format->getCalendar()->getTimeZone());
    }
    return interval;
}

std::string field_parts_with_source(const UnicodeString& formatted,
                                    FieldPositionIterator& iterator);

std::string op_range(const Args& args, bool as_parts) {
    double start = 0;
    double end = 0;
    if (!parse_time(argument(args, 0), start) ||
        !parse_time(argument(args, 1), end)) {
        return error("RangeError", "Invalid time value");
    }
    State state;
    std::string error_text;
    if (!create_state(args, 2, state, error_text)) {
        return error("TypeError", error_text);
    }
    Formatter formatter;
    if (!build_formatter(state, formatter, error_text)) {
        return error("RangeError", error_text);
    }
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from_tag(state.locale, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    std::unique_ptr<DateIntervalFormat> interval =
        create_interval_formatter(formatter);
    if (interval == nullptr) {
        return icu_failure("range formatting");
    }

    const Calendar* base_calendar = formatter.date_format->getCalendar();
    if (base_calendar == nullptr) {
        return icu_failure("range formatting");
    }
    std::unique_ptr<Calendar> first(base_calendar->clone());
    std::unique_ptr<Calendar> second(base_calendar->clone());
    if (first == nullptr || second == nullptr) {
        return icu_failure("range formatting");
    }
    first->setTime(start, status);
    second->setTime(end, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Invalid time value");
    }

    status = U_ZERO_ERROR;
    FormattedDateInterval formatted = interval->formatToValue(*first, *second,
                                                              status);
    if (U_FAILURE(status)) {
        return icu_failure("range formatting");
    }
    status = U_ZERO_ERROR;
    std::vector<RangeEvent> events;
    bool has_span = false;
    if (!collect_range_events(formatted, status, events, has_span)) {
        return icu_failure("range formatting");
    }
    UnicodeString text = formatted.toString(status);
    if (U_FAILURE(status)) {
        return icu_failure("range formatting");
    }
    normalize_narrow_space(text);

    if (!has_span) {
        // V8 falls back to the single-date formatter when ICU did not emit a
        // range span (equal endpoint values, for example).
        if (as_parts) {
            status = U_ZERO_ERROR;
            UnicodeString single;
            FieldPositionIterator iterator;
            formatter.date_format->format(start, single, &iterator, status);
            if (U_FAILURE(status)) {
                return icu_failure("range formatting");
            }
            normalize_narrow_space(single);
            return field_parts_with_source(single, iterator);
        }
        status = U_ZERO_ERROR;
        UnicodeString single;
        formatter.date_format->format(start, single);
        normalize_narrow_space(single);
        return quote16(single);
    }

    if (as_parts) {
        return range_parts_from_events(text, events);
    }
    return quote16(text);
}

std::string field_parts_with_source(const UnicodeString& formatted,
                                    FieldPositionIterator& iterator) {
    std::string out("[");
    bool first = true;
    int32_t previous = 0;
    FieldPosition position;
    while (iterator.next(position)) {
        int32_t begin = position.getBeginIndex();
        int32_t end = position.getEndIndex();
        if (begin < 0 || end < begin || end > formatted.length()) {
            continue;
        }
        if (previous < begin) {
            append_part(out, first, "literal",
                        formatted.tempSubStringBetween(previous, begin),
                        "shared");
        }
        const char* type = part_type_for_field(position.getField());
        if (type != nullptr) {
            append_part(out, first, type,
                        formatted.tempSubStringBetween(begin, end), "shared");
        }
        previous = end;
    }
    if (previous < formatted.length()) {
        append_part(out, first, "literal", formatted.tempSubString(previous),
                    "shared");
    }
    out.push_back(']');
    return out;
}

std::string op_validate(const Args& args) {
    const std::string_view kind = argument(args, 0);
    const std::string_view locale_tag = argument(args, 1);
    const std::string_view candidate = argument(args, 2);
    UErrorCode status = U_ZERO_ERROR;
    Locale locale = locale_from_tag(locale_tag, status);
    if (U_FAILURE(status)) {
        return error("RangeError", "Incorrect locale information provided");
    }
    std::string canonical;
    bool valid = false;
    if (kind == "calendar") {
        valid = canonical_calendar(candidate, locale, canonical);
    } else if (kind == "numberingSystem") {
        valid = canonical_numbering_system(candidate, canonical);
    } else {
        return error("Error", "unknown validation kind");
    }
    if (!valid) {
        return std::string("{\"valid\":false}");
    }
    return std::string("{\"valid\":true,\"value\":") + quote(canonical) + "}";
}

std::string op_timezone(const Args& args) {
    ZoneResult result;
    std::string message;
    if (!canonicalize_zone(argument(args, 0), result, message)) {
        return error("RangeError", message);
    }
    return quote(result.canonical);
}

} // namespace

std::string date(std::string_view op, const Args& args) {
    try {
        if (op == "resolved") return op_resolved(args);
        if (op == "format") return op_format(args, false);
        if (op == "parts") return op_format(args, true);
        if (op == "range") return op_range(args, false);
        if (op == "rangeToParts") return op_range(args, true);
        if (op == "validate") return op_validate(args);
        if (op == "timezone") return op_timezone(args);
        if (op == "default-timezone") return quote(default_time_zone());
        return error("Error", "unknown intl date operation");
    } catch (...) {
        return error("Error", "internal error in the intl date backend");
    }
}

} // namespace njs_intl
