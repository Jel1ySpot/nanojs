// Dispatch from the Rust `__njs_intl_call` bridge to the group backends.
//
// Each group unit implements:
//   std::string njs_intl::GROUP(std::string_view op, const Args& args);
//
// build.rs compiles a group only when its source file exists, so a partially
// populated tree still links.  A call for a missing group is a hard error
// rather than a fabricated value.

#include "bridge.hpp"

#include <cstdlib>
#include <cstring>
#include <exception>
#include <new>
#include <string>
#include <string_view>

namespace njs_intl {

std::string locale(std::string_view op, const Args& args);

#ifdef NJS_INTL_HAVE_NUMBER
std::string number(std::string_view op, const Args& args);
#endif
#ifdef NJS_INTL_HAVE_DATE
std::string date(std::string_view op, const Args& args);
#endif
#ifdef NJS_INTL_HAVE_TEXT
std::string text(std::string_view op, const Args& args);
#endif
#ifdef NJS_INTL_HAVE_NAMES
std::string names(std::string_view op, const Args& args);
#endif

namespace {

std::string dispatch(std::string_view group, std::string_view op,
                     const Args& args) {
    if (group == "locale") {
        return locale(op, args);
    }
#ifdef NJS_INTL_HAVE_NUMBER
    if (group == "number") {
        return number(op, args);
    }
#endif
#ifdef NJS_INTL_HAVE_DATE
    if (group == "date") {
        return date(op, args);
    }
#endif
#ifdef NJS_INTL_HAVE_TEXT
    if (group == "text") {
        return text(op, args);
    }
#endif
#ifdef NJS_INTL_HAVE_NAMES
    if (group == "names") {
        return names(op, args);
    }
#endif
    return error("Error", "Intl backend group '" + std::string(group) +
                              "' is not available in this build");
}

} // namespace

} // namespace njs_intl

extern "C" const char* njs_intl_call(const char* group, std::size_t group_len,
                                     const char* op, std::size_t op_len,
                                     const char* const* args,
                                     const std::size_t* arg_lens,
                                     std::size_t argc, std::size_t* out_len) {
    std::string result;
    try {
        njs_intl::Args values;
        values.reserve(argc);
        for (std::size_t index = 0; index < argc; ++index) {
            if (arg_lens[index] == 0) {
                values.emplace_back("", 0);
            } else if (args[index] != nullptr) {
                values.emplace_back(args[index], arg_lens[index]);
            } else {
                values.emplace_back("", 0);
            }
        }
        if (group == nullptr || op == nullptr) {
            result = njs_intl::error("Error", "Intl bridge received a null call");
        } else {
            result = njs_intl::dispatch(std::string_view(group, group_len),
                                        std::string_view(op, op_len), values);
        }
    } catch (const std::bad_alloc&) {
        result = njs_intl::error("Error", "Intl backend ran out of memory");
    } catch (const std::exception& error) {
        result = njs_intl::error("Error",
                                 std::string("Intl backend failure: ") + error.what());
    } catch (...) {
        result = njs_intl::error("Error", "Intl backend failure");
    }

    // Return a malloc-owned copy so Rust can release it with njs_intl_free
    // without depending on the C++ allocator's ABI.
    std::size_t length = result.size();
    char* output = static_cast<char*>(std::malloc(length + 1));
    if (output == nullptr) {
        if (out_len != nullptr) {
            *out_len = 0;
        }
        return nullptr;
    }
    if (length != 0) {
        std::memcpy(output, result.data(), length);
    }
    output[length] = '\0';
    if (out_len != nullptr) {
        *out_len = length;
    }
    return output;
}

extern "C" void njs_intl_free(const char* pointer) {
    std::free(const_cast<char*>(pointer));
}
