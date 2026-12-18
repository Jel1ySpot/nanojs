#pragma once
#include "env.hpp"
#include <charconv>

API(napi_create_symbol)(napi_env e, napi_value name, napi_value* out) {
    READY(out);
    REQUIRE(!name || JS_IsString(val(name)), napi_string_expected);
    return e->put(out, e->helper("symbol", {val(name)}));
}
API(node_api_symbol_for)(napi_env e, const char* name, size_t len, napi_value* out) {
    READY(out);
    napi_value key;
    auto status = napi_create_string_utf8(e, name, len, &key);
    if (status != napi_ok)
        return status;
    return e->put(out, e->helper("symbolFor", {val(key)}));
}
#define STRING_API(kind, type)                                                                     \
    API(node_api_create_property_key_##kind)(napi_env e, const type* s, size_t n,                  \
                                             napi_value* out) {                                    \
        return napi_create_string_##kind(e, s, n, out);                                            \
    }
STRING_API(utf8, char)
STRING_API(utf16, char16_t)
STRING_API(latin1, char)
#define COPIED_STRING(kind, type)                                                                  \
    API(node_api_create_external_string_##kind)(napi_env e, type * s, size_t n, napi_finalize cb,  \
                                                void* hint, napi_value* out, bool* copied) {       \
        auto status = napi_create_string_##kind(e, s, n, out);                                     \
        if (status != napi_ok)                                                                     \
            return status;                                                                         \
        if (copied)                                                                                \
            *copied = true;                                                                        \
        if (cb)                                                                                    \
            cb(e, s, hint);                                                                        \
        return e->status();                                                                        \
    }
