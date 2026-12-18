#pragma once
#include "env.hpp"

API(napi_get_undefined)(napi_env e, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_UNDEFINED);
}
API(napi_get_null)(napi_env e, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NULL);
}
API(napi_get_global)(napi_env e, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_GetGlobalObject(e->ctx));
}
API(napi_get_boolean)(napi_env e, bool b, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewBool(e->ctx, b));
}
API(napi_create_object)(napi_env e, napi_value* out) {
    READY(out);
    return e->put(out, JS_NewObject(e->ctx));
}
API(napi_create_array)(napi_env e, napi_value* out) {
    READY(out);
    return e->put(out, JS_NewArray(e->ctx));
}
API(napi_create_array_with_length)(napi_env e, size_t n, napi_value* out) {
    READY(out);
    auto a = JS_NewArray(e->ctx);
    if (!JS_IsException(a) &&
        JS_SetPropertyStr(e->ctx, a, "length", JS_NewUint32(e->ctx, uint32_t(n))) < 0) {
        JS_FreeValue(e->ctx, a);
        return e->status(napi_pending_exception);
    }
    return e->put(out, a);
}
API(napi_is_array)(napi_env e, napi_value a, bool* out) {
    CHECK(a && out);
    *out = JS_IsArray(val(a));
    return e->status();
}
API(napi_get_array_length)(napi_env e, napi_value a, uint32_t* out) {
    READY(a && out);
    REQUIRE(JS_IsArray(val(a)), napi_array_expected);
    int64_t n;
    REQUIRE(!JS_GetLength(e->ctx, val(a), &n), napi_pending_exception);
    *out = uint32_t(n);
    return e->status();
}
API(napi_typeof)(napi_env e, napi_value v, napi_valuetype* out) {
    CHECK(v && out);
    auto x = val(v);
    *out = JS_IsUndefined(x)          ? napi_undefined
           : JS_IsNull(x)             ? napi_null
           : JS_IsBool(x)             ? napi_boolean
           : JS_IsNumber(x)           ? napi_number
           : JS_IsString(x)           ? napi_string
           : JS_IsSymbol(x)           ? napi_symbol
           : JS_IsBigInt(x)           ? napi_bigint
           : JS_IsFunction(e->ctx, x) ? napi_function
           : is_external(e, x)        ? napi_external
                                      : napi_object;
    return e->status();
}
API(napi_strict_equals)(napi_env e, napi_value a, napi_value b, bool* out) {
    CHECK(a && b && out);
    *out = JS_IsStrictEqual(e->ctx, val(a), val(b));
    return e->status();
}
API(napi_create_double)(napi_env e, double v, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewFloat64(e->ctx, v));
}
API(napi_create_int32)(napi_env e, int32_t v, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewInt32(e->ctx, v));
}
API(napi_create_uint32)(napi_env e, uint32_t v, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewUint32(e->ctx, v));
}
API(napi_create_int64)(napi_env e, int64_t v, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_NewInt64(e->ctx, v));
}
API(napi_get_value_double)(napi_env e, napi_value v, double* out) {
    CHECK(v && out);
    REQUIRE(JS_IsNumber(val(v)), napi_number_expected);
    JS_ToFloat64(e->ctx, out, val(v));
    return e->status();
}
API(napi_get_value_int32)(napi_env e, napi_value v, int32_t* out) {
    CHECK(v && out);
    REQUIRE(JS_IsNumber(val(v)), napi_number_expected);
    JS_ToInt32(e->ctx, out, val(v));
    return e->status();
}
API(napi_get_value_uint32)(napi_env e, napi_value v, uint32_t* out) {
    CHECK(v && out);
    REQUIRE(JS_IsNumber(val(v)), napi_number_expected);
    JS_ToUint32(e->ctx, out, val(v));
    return e->status();
}
API(napi_get_value_int64)(napi_env e, napi_value v, int64_t* out) {
    CHECK(v && out);
    double d;
    auto status = napi_get_value_double(e, v, &d);
    if (status != napi_ok)
        return status;
    *out = !std::isfinite(d)        ? 0
           : d >= double(INT64_MAX) ? INT64_MAX
           : d <= double(INT64_MIN) ? INT64_MIN
                                    : int64_t(d);
    return e->status();
}
API(napi_get_value_bool)(napi_env e, napi_value v, bool* out) {
    CHECK(v && out);
    REQUIRE(JS_IsBool(val(v)), napi_boolean_expected);
    *out = JS_ToBool(e->ctx, val(v)) != 0;
    return e->status();
}
API(napi_coerce_to_bool)(napi_env e, napi_value v, napi_value* out) {
    CHECK(v && out);
    return napi_get_boolean(e, JS_ToBool(e->ctx, val(v)) != 0, out);
}
API(napi_coerce_to_number)(napi_env e, napi_value v, napi_value* out) {
    READY(v && out);
    double d;
    REQUIRE(!JS_ToFloat64(e->ctx, &d, val(v)), napi_pending_exception);
    return napi_create_double(e, d, out);
}
API(napi_coerce_to_string)(napi_env e, napi_value v, napi_value* out) {
    READY(v && out);
    return e->put(out, JS_ToString(e->ctx, val(v)));
}
API(napi_coerce_to_object)(napi_env e, napi_value v, napi_value* out) {
    READY(v && out);
    return e->put(out, JS_ToObject(e->ctx, val(v)));
}
API(napi_create_string_utf8)(napi_env e, const char* s, size_t n, napi_value* out) {
    CHECK(out && (s || !n) && (n == NAPI_AUTO_LENGTH || n <= INT32_MAX));
    return e->put(out, JS_NewStringLen(e->ctx, s ? s : "", n == NAPI_AUTO_LENGTH ? strlen(s) : n));
}
API(napi_create_string_utf16)(napi_env e, const char16_t* s, size_t n, napi_value* out) {
    CHECK(out && (s || !n) && (n == NAPI_AUTO_LENGTH || n <= INT32_MAX));
    if (n == NAPI_AUTO_LENGTH)
        n = std::char_traits<char16_t>::length(s);
    return e->put(out,
                  JS_NewStringUTF16(e->ctx, reinterpret_cast<const uint16_t*>(s ? s : u""), n));
}
API(napi_create_string_latin1)(napi_env e, const char* s, size_t n, napi_value* out) {
    CHECK(out && (s || !n) && (n == NAPI_AUTO_LENGTH || n <= INT32_MAX));
    if (n == NAPI_AUTO_LENGTH)
        n = strlen(s);
    std::u16string wide;
    for (size_t i = 0; i < n; i++)
        wide.push_back(static_cast<unsigned char>(s[i]));
    return napi_create_string_utf16(e, wide.data(), wide.size(), out);
}
template <class T>
static napi_status copy_units(napi_env e, napi_value v, T* buf, size_t cap, size_t* out) {
    CHECK(v);
    REQUIRE(JS_IsString(val(v)), napi_string_expected);
    CHECK(buf || out);
    size_t n;
    auto p = JS_ToCStringLenUTF16(e->ctx, &n, val(v));
    REQUIRE(p, napi_pending_exception);
    if (buf) {
        n = cap ? std::min(n, cap - 1) : 0;
        for (size_t i = 0; i < n; i++)
            buf[i] = static_cast<T>(p[i]);
        if (cap)
            buf[n] = 0;
    }
    if (out)
        *out = n;
    JS_FreeCStringUTF16(e->ctx, p);
    return e->status();
}
API(napi_get_value_string_utf16)(napi_env e, napi_value v, char16_t* buf, size_t cap, size_t* out) {
    return copy_units(e, v, buf, cap, out);
}
API(napi_get_value_string_latin1)(napi_env e, napi_value v, char* buf, size_t cap, size_t* out) {
    return copy_units(e, v, buf, cap, out);
}
API(napi_get_value_string_utf8)(napi_env e, napi_value v, char* buf, size_t cap, size_t* out) {
    CHECK(v);
    REQUIRE(JS_IsString(val(v)), napi_string_expected);
    CHECK(buf || out);
    size_t n;
    auto p = JS_ToCStringLen(e->ctx, &n, val(v));
    REQUIRE(p, napi_pending_exception);
    if (buf) {
        if (n >= cap) {
            n = cap ? cap - 1 : 0;
            while (n && (p[n] & 0xc0) == 0x80)
                --n;
        }
        if (cap) {
            memcpy(buf, p, n);
            buf[n] = 0;
        }
    }
    if (out)
        *out = n;
    JS_FreeCString(e->ctx, p);
    return e->status();
}

