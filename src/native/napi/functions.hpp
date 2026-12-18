#pragma once
#include "env.hpp"

struct napi_callback_info__ {
    size_t argc;
    JSValue* argv;
    void* data;
};
struct Callback {
    napi_env env;
    napi_callback fn;
    void* data;
};
static JSValue dispatch(JSContext* ctx, JSValue, int argc, JSValue* argv, int, void* opaque) {
    const auto& cb = *static_cast<Callback*>(opaque);
    if (argc < 2 || ctx != cb.env->ctx || cb.env->shutdown)
        return JS_ThrowTypeError(ctx, "Invalid native callback context");
    Frame frame(cb.env);
    if (!drain_finalizers(cb.env, true))
        return JS_EXCEPTION;
    cb.env->status();
    napi_callback_info__ info{size_t(argc - 2), argv, cb.data};
    return frame.result(cb.fn(cb.env, &info));
}
API(napi_get_cb_info)(napi_env e, napi_callback_info info, size_t* argc, napi_value* argv,
                      napi_value* receiver, void** data) {
    CHECK(info && (!argv || argc));
    if (argv)
        for (size_t i = 0; i < *argc; i++)
            argv[i] = e->dup(i < info->argc ? info->argv[2 + i] : JS_UNDEFINED);
    if (argc)
        *argc = info->argc;
    if (receiver)
        *receiver = e->dup(info->argv[0]);
    if (data)
        *data = info->data;
    return e->status();
}
API(napi_get_new_target)(napi_env e, napi_callback_info info, napi_value* out) {
    CHECK(info && out);
    auto target = info->argv[1];
    *out = JS_IsUndefined(target) ? nullptr : e->dup(target);
    return e->status();
}
static JSValue function(napi_env e, const char* name, size_t len, napi_callback cb, void* data) {
    auto c = e->ctx;
    auto payload = new Callback{e, cb, data};
    Local fn(
        c, JS_NewCClosure(
               c, dispatch, "", [](void* p) { delete static_cast<Callback*>(p); }, 0, 0, payload));
    if (JS_IsException(fn)) {
        delete payload;
        return JS_EXCEPTION;
    }
    auto result = JS_Call(c, e->factory, JS_UNDEFINED, 1, &fn.v);
    if (name && !JS_IsException(result)) {
        auto label = JS_NewStringLen(c, name, len == NAPI_AUTO_LENGTH ? strlen(name) : len);
        if (JS_DefinePropertyValueStr(c, result, "name", label, JS_PROP_CONFIGURABLE) < 0) {
            JS_FreeValue(c, result);
            return JS_EXCEPTION;
        }
    }
    return result;
}
API(napi_create_function)(napi_env e, const char* name, size_t len, napi_callback cb, void* data,
                          napi_value* out) {
    READY(cb && out);
    return e->put(out, function(e, name, len, cb, data));
}
static napi_status invoke(napi_env e, napi_value recv, napi_value fn, size_t n,
                          const napi_value* args, napi_value* out, bool construct) {
    READY(fn && (!n || args) && n <= INT32_MAX);
    REQUIRE(JS_IsFunction(e->ctx, val(fn)), napi_function_expected);
    std::vector<JSValue> argv;
    argv.reserve(n);
    for (size_t i = 0; i < n; i++) {
        CHECK(args[i]);
        argv.push_back(val(args[i]));
    }
    auto c = e->ctx;
    auto result = construct ? JS_CallConstructor(c, val(fn), int(n), argv.data())
                            : JS_Call(c, val(fn), val(recv), int(n), argv.data());
    if (out)
        return e->put(out, result);
    if (JS_IsException(result))
        return e->status(napi_pending_exception);
    JS_FreeValue(c, result);
    return e->status();
}
API(napi_call_function)(napi_env e, napi_value recv, napi_value fn, size_t n,
                        const napi_value* args, napi_value* out) {
    CHECK(recv);
    return invoke(e, recv, fn, n, args, out, false);
}
API(napi_new_instance)(napi_env e, napi_value fn, size_t n, const napi_value* args,
                       napi_value* out) {
    CHECK(out);
    return invoke(e, nullptr, fn, n, args, out, true);
}
API(napi_instanceof)(napi_env e, napi_value obj, napi_value ctor, bool* out) {
    READY(obj && ctor && out);
    if (!JS_IsFunction(e->ctx, val(ctor))) {
        napi_throw_type_error(e, "ERR_NAPI_CONS_FUNCTION", "Constructor must be a function");
        return e->status(napi_function_expected);
    }
    int yes = JS_IsInstanceOf(e->ctx, val(obj), val(ctor));
    REQUIRE(yes >= 0, napi_pending_exception);
    *out = yes != 0;
    return e->status();
}
API(napi_run_script)(napi_env e, napi_value text, napi_value* out) {
    READY(text && out);
    REQUIRE(JS_IsString(val(text)), napi_string_expected);
    size_t n;
    auto src = JS_ToCStringLen(e->ctx, &n, val(text));
    REQUIRE(src, napi_pending_exception);
    auto result = JS_Eval(e->ctx, src, n, "<anonymous>", JS_EVAL_TYPE_GLOBAL);
    JS_FreeCString(e->ctx, src);
    return e->put(out, result);
}
