#pragma once
#include "functions.hpp"

struct Atom {
    JSContext* ctx;
    JSAtom id;
    Atom(JSContext* c, const char* s) : ctx(c), id(JS_NewAtom(c, s)) {}
    Atom(JSContext* c, napi_value key) : ctx(c), id(JS_ValueToAtom(c, val(key))) {}
    Atom(JSContext* c, uint32_t i) : ctx(c), id(JS_NewAtomUInt32(c, i)) {}
    Atom(const Atom&) = delete;
    ~Atom() { JS_FreeAtom(ctx, id); }
    operator JSAtom() const { return id; }
};

API(napi_get_prototype)(napi_env e, napi_value obj, napi_value* out) {
    READY(obj && out);
    REQUIRE(JS_IsObject(val(obj)), napi_object_expected);
    return e->put(out, JS_GetPrototype(e->ctx, val(obj)));
}
static napi_status has(napi_env e, napi_value obj, const Atom& key, bool* out, bool own) {
    REQUIRE(key, napi_pending_exception);
    int ok = own ? JS_GetOwnProperty(e->ctx, nullptr, val(obj), key)
                 : JS_HasProperty(e->ctx, val(obj), key);
    REQUIRE(ok >= 0, napi_pending_exception);
    *out = ok != 0;
    return e->status();
}
static napi_status remove_key(napi_env e, napi_value obj, const Atom& key, bool* out) {
    REQUIRE(key, napi_pending_exception);
    int ok = JS_DeleteProperty(e->ctx, val(obj), key, 0);
    REQUIRE(ok >= 0, napi_pending_exception);
    if (out)
        *out = ok != 0;
    return e->status();
}
API(napi_has_own_property)(napi_env e, napi_value obj, napi_value key, bool* out) {
    READY(obj && key && out);
    REQUIRE(JS_IsString(val(key)) || JS_IsSymbol(val(key)), napi_name_expected);
    return has(e, obj, Atom(e->ctx, key), out, true);
}
API(napi_delete_property)(napi_env e, napi_value obj, napi_value key, bool* out) {
    READY(obj && key);
    return remove_key(e, obj, Atom(e->ctx, key), out);
}
API(napi_delete_element)(napi_env e, napi_value obj, uint32_t index, bool* out) {
    READY(obj);
    return remove_key(e, obj, Atom(e->ctx, index), out);
}

#define PROPERTY_API(suffix, type, valid)                                                          \
    API(napi_get_##suffix)(napi_env e, napi_value obj, type key, napi_value * out) {               \
        READY(obj && valid && out);                                                                \
        Atom atom(e->ctx, key);                                                                    \
        REQUIRE(atom, napi_pending_exception);                                                     \
        return e->put(out, JS_GetProperty(e->ctx, val(obj), atom));                                \
    }                                                                                              \
    API(napi_has_##suffix)(napi_env e, napi_value obj, type key, bool* out) {                      \
        READY(obj && valid && out);                                                                \
        return has(e, obj, Atom(e->ctx, key), out, false);                                         \
    }                                                                                              \
    API(napi_set_##suffix)(napi_env e, napi_value obj, type key, napi_value v) {                   \
        READY(obj && valid && v);                                                                  \
        Atom atom(e->ctx, key);                                                                    \
        REQUIRE(atom, napi_pending_exception);                                                     \
        REQUIRE(JS_SetProperty(e->ctx, val(obj), atom, JS_DupValue(e->ctx, val(v))) >= 0,          \
                napi_pending_exception);                                                           \
        return e->status();                                                                        \
    }
PROPERTY_API(property, napi_value, key)
PROPERTY_API(named_property, const char*, key)
PROPERTY_API(element, uint32_t, true)

static napi_status define(napi_env e, napi_value obj, const napi_property_descriptor& p) {
    auto c = e->ctx;
    REQUIRE(p.utf8name || (p.name && (JS_IsString(val(p.name)) || JS_IsSymbol(val(p.name)))),
            napi_name_expected);
    Atom key = p.utf8name ? Atom(c, p.utf8name) : Atom(c, p.name);
    REQUIRE(key, napi_pending_exception);
    int flags = JS_PROP_THROW;
    if (p.attributes & napi_configurable)
        flags |= JS_PROP_CONFIGURABLE;
    if (p.attributes & napi_enumerable)
        flags |= JS_PROP_ENUMERABLE;
    auto method = [&](napi_callback fn) {
        return fn ? function(e, p.utf8name, NAPI_AUTO_LENGTH, fn, p.data) : JS_UNDEFINED;
    };
    int ok;
    if (p.getter || p.setter) {
        auto get = method(p.getter);
        REQUIRE(!JS_IsException(get), napi_pending_exception);
        auto set = method(p.setter);
        if (JS_IsException(set)) {
            JS_FreeValue(c, get);
            return e->status(napi_pending_exception);
        }
        ok = JS_DefinePropertyGetSet(c, val(obj), key, get, set, flags);
    } else {
        if (p.attributes & napi_writable)
            flags |= JS_PROP_WRITABLE;
        auto v = p.method ? method(p.method) : JS_DupValue(c, val(p.value));
        REQUIRE(!JS_IsException(v), napi_pending_exception);
        ok = JS_DefinePropertyValue(c, val(obj), key, v, flags);
    }
    REQUIRE(ok >= 0, napi_pending_exception);
    return e->status();
}
API(napi_define_properties)(napi_env e, napi_value obj, size_t count,
                            const napi_property_descriptor* props) {
    READY(obj && (!count || props));
    REQUIRE(JS_IsObject(val(obj)), napi_object_expected);
    for (size_t i = 0; i < count; i++) {
        auto status = define(e, obj, props[i]);
        if (status != napi_ok)
            return status;
    }
    return e->status();
}
API(napi_define_class)(napi_env e, const char* name, size_t length, napi_callback cb, void* data,
                       size_t count, const napi_property_descriptor* props, napi_value* out) {
    READY(name && cb && out && (!count || props));
    napi_value proto;
    auto status = napi_create_function(e, name, length, cb, data, out);
    if (status != napi_ok)
        return status;
    status = napi_get_named_property(e, *out, "prototype", &proto);
    if (status != napi_ok)
        return status;
    for (size_t i = 0; i < count; i++) {
        status = define(e, (props[i].attributes & napi_static) ? *out : proto, props[i]);
        if (status != napi_ok)
            return status;
    }
    return e->status();
}