API(napi_is_exception_pending)(napi_env e, bool* out) {
    CHECK(out);
    *out = JS_HasException(e->ctx);
    return e->status();
}
API(napi_get_and_clear_last_exception)(napi_env e, napi_value* out) {
    CHECK(out);
    return e->put(out, JS_HasException(e->ctx) ? JS_GetException(e->ctx) : JS_UNDEFINED);
}
API(napi_throw)(napi_env e, napi_value v) {
    READY(v);
    JS_Throw(e->ctx, JS_DupValue(e->ctx, val(v)));
    return e->status();
}
API(napi_is_error)(napi_env e, napi_value v, bool* out) {
    CHECK(v && out);
    *out = JS_IsError(val(v));
    return e->status();
}
static napi_status make_error(napi_env e, const char* kind, napi_value code, napi_value msg,
                              napi_value* out) {
    READY(msg && out);
    REQUIRE(JS_IsString(val(msg)) && (!code || JS_IsString(val(code))), napi_string_expected);
    auto c = e->ctx;
    Local global(c, JS_GetGlobalObject(c));
    Local ctor(c, JS_GetPropertyStr(c, global, kind));
    REQUIRE(!JS_IsException(ctor), napi_pending_exception);
    auto status = e->put(out, JS_CallConstructor(c, ctor, 1, &msg->value));
    if (status == napi_ok && code)
        REQUIRE(JS_SetPropertyStr(c, val(*out), "code", JS_DupValue(c, val(code))) >= 0,
                napi_pending_exception);
    return status;
}
static napi_status throw_error(napi_env e, const char* kind, const char* code, const char* msg) {
    READY(msg);
    napi_value key = nullptr, text, error;
    if (code && napi_create_string_utf8(e, code, NAPI_AUTO_LENGTH, &key) != napi_ok)
        return e->last.error_code;
    if (napi_create_string_utf8(e, msg, NAPI_AUTO_LENGTH, &text) != napi_ok)
        return e->last.error_code;
    auto status = make_error(e, kind, key, text, &error);
    return status == napi_ok ? napi_throw(e, error) : status;
}
#define ERROR_API(prefix, suffix, kind)                                                            \
    API(prefix##_create_##suffix)(napi_env e, napi_value code, napi_value msg, napi_value * out) { \
        return make_error(e, kind, code, msg, out);                                                \
    }                                                                                              \
    API(prefix##_throw_##suffix)(napi_env e, const char* code, const char* msg) {                  \
        return throw_error(e, kind, code, msg);                                                    \
    }
ERROR_API(napi, error, "Error")
ERROR_API(napi, type_error, "TypeError")
ERROR_API(napi, range_error, "RangeError")
ERROR_API(node_api, syntax_error, "SyntaxError")
