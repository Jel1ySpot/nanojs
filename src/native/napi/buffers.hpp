#pragma once
#include "env.hpp"

static bool predicate(napi_env e, const char* key, JSValue obj) {
    Local result(e->ctx, e->helper(key, {obj}));
    return !JS_IsException(result) && JS_ToBool(e->ctx, result) > 0;
}
API(node_api_is_sharedarraybuffer)(napi_env e, napi_value v, bool* out) {
    READY(v && out);
    *out = predicate(e, "isShared", val(v));
    return e->status();
}
API(napi_is_arraybuffer)(napi_env e, napi_value v, bool* out) {
    CHECK(v && out);
    *out = JS_IsArrayBuffer(val(v));
    return e->status();
}
API(napi_is_detached_arraybuffer)(napi_env e, napi_value v, bool* out) {
    READY(v && out);
    *out = JS_IsArrayBuffer(val(v)) && predicate(e, "detached", val(v));
    return e->status();
}
API(napi_detach_arraybuffer)(napi_env e, napi_value v) {
    READY(v);
    REQUIRE(JS_IsArrayBuffer(val(v)), napi_detachable_arraybuffer_expected);
    JS_DetachArrayBuffer(e->ctx, val(v));
    return e->status();
}
API(napi_get_arraybuffer_info)(napi_env e, napi_value obj, void** data, size_t* size) {
    READY(obj);
    CHECK(JS_IsArrayBuffer(val(obj)) || predicate(e, "isShared", val(obj)));
    size_t n = 0;
    uint8_t* ptr = nullptr;
    if (!JS_IsArrayBuffer(val(obj)) || !predicate(e, "detached", val(obj)))
        ptr = JS_GetArrayBuffer(e->ctx, &n, val(obj));
    REQUIRE(!JS_HasException(e->ctx), napi_pending_exception);
    if (data)
        *data = ptr;
    if (size)
        *size = n;
    return e->status();
}
static napi_status allocate_buffer(napi_env e, const char* key, size_t n, void** data,
                                   napi_value* out) {
    READY(out);
    auto status = e->put(out, e->helper(key, {JS_NewFloat64(e->ctx, double(n))}));
    if (status != napi_ok || !data)
        return status;
    return napi_get_arraybuffer_info(e, *out, data, nullptr);
}
API(napi_create_arraybuffer)(napi_env e, size_t n, void** data, napi_value* out) {
    return allocate_buffer(e, "arrayBuffer", n, data, out);
}
API(node_api_create_sharedarraybuffer)(napi_env e, size_t n, void** data, napi_value* out) {
    return allocate_buffer(e, "shared", n, data, out);
}
#ifdef NJS_ASYNC_IO
extern "C" bool njs_external_sab(JSContext*, void*, size_t, node_api_noenv_finalize, void*,
                                 JSValue*);
API(node_api_create_external_sharedarraybuffer)(napi_env e, void* data, size_t n,
                                                node_api_noenv_finalize cb, void* hint,
                                                napi_value* out) {
    READY(out && data);
    JSValue result;
    CHECK(njs_external_sab(e->ctx, data, n, cb, hint, &result));
    return e->put(out, result);
}
#endif
static void* free_buffer(JSRuntime*, void* opaque, void*, size_t) {
    std::unique_ptr<napi_env> token(static_cast<napi_env*>(opaque));
    auto e = *token;
    if (e) {
        auto it = e->buffers.find(opaque);
        if (it != e->buffers.end()) {
            e->pending.push_back(it->second);
            e->buffers.erase(it);
        }
    }
    return nullptr;
}
API(napi_create_external_arraybuffer)(napi_env e, void* data, size_t n, napi_finalize cb,
                                      void* hint, napi_value* out) {
    READY(out && (data || !n));
    auto token = cb ? new napi_env(e) : nullptr;
    auto value = JS_NewArrayBuffer(e->ctx, static_cast<uint8_t*>(data), n, 0,
                                   cb ? free_buffer : nullptr, token, false);
    if (JS_IsException(value)) {
        delete token;
        return e->status(napi_pending_exception);
    }
    if (token)
        e->buffers.emplace(token, Finalizer{cb, data, hint});
    if (!data)
        JS_DetachArrayBuffer(e->ctx, value);
    Local marked(e->ctx, e->helper("protect", {value}));
    if (JS_IsException(marked)) {
        JS_FreeValue(e->ctx, value);
        return e->status(napi_pending_exception);
    }
    return e->put(out, value);
}
static constexpr JSTypedArrayEnum typed_types[] = {
    JS_TYPED_ARRAY_INT8,      JS_TYPED_ARRAY_UINT8,      JS_TYPED_ARRAY_UINT8C,
    JS_TYPED_ARRAY_INT16,     JS_TYPED_ARRAY_UINT16,     JS_TYPED_ARRAY_INT32,
    JS_TYPED_ARRAY_UINT32,    JS_TYPED_ARRAY_FLOAT32,    JS_TYPED_ARRAY_FLOAT64,
    JS_TYPED_ARRAY_BIG_INT64, JS_TYPED_ARRAY_BIG_UINT64, JS_TYPED_ARRAY_FLOAT16};
