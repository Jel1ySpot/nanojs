#pragma once
#define NAPI_VERSION 10
#define NAPI_EXTERN
#include "node_api.h"
#include "quickjs.h"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <deque>
#include <memory>
#include <string>
#include <vector>

#ifdef _WIN32
#ifdef _MSC_VER
#define EXPORT(name) __pragma(comment(linker, "/export:" #name)) extern "C"
#else
#define EXPORT(name) extern "C" __declspec(dllexport)
#endif
#else
#define EXPORT(name) extern "C" __attribute__((visibility("default")))
#endif
#define API(name) EXPORT(name) napi_status NAPI_CDECL name

struct napi_value__ {
    JSValue value;
};
struct napi_handle_scope__ {
    napi_handle_scope parent;
    std::deque<napi_value__> slots;
    bool escaped = false;
    virtual ~napi_handle_scope__() = default;
    explicit napi_handle_scope__(napi_handle_scope prev) : parent(prev) {}
    napi_value retain(JSValue v) {
        slots.push_back({v});
        return &slots.back();
    }
};
struct napi_escapable_handle_scope__ : napi_handle_scope__ {
    using napi_handle_scope__::napi_handle_scope__;
};
struct napi_env__ {
    JSContext* ctx;
    JSValue factory;
    std::string url;
    int version;
    napi_extended_error_info last{};
    napi_handle_scope scope = nullptr;
    std::vector<std::pair<napi_cleanup_hook, void*>> cleanup;
    void *instance = nullptr, *hint = nullptr;
    napi_finalize finalize = nullptr;

    napi_env__(JSContext* ctx, JSValue factory, const char* url, int version)
        : ctx(ctx), factory(JS_DupValue(ctx, factory)), url(url), version(version) {}
    napi_status status(napi_status code = napi_ok) {
        static const char* messages[] = {nullptr,
                                         "Invalid argument",
                                         "An object was expected",
                                         "A string was expected",
                                         "A string or symbol was expected",
                                         "A function was expected",
                                         "A number was expected",
                                         "A boolean was expected",
                                         "An array was expected",
                                         "Unknown failure",
                                         "An exception is pending",
                                         "Cancelled",
                                         "Escape called twice",
                                         "Handle scope mismatch",
                                         "Callback scope mismatch",
                                         "Queue full",
                                         "Closing",
                                         "A bigint was expected",
                                         "A date was expected",
                                         "An arraybuffer was expected",
                                         "A detachable arraybuffer was expected"};
        last = {unsigned(code) < std::size(messages) ? messages[code] : "Node-API error", nullptr,
                0, code};
        return code;
    }
    napi_value dup(JSValue v) { return scope->retain(JS_DupValue(ctx, v)); }
    napi_status put(napi_value* out, JSValue v) {
        if (JS_IsException(v))
            return status(napi_pending_exception);
        if (!out) {
            JS_FreeValue(ctx, v);
            return status(napi_invalid_arg);
        }
        *out = scope->retain(v);
        return status();
    }
    void pop() {
        auto old = scope;
        scope = old->parent;
        for (auto& slot : old->slots)
            JS_FreeValue(ctx, slot.value);
        delete old;
    }
};
// Each registration and callback has its own implicit handle scope, including
// nested calls through JavaScript. Transfer the result before releasing slots.
struct Frame {
    napi_env env;
    napi_handle_scope parent;
    explicit Frame(napi_env e) : env(e), parent(e->scope) {
        e->scope = new napi_handle_scope__(parent);
    }
    ~Frame() {
        while (env->scope != parent)
            env->pop();
    }
    JSValue result(napi_value v, JSValue fallback = JS_UNDEFINED) {
        if (JS_HasException(env->ctx))
            return JS_EXCEPTION;
        return JS_DupValue(env->ctx, v ? v->value : fallback);
    }
};
#define CHECK(test)                                                                                \
    do {                                                                                           \
        if (!e)                                                                                    \
            return napi_invalid_arg;                                                               \
        if (!(test))                                                                               \
            return e->status(napi_invalid_arg);                                                    \
    } while (0)
#define REQUIRE(test, err)                                                                         \
    do {                                                                                           \
        if (!(test))                                                                               \
            return e->status(err);                                                                 \
    } while (0)
#define READY(test)                                                                                \
    do {                                                                                           \
        CHECK(test);                                                                               \
        REQUIRE(!JS_HasException(e->ctx), napi_pending_exception);                                 \
    } while (0)
inline JSValue val(napi_value v) { return v ? v->value : JS_UNDEFINED; }
struct Local {
    JSContext* ctx;
    JSValue v;
    Local(JSContext* c, JSValue value) : ctx(c), v(value) {}
    Local(const Local&) = delete;
    ~Local() { JS_FreeValue(ctx, v); }
    operator JSValue() const { return v; }
};
