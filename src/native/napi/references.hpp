#pragma once
#include "env.hpp"

// A weak reference owns a JS WeakRef (or a registered symbol). A strong
// reference owns its target. No raw JS pointer is ever promoted after GC.
struct napi_ref__ {
    JSValue value;
    uint32_t count;
    bool empty;
    std::shared_ptr<bool> cancelled = std::make_shared<bool>(false);
};
static napi_status weaken(napi_env e, napi_ref ref) {
    auto old = ref->value;
    bool empty = !JS_IsObject(old) && !JS_IsSymbol(old);
    auto weak = empty ? JS_UNDEFINED : e->helper("weak", {old});
    REQUIRE(!JS_IsException(weak), napi_pending_exception);
    ref->value = weak;
    ref->empty = empty;
    ref->count = 0;
    JS_FreeValue(e->ctx, old);
    return e->status();
}
API(napi_create_reference)(napi_env e, napi_value v, uint32_t count, napi_ref* out) {
    READY(v && out);
    CHECK(e->version >= 10 || JS_IsObject(val(v)) || JS_IsSymbol(val(v)));
    auto ref = new napi_ref__{JS_DupValue(e->ctx, val(v)), count, false};
    if (!count && weaken(e, ref) != napi_ok) {
        JS_FreeValue(e->ctx, ref->value);
        delete ref;
        return e->last.error_code;
    }
    e->refs.insert(ref);
    *out = ref;
    return e->status();
}
API(napi_get_reference_value)(napi_env e, napi_ref ref, napi_value* out) {
    CHECK(ref && out && e->refs.count(ref));
    *out = nullptr;
    if (ref->empty)
        return e->status();
    if (ref->count) {
        *out = e->dup(ref->value);
        return e->status();
    }
    auto value = e->helper("deref", {ref->value});
    if (JS_IsUndefined(value))
        return e->status();
    return e->put(out, value);
}
API(napi_delete_reference)(napi_env e, napi_ref ref) {
    CHECK(ref && e->refs.erase(ref));
    *ref->cancelled = true;
    JS_FreeValue(e->ctx, ref->value);
    delete ref;
    return e->status();
}
API(napi_reference_ref)(napi_env e, napi_ref ref, uint32_t* out) {
    CHECK(ref && e->refs.count(ref) && ref->count != UINT32_MAX);
    if (!ref->count && !ref->empty) {
        auto value = e->helper("deref", {ref->value});
        REQUIRE(!JS_IsException(value), napi_pending_exception);
        JS_FreeValue(e->ctx, ref->value);
        ref->value = value;
        ref->empty = JS_IsUndefined(value);
    }
    if (!ref->empty)
        ++ref->count;
    if (out)
        *out = ref->count;
    return e->status();
}
API(napi_reference_unref)(napi_env e, napi_ref ref, uint32_t* out) {
    CHECK(ref && e->refs.count(ref));
    REQUIRE(ref->count, napi_generic_failure);
    if (ref->count == 1) {
        auto status = weaken(e, ref);
        if (status != napi_ok)
            return status;
    } else
        --ref->count;
    if (out)
        *out = ref->count;
    return e->status();
}