COPIED_STRING(utf16, char16_t)
COPIED_STRING(latin1, char)
API(napi_create_date)(napi_env e, double ms, napi_value* out) {
    READY(out);
    return e->put(out, JS_NewDate(e->ctx, ms));
}
API(napi_is_date)(napi_env e, napi_value v, bool* out) {
    CHECK(v && out);
    *out = JS_IsDate(val(v));
    return e->status();
}
API(napi_get_date_value)(napi_env e, napi_value v, double* out) {
    READY(v && out);
    REQUIRE(JS_IsDate(val(v)), napi_date_expected);
    Local ms(e->ctx, e->helper("dateValue", {val(v)}));
    REQUIRE(!JS_IsException(ms) && !JS_ToFloat64(e->ctx, out, ms), napi_pending_exception);
    return e->status();
}
API(napi_create_promise)(napi_env e, napi_deferred* deferred, napi_value* out) {
    READY(out && deferred);
    auto d = new napi_deferred__;
    auto status = e->put(out, JS_NewPromiseCapability(e->ctx, d->funcs));
    if (status != napi_ok) {
        delete d;
        return status;
    }
    e->promises.insert(d);
    *deferred = d;
    return e->status();
}
static napi_status settle(napi_env e, napi_deferred d, napi_value v, bool reject) {
    READY(v && d);
    CHECK(e->promises.erase(d));
    Local result(e->ctx, JS_Call(e->ctx, d->funcs[reject], JS_UNDEFINED, 1, &v->value));
    for (auto fn : d->funcs)
        JS_FreeValue(e->ctx, fn);
    delete d;
    REQUIRE(!JS_IsException(result), napi_pending_exception);
    return e->status();
}
API(napi_reject_deferred)(napi_env e, napi_deferred d, napi_value v) {
    return settle(e, d, v, true);
}
API(napi_resolve_deferred)(napi_env e, napi_deferred d, napi_value v) {
    return settle(e, d, v, false);
}
API(napi_is_promise)(napi_env e, napi_value v, bool* out) {
    CHECK(v && out);
    *out = JS_IsPromise(val(v));
    return e->status();
}
API(napi_get_all_property_names)(napi_env e, napi_value obj, napi_key_collection_mode mode,
                                 napi_key_filter filter, napi_key_conversion conv,
                                 napi_value* out) {
    READY(obj && out);
    REQUIRE(JS_IsObject(val(obj)), napi_object_expected);
    return e->put(out, e->helper("keys", {val(obj), JS_NewInt32(e->ctx, mode),
                                          JS_NewInt32(e->ctx, filter), JS_NewInt32(e->ctx, conv)}));
}
API(napi_get_property_names)(napi_env e, napi_value obj, napi_value* out) {
    return napi_get_all_property_names(e, obj, napi_key_include_prototypes,
                                       napi_key_filter(napi_key_enumerable | napi_key_skip_symbols),
                                       napi_key_numbers_to_strings, out);
}
API(node_api_set_prototype)(napi_env e, napi_value obj, napi_value proto) {
    READY(obj && proto);
    REQUIRE(JS_IsObject(val(obj)), napi_object_expected);
    REQUIRE(JS_SetPrototype(e->ctx, val(obj), val(proto)) >= 0, napi_pending_exception);
    return e->status();
}
API(node_api_create_object_with_properties)(napi_env e, napi_value proto, const napi_value* names,
                                            const napi_value* values, size_t n, napi_value* out) {
    READY(out && (!n || (names && values)));
    auto c = e->ctx;
    auto status = e->put(out, proto ? JS_NewObjectProto(c, val(proto)) : JS_NewObject(c));
    if (status != napi_ok)
        return status;
    for (size_t i = 0; i < n; i++) {
        CHECK(names[i] && values[i]);
        Atom key(c, names[i]);
        REQUIRE(key && JS_DefinePropertyValue(c, val(*out), key, JS_DupValue(c, val(values[i])),
                                              JS_PROP_C_W_E) >= 0,
                napi_pending_exception);
    }
    return e->status();
}
static napi_status integrity(napi_env e, napi_value obj, const char* key) {
    READY(obj);
    REQUIRE(JS_IsObject(val(obj)), napi_object_expected);
    Local result(e->ctx, e->helper(key, {val(obj)}));
    REQUIRE(!JS_IsException(result), napi_pending_exception);
    return e->status();
}
API(napi_object_seal)(napi_env e, napi_value obj) { return integrity(e, obj, "seal"); }
API(napi_object_freeze)(napi_env e, napi_value obj) { return integrity(e, obj, "freeze"); }
API(napi_create_bigint_int64)(napi_env e, int64_t v, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewBigInt64(e->ctx, v));
}
API(napi_create_bigint_uint64)(napi_env e, uint64_t v, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewBigUint64(e->ctx, v));
}
API(napi_get_value_bigint_int64)(napi_env e, napi_value v, int64_t* out, bool* lossless) {
    CHECK(v && out && lossless);
    REQUIRE(JS_IsBigInt(val(v)), napi_bigint_expected);
    REQUIRE(!JS_ToBigInt64(e->ctx, out, val(v)), napi_pending_exception);
    Local back(e->ctx, JS_NewBigInt64(e->ctx, *out));
    *lossless = JS_IsStrictEqual(e->ctx, val(v), back);
    return e->status();
}
API(napi_get_value_bigint_uint64)(napi_env e, napi_value v, uint64_t* out, bool* lossless) {
    CHECK(v && out && lossless);
    REQUIRE(JS_IsBigInt(val(v)), napi_bigint_expected);
    REQUIRE(!JS_ToBigUint64(e->ctx, out, val(v)), napi_pending_exception);
    Local back(e->ctx, JS_NewBigUint64(e->ctx, *out));
    *lossless = JS_IsStrictEqual(e->ctx, val(v), back);
    return e->status();
}
API(napi_create_bigint_words)(napi_env e, int sign, size_t n, const uint64_t* words,
                              napi_value* out) {
    READY(out && n <= INT32_MAX && (!n || words));
    if (n > INT32_MAX / 64) {
        JS_ThrowRangeError(e->ctx, "Maximum BigInt size exceeded");
        return e->status(napi_pending_exception);
    }
    if (!n)
        return napi_create_bigint_uint64(e, 0, out);
    std::string hex = "0x";
    hex.reserve(2 + 16 * n);
    for (size_t i = n; i; i--)
        for (int shift = 60; shift >= 0; shift -= 4)
            hex += "0123456789abcdef"[(words[i - 1] >> shift) & 15];
    Local s(e->ctx, JS_NewStringLen(e->ctx, hex.data(), hex.size()));
    REQUIRE(!JS_IsException(s), napi_pending_exception);
    auto result = e->helper("bigint", {s});
    if (!sign || JS_IsException(result))
        return e->put(out, result);
    Local magnitude(e->ctx, result);
    return e->put(out, e->helper("negate", {magnitude}));
}
API(napi_get_value_bigint_words)(napi_env e, napi_value v, int* sign, size_t* count,
                                 uint64_t* words) {
    READY(v && count && bool(words) == bool(sign));
    REQUIRE(JS_IsBigInt(val(v)), napi_bigint_expected);
    Local s(e->ctx, e->helper("hex", {val(v)}));
    REQUIRE(!JS_IsException(s), napi_pending_exception);
    size_t n;
    auto hex = JS_ToCStringLen(e->ctx, &n, s);
    REQUIRE(hex, napi_pending_exception);
    auto size = n == 1 && *hex == '0' ? 0 : (n + 15) / 16;
    if (words) {
        Local neg(e->ctx, e->helper("negative", {val(v)}));
        *sign = JS_ToBool(e->ctx, neg);
        for (size_t i = 0; i < std::min(*count, size); i++) {
            auto start = n < 16 ? 0 : n - 16;
            std::from_chars(hex + start, hex + n, words[i], 16);
            n = start;
        }
    }
    JS_FreeCString(e->ctx, hex);
    *count = size;
    return e->status();
}