API(napi_is_typedarray)(napi_env e, napi_value v, bool* out) {
    CHECK(v && out);
    *out = JS_GetTypedArrayType(val(v)) >= 0;
    return e->status();
}
API(napi_create_typedarray)(napi_env e, napi_typedarray_type type, size_t n, napi_value buffer,
                            size_t offset, napi_value* out) {
    READY(buffer && out && unsigned(type) < std::size(typed_types));
    CHECK(JS_IsArrayBuffer(val(buffer)) || predicate(e, "isShared", val(buffer)));
    auto c = e->ctx;
    JSValue args[] = {val(buffer), JS_NewFloat64(c, double(offset)), JS_NewFloat64(c, double(n))};
    return e->put(out, JS_NewTypedArray(c, 3, args, typed_types[type]));
}
static napi_status view_info(napi_env e, JSValue buffer, size_t start, size_t bytes, void** data,
                             napi_value* out, size_t* offset) {
    if (data) {
        size_t size;
        auto p = JS_GetArrayBuffer(e->ctx, &size, buffer);
        REQUIRE(!JS_HasException(e->ctx), napi_pending_exception);
        CHECK(start <= size && bytes <= size - start);
        *data = p ? p + start : nullptr;
    }
    if (out)
        *out = e->dup(buffer);
    if (offset)
        *offset = start;
    return e->status();
}
API(napi_get_typedarray_info)(napi_env e, napi_value obj, napi_typedarray_type* type, size_t* n,
                              void** data, napi_value* out, size_t* offset) {
    READY(obj);
    int id = JS_GetTypedArrayType(val(obj));
    auto kind = std::find(std::begin(typed_types), std::end(typed_types), id);
    CHECK(kind != std::end(typed_types));
    if (type)
        *type = static_cast<napi_typedarray_type>(kind - typed_types);
    size_t start, bytes, width;
    Local backing(e->ctx, JS_GetTypedArrayBuffer(e->ctx, val(obj), &start, &bytes, &width));
    REQUIRE(!JS_IsException(backing), napi_pending_exception);
    if (n)
        *n = bytes / width;
    return view_info(e, backing, start, bytes, data, out, offset);
}
API(napi_is_dataview)(napi_env e, napi_value obj, bool* out) {
    READY(obj && out);
    *out = predicate(e, "isView", val(obj));
    return e->status();
}
static napi_status new_view(napi_env e, const char* kind, napi_value buffer, size_t offset,
                            size_t n, napi_value* out) {
    READY(buffer && out);
    auto c = e->ctx;
    return e->put(out, e->helper(kind, {val(buffer), JS_NewFloat64(c, double(offset)),
                                        JS_NewFloat64(c, double(n))}));
}
API(napi_create_dataview)(napi_env e, size_t n, napi_value buffer, size_t offset, napi_value* out) {
    return new_view(e, "dataView", buffer, offset, n, out);
}
API(napi_get_dataview_info)(napi_env e, napi_value obj, size_t* size, void** data, napi_value* out,
                            size_t* offset) {
    READY(obj);
    CHECK(predicate(e, "isView", val(obj)));
    auto c = e->ctx;
    Local info(c, e->helper("viewInfo", {val(obj)}));
    REQUIRE(!JS_IsException(info), napi_pending_exception);
    Local backing(c, JS_GetPropertyUint32(c, info, 0)), start(c, JS_GetPropertyUint32(c, info, 1)),
        length(c, JS_GetPropertyUint32(c, info, 2));
    uint32_t a, b;
    REQUIRE(!JS_ToUint32(c, &a, start) && !JS_ToUint32(c, &b, length), napi_pending_exception);
    if (size)
        *size = b;
    return view_info(e, backing, a, b, data, out, offset);
}
API(node_api_create_buffer_from_arraybuffer)(napi_env e, napi_value buffer, size_t start, size_t n,
                                             napi_value* out) {
    return new_view(e, "buffer", buffer, start, n, out);
}
API(napi_create_buffer)(napi_env e, size_t n, void** data, napi_value* out) {
    READY(out);
    napi_value buffer;
    auto status = napi_create_arraybuffer(e, n, data, &buffer);
    return status == napi_ok ? new_view(e, "buffer", buffer, 0, n, out) : status;
}
API(napi_create_buffer_copy)(napi_env e, size_t n, const void* src, void** data, napi_value* out) {
    CHECK(src || !n);
    void* dest;
    auto status = napi_create_buffer(e, n, &dest, out);
    if (status != napi_ok)
        return status;
    if (n)
        memcpy(dest, src, n);
    if (data)
        *data = dest;
    return e->status();
}
API(napi_create_external_buffer)(napi_env e, size_t n, void* ptr, napi_finalize cb, void* hint,
                                 napi_value* out) {
    READY(out);
    napi_value buffer;
    auto status = napi_create_external_arraybuffer(e, ptr, n, cb, hint, &buffer);
    return status == napi_ok ? new_view(e, "buffer", buffer, 0, n, out) : status;
}
API(napi_is_buffer)(napi_env e, napi_value obj, bool* out) {
    READY(obj && out);
    *out = JS_GetTypedArrayType(val(obj)) >= 0 || predicate(e, "isView", val(obj));
    return e->status();
}
API(napi_get_buffer_info)(napi_env e, napi_value obj, void** data, size_t* size) {
    READY(obj);
    if (JS_GetTypedArrayType(val(obj)) < 0)
        return napi_get_dataview_info(e, obj, size, data, nullptr, nullptr);
    size_t start, bytes, width;
    Local backing(e->ctx, JS_GetTypedArrayBuffer(e->ctx, val(obj), &start, &bytes, &width));
    REQUIRE(!JS_IsException(backing), napi_pending_exception);
    if (size)
        *size = bytes;
    return view_info(e, backing, start, bytes, data, nullptr, nullptr);
}
