// Shared contract between the Rust Intl bridge and the ICU-backed native
// backend groups.
//
// Every backend implements one function in `namespace njs_intl`:
//
//   std::string GROUP(std::string_view op, const Args& args);
//
// Inputs are strings produced by the JavaScript layer.  Text that needs exact
// UTF-16 preservation (including lone surrogates) is exchanged as lower-case
// hex, four characters per UTF-16 code unit, and decoded with `from_hex`.
// Output is a complete JSON text for `JSON.parse` in JavaScript.  Backends
// report recoverable failures with `error()`; the JavaScript layer converts
// the `$error` object into the matching ECMAScript error.
//
// This header is the only shared C++ surface.  Keep it dependency-light: every
// group compiles it, including groups that do not use ICU matching helpers.

#ifndef NJS_INTL_BRIDGE_HPP
#define NJS_INTL_BRIDGE_HPP

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#include <unicode/locid.h>
#include <unicode/stringpiece.h>
#include <unicode/uchar.h>
#include <unicode/unistr.h>
#include <unicode/utypes.h>

namespace njs_intl {

using Args = std::vector<std::string_view>;

namespace detail {

inline char hex_digit(std::uint32_t value) {
    return static_cast<char>(value < 10 ? ('0' + value) : ('a' + (value - 10)));
}

inline int hex_value(char value) {
    if (value >= '0' && value <= '9') {
        return value - '0';
    }
    if (value >= 'a' && value <= 'f') {
        return value - 'a' + 10;
    }
    if (value >= 'A' && value <= 'F') {
        return value - 'A' + 10;
    }
    return -1;
}

inline void append_u_escape(std::string& out, std::uint32_t value) {
    out += "\\u";
    out += hex_digit((value >> 12) & 0xF);
    out += hex_digit((value >> 8) & 0xF);
    out += hex_digit((value >> 4) & 0xF);
    out += hex_digit(value & 0xF);
}

inline void append_json_string(std::string& out, std::string_view value) {
    out.push_back('"');
    for (unsigned char unit : value) {
        switch (unit) {
        case '"':
            out += "\\\"";
            break;
        case '\\':
            out += "\\\\";
            break;
        case '\b':
            out += "\\b";
            break;
        case '\f':
            out += "\\f";
            break;
        case '\n':
            out += "\\n";
            break;
        case '\r':
            out += "\\r";
            break;
        case '\t':
            out += "\\t";
            break;
        default:
            if (unit < 0x20) {
                append_u_escape(out, unit);
            } else {
                out.push_back(static_cast<char>(unit));
            }
            break;
        }
    }
    out.push_back('"');
}

} // namespace detail

/** JSON string literal for UTF-8 text. */
inline std::string quote(std::string_view value) {
    std::string out;
    out.reserve(value.size() + 2);
    detail::append_json_string(out, value);
    return out;
}

/**
 * JSON string literal for a UTF-16 string, emitted per code unit.
 *
 * Non-ASCII code units are always written as `\uXXXX` escapes.  That keeps
 * lone surrogates round-trippable through `JSON.parse`, which is required by
 * ECMA-402 for inputs such as `Intl.ListFormat` items.
 */
inline std::string quote16(const icu::UnicodeString& value) {
    std::string out;
    out.reserve(static_cast<std::size_t>(value.length()) * 6 + 2);
    out.push_back('"');
    for (int32_t index = 0; index < value.length(); ++index) {
        std::uint16_t unit = value.charAt(index);
        if (unit == '"') {
            out += "\\\"";
        } else if (unit == '\\') {
            out += "\\\\";
        } else if (unit >= 0x20 && unit < 0x7F) {
            out.push_back(static_cast<char>(unit));
        } else {
            detail::append_u_escape(out, unit);
        }
    }
    out.push_back('"');
    return out;
}

/** Decode four-hex-digit code units, as produced by the JS `utf16Hex`. */
inline icu::UnicodeString from_hex(std::string_view hex) {
    std::size_t units = hex.size() / 4;
    icu::UnicodeString out;
    if (units == 0) {
        return out;
    }
    // `getBuffer` works in int32_t code-unit counts; reject inputs that cannot
    // be represented instead of truncating the cast into a negative capacity.
    if (units > static_cast<std::size_t>(INT32_MAX)) {
        return out;
    }
    int32_t count = static_cast<int32_t>(units);
    // While the buffer is open, `setCharAt` is not permitted; write through
    // the returned code-unit pointer and publish the length once at the end.
    char16_t* buffer = out.getBuffer(count);
    if (buffer == nullptr) {
        return out;
    }
    for (std::size_t index = 0; index < units; ++index) {
        std::uint32_t unit = 0;
        bool valid = true;
        for (std::size_t digit = 0; digit < 4; ++digit) {
            int value = detail::hex_value(hex[index * 4 + digit]);
            if (value < 0) {
                valid = false;
                break;
            }
            unit = (unit << 4) | static_cast<std::uint32_t>(value);
        }
        buffer[index] = static_cast<char16_t>(valid ? unit : 0xFFFD);
    }
    out.releaseBuffer(count);
    return out;
}

/** True language-tag parse: every byte must be consumed by ICU. */
inline icu::Locale parse_locale(std::string_view tag, UErrorCode& status) {
    if (U_FAILURE(status)) {
        return icu::Locale::getRoot();
    }
    // `uloc_forLanguageTag` has no explicit input length and silently stops at
    // the first ill-formed subtag.  The temporary NUL-terminated copy (locale
    // tags cannot contain NUL) plus the parsed-length check turns that into a
    // strict parse: every byte must have been consumed.
    // ICU takes int32_t capacities, so refuse inputs that cannot be expressed.
    if (tag.size() > static_cast<std::size_t>(INT32_MAX) - 64) {
        status = U_ILLEGAL_ARGUMENT_ERROR;
        return icu::Locale::getRoot();
    }
    std::string input(tag);
    std::string buffer(input.size() + 64, '\0');
    for (;;) {
        if (buffer.size() > static_cast<std::size_t>(INT32_MAX)) {
            status = U_ILLEGAL_ARGUMENT_ERROR;
            return icu::Locale::getRoot();
        }
        int32_t parsed = 0;
        UErrorCode local = status;
        int32_t size = uloc_forLanguageTag(input.c_str(),
                                           buffer.data(),
                                           static_cast<int32_t>(buffer.size()),
                                           &parsed,
                                           &local);
        if (local == U_BUFFER_OVERFLOW_ERROR) {
            // The overflow return value is the required length excluding NUL.
            if (size < 0 || static_cast<std::size_t>(size) >=
                                static_cast<std::size_t>(INT32_MAX)) {
                status = U_ILLEGAL_ARGUMENT_ERROR;
                return icu::Locale::getRoot();
            }
            buffer.resize(static_cast<std::size_t>(size) + 1);
            continue;
        }
        status = local;
        if (U_FAILURE(status) || size < 0) {
            return icu::Locale::getRoot();
        }
        if (parsed != static_cast<int32_t>(input.size())) {
            status = U_ILLEGAL_ARGUMENT_ERROR;
            return icu::Locale::getRoot();
        }
        // An exactly-fitting buffer reports U_STRING_NOT_TERMINATED_WARNING
        // and leaves no NUL, so terminate explicitly before constructing.
        buffer.resize(static_cast<std::size_t>(size) + 1);
        buffer[static_cast<std::size_t>(size)] = '\0';
        return icu::Locale(buffer.c_str());
    }
}

/** Standard recoverable-error payload understood by the JS core. */
inline std::string error(std::string_view name, std::string_view message) {
    std::string out = "{\"$error\":{\"name\":";
    out += quote(name);
    out += ",\"message\":";
    out += quote(message);
    out += "}}";
    return out;
}

// ---------------------------------------------------------------------------
// JSON helpers shared by more than one backend.  They are convenience only;
// a group may build its output differently.
// ---------------------------------------------------------------------------

inline std::string string_array(const std::vector<std::string>& values) {
    std::string out = "[";
    for (std::size_t index = 0; index < values.size(); ++index) {
        if (index != 0) {
            out.push_back(',');
        }
        out += quote(values[index]);
    }
    out.push_back(']');
    return out;
}

inline std::string number_array(const std::vector<int32_t>& values) {
    std::string out = "[";
    for (std::size_t index = 0; index < values.size(); ++index) {
        if (index != 0) {
            out.push_back(',');
        }
        out += std::to_string(values[index]);
    }
    out.push_back(']');
    return out;
}

inline std::string bool_value(bool value) {
    return value ? "true" : "false";
}

inline std::string null_value() {
    return "null";
}

inline std::string object_start() {
    return "{";
}

/** Append `"key":value` to an object that already contains `count` fields. */
inline void object_field(std::string& out, std::size_t& count,
                         std::string_view key, std::string_view json_value) {
    if (count != 0) {
        out.push_back(',');
    }
    out += quote(key);
    out.push_back(':');
    out += json_value;
    ++count;
}

} // namespace njs_intl

// ---------------------------------------------------------------------------
// Rust -> C++ dispatcher implemented by bridge.cc.
//
// Arguments are byte slices, never NUL-terminated: locale tags are ASCII but
// group implementations must treat them as `std::string_view`.  The returned
// buffer is owned by the bridge and released with `njs_intl_free`.
// ---------------------------------------------------------------------------

extern "C" {

const char* njs_intl_call(const char* group, std::size_t group_len,
                          const char* op, std::size_t op_len,
                          const char* const* args, const std::size_t* arg_lens,
                          std::size_t argc, std::size_t* out_len);

void njs_intl_free(const char* pointer);

}

#endif // NJS_INTL_BRIDGE_HPP
