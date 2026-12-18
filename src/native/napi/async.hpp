#pragma once
#include "uv.hpp"
#include "functions.hpp"

struct napi_async_context__ {
    JSValue frame;
};
struct napi_callback_scope__ {
    JSValue saved;
};
API(napi_async_init)(napi_env e, napi_value obj, napi_value name, napi_async_context* out) {
    READY(name && out);
    auto frame = e->helper("asyncInit", {val(obj), val(name)});
    REQUIRE(!JS_IsException(frame), napi_pending_exception);
    *out = new napi_async_context__{frame};
    e->contexts.insert(*out);
    return e->status();
}
// Leave a pending callback exception intact while unwinding async scopes.
static napi_status leave(napi_env e, const char* op, JSValue value) {
    auto c = e->ctx;
    bool pending = JS_HasException(c);
    JSValue error = pending ? JS_GetException(c) : JS_UNDEFINED;
    Local result(c, e->helper(op, {value}));
    JS_FreeValue(c, value);
    if (pending)
        JS_Throw(c, error);
    REQUIRE(!JS_IsException(result), napi_pending_exception);
    return e->status();
}
API(napi_async_destroy)(napi_env e, napi_async_context context) {
    CHECK(context && e->contexts.erase(context));
    auto frame = context->frame;
    delete context;
    return leave(e, "asyncDestroy", frame);
}
API(napi_open_callback_scope)(napi_env e, napi_value, napi_async_context context,
                              napi_callback_scope* out) {
    READY(out && context && e->contexts.count(context));
    auto saved = e->helper("asyncEnter", {context->frame});
    REQUIRE(!JS_IsException(saved), napi_pending_exception);
    *out = new napi_callback_scope__{saved};
    return e->status();
}
API(napi_close_callback_scope)(napi_env e, napi_callback_scope scope) {
    CHECK(scope);
    auto saved = scope->saved;
    delete scope;
    return leave(e, "asyncLeave", saved);
}
API(napi_make_callback)(napi_env e, napi_async_context context, napi_value recv, napi_value fn,
                        size_t n, const napi_value* args, napi_value* out) {
    READY(recv && fn);
    if (!context) {
        Local domain(e->ctx, e->helper("enterDomain", {val(recv)}));
        REQUIRE(!JS_IsException(domain), napi_pending_exception);
        auto status = napi_call_function(e, recv, fn, n, args, out);
        // Uncaught exceptions must reach the active domain before it exits.
        if (status == napi_ok && !JS_IsUndefined(domain)) {
            Local result(e->ctx, e->helper("leaveDomain", {domain}));
            REQUIRE(!JS_IsException(result), napi_pending_exception);
        }
        return status;
    }
    napi_callback_scope scope;
    auto status = napi_open_callback_scope(e, recv, context, &scope);
    if (status != napi_ok)
        return status;
    status = napi_call_function(e, recv, fn, n, args, out);
    auto closed = napi_close_callback_scope(e, scope);
    return status == napi_ok ? closed : e->status(status);
}

struct napi_async_work__ {
    napi_env env;
    napi_async_context context;
    napi_async_execute_callback execute;
    napi_async_complete_callback complete;
    void* data;
    bool queued = false;
    bool completing = false;
    bool deleted = false;
};
API(napi_create_async_work)(napi_env e, napi_value obj, napi_value name,
                            napi_async_execute_callback execute,
                            napi_async_complete_callback complete, void* data,
                            napi_async_work* out) {
    READY(execute && name && out);
    napi_async_context context;
    auto status = napi_async_init(e, obj, name, &context);
    if (status != napi_ok)
        return status;
    *out = new napi_async_work__{e, context, execute, complete, data};
    e->work.insert(*out);
    return e->status();
}
API(napi_delete_async_work)(napi_env e, napi_async_work w) {
    CHECK(w && e->work.count(w) && !w->queued);
    if (w->completing) {
        w->deleted = true;
        return e->status();
    }
    e->work.erase(w);
    auto context = w->context;
    delete w;
    return napi_async_destroy(e, context);
}
static void execute_work(void* ptr) {
    auto w = static_cast<napi_async_work>(ptr);
    w->execute(w->env, w->data);
}
static void complete_work(void* ptr, int status) {
    auto w = static_cast<napi_async_work>(ptr);
    napi_env e = w->env;
    Frame frame(e);
    w->queued = false;
    w->completing = true;
    napi_callback_scope scope;
    if (w->complete && napi_open_callback_scope(e, nullptr, w->context, &scope) == napi_ok) {
        w->complete(e, status ? napi_cancelled : napi_ok, w->data);
        napi_close_callback_scope(e, scope);
    }
    w->completing = false;
    if (w->deleted)
        napi_delete_async_work(e, w);
}
API(napi_queue_async_work)(napi_env e, napi_async_work w) {
    CHECK(w && e->work.count(w) && !w->queued && !w->deleted);
    REQUIRE(!e->closing, napi_closing);
    REQUIRE(!njs_uv_work(e->loop, w, execute_work, complete_work), napi_generic_failure);
    w->queued = true;
    return e->status();
}
API(napi_cancel_async_work)(napi_env e, napi_async_work w) {
    CHECK(w && e->work.count(w));
    REQUIRE(!njs_uv_cancel(w), napi_generic_failure);
    return e->status();
}