// The token lives in a private WeakMap. Its destructor only queues native
// callbacks. Teardown severs the environment link before destroying QuickJS.
struct Attachment {
    napi_env env;
    void* id;
    bool external = false, wrapped = false, tagged = false;
    napi_type_tag tag{};
    Finalizer wrap{};
    std::vector<Finalizer> extra;
};
static void release_attachment(const std::shared_ptr<Attachment>& a) {
    napi_env e = a->env;
    if (!e)
        return;
    a->env = nullptr;
    e->attached.erase(a->id);
    auto& queue = e->version == NAPI_VERSION_EXPERIMENTAL ? e->immediate : e->pending;
    for (auto f : a->extra)
        queue.push_back(f);
    if (a->wrap.cb)
        queue.push_back(a->wrap);
}
static bool drain_finalizers(napi_env e, bool basic_only = false) {
    while (!e->immediate.empty() || (!basic_only && !e->pending.empty())) {
        bool basic = !e->immediate.empty();
        auto& queue = basic ? e->immediate : e->pending;
        auto f = queue.front();
        queue.pop_front();
        if (f.cancelled && *f.cancelled)
            continue;
        Frame frame(e);
        e->basic = basic;
        f.cb(e, f.data, f.hint);
        e->basic = false;
        if (JS_HasException(e->ctx))
            return false;
    }
    return true;
}
static Attachment* attachment(napi_env e, JSValue obj, bool create = false) {
    if (!JS_IsObject(obj))
        return nullptr;
    void* key = JS_VALUE_GET_PTR(obj);
    auto it = e->attached.find(key);
    if (it != e->attached.end())
        return it->second.get();
    if (!create)
        return nullptr;
    auto record = std::make_shared<Attachment>();
    record->env = e;
    record->id = key;
    using Token = std::shared_ptr<Attachment>;
    auto owner = new Token(record);
    Local token(e->ctx,
                JS_NewCClosure(
                    e->ctx,
                    [](JSContext*, JSValue, int, JSValue*, int, void*) { return JS_UNDEFINED; }, "",
                    [](void* p) {
                        auto t = static_cast<Token*>(p);
                        release_attachment(*t);
                        delete t;
                    },
                    0, 0, owner));
    if (JS_IsException(token)) {
        delete owner;
        return nullptr;
    }
    Local result(e->ctx, e->helper("anchor", {obj, token}));
    if (JS_IsException(result))
        return nullptr;
    e->attached.emplace(key, record);
    return record.get();
}
static bool is_external(napi_env e, JSValue value) {
    auto a = attachment(e, value);
    return a && a->external;
}
API(napi_wrap)(napi_env e, napi_value obj, void* data, napi_finalize cb, void* hint,
               napi_ref* out) {
    READY(obj && (!out || cb));
    auto a = attachment(e, val(obj), true);
    CHECK(a && !a->wrapped);
    if (out) {
        auto status = napi_create_reference(e, obj, 0, out);
        if (status != napi_ok)
            return status;
    }
    a->wrapped = true;
    a->wrap = {cb, data, hint, out ? (*out)->cancelled : nullptr};
    return e->status();
}
API(napi_unwrap)(napi_env e, napi_value obj, void** out) {
    READY(obj && out);
    auto a = attachment(e, val(obj));
    CHECK(a && a->wrapped);
    *out = a->wrap.data;
    return e->status();
}
API(napi_remove_wrap)(napi_env e, napi_value obj, void** out) {
    READY(obj);
    auto a = attachment(e, val(obj));
    CHECK(a && a->wrapped);
    if (out)
        *out = a->wrap.data;
    a->wrap = {};
    a->wrapped = false;
    return e->status();
}
API(napi_add_finalizer)(napi_env e, napi_value obj, void* data, napi_finalize cb, void* hint,
                        napi_ref* out) {
    READY(obj && cb);
    auto a = attachment(e, val(obj), true);
    CHECK(a);
    if (out) {
        auto status = napi_create_reference(e, obj, 0, out);
        if (status != napi_ok)
            return status;
    }
    a->extra.push_back({cb, data, hint, out ? (*out)->cancelled : nullptr});
    return e->status();
}
API(node_api_post_finalizer)(napi_env e, napi_finalize cb, void* data, void* hint) {
    CHECK(cb);
    e->pending.push_back({cb, data, hint});
    return e->status();
}
API(napi_create_external)(napi_env e, void* data, napi_finalize cb, void* hint, napi_value* out) {
    READY(out);
    auto status = e->put(out, JS_NewObjectProto(e->ctx, JS_NULL));
    if (status != napi_ok)
        return status;
    auto a = attachment(e, val(*out), true);
    REQUIRE(a, napi_pending_exception);
    a->external = true;
    a->wrap = {cb, data, hint};
    return e->status();
}
API(napi_get_value_external)(napi_env e, napi_value v, void** out) {
    CHECK(v && out);
    auto a = attachment(e, val(v));
    CHECK(a && a->external);
    *out = a->wrap.data;
    return e->status();
}
API(napi_type_tag_object)(napi_env e, napi_value v, const napi_type_tag* tag) {
    READY(v && tag);
    auto a = attachment(e, val(v), true);
    CHECK(a && !a->tagged);
    a->tag = *tag;
    a->tagged = true;
    return e->status();
}
API(napi_check_object_type_tag)(napi_env e, napi_value v, const napi_type_tag* tag, bool* out) {
    READY(v && tag && out);
    auto a = attachment(e, val(v));
    *out = a && a->tagged && a->tag.lower == tag->lower && a->tag.upper == tag->upper;
    return e->status();
}
API(napi_adjust_external_memory)(napi_env e, int64_t change, int64_t* out) {
    CHECK(out);
    CHECK(change >= 0 ? e->external_memory <= INT64_MAX - change
                      : e->external_memory >= INT64_MIN - change);
    *out = e->external_memory += change;
    if (change > 0 && e->external_memory > int64_t(16 << 20))
        JS_RunGC(JS_GetRuntime(e->ctx));
    return e->status();
}
