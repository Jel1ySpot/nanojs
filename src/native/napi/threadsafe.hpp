#pragma once
#include "async.hpp"
#include <condition_variable>

// A caller pins the queue while waiting. Only the owner thread reads the
// callback handle. Removing the registry entry makes late calls return closing.
struct napi_threadsafe_function__ {
    napi_env env;
    JSValue function;
    napi_async_context resource;
    void *context, *finalize_data;
    napi_finalize finalize;
    napi_threadsafe_function_call_js invoke;
    std::mutex lock;
    std::condition_variable available;
    std::deque<void*> queue;
    size_t capacity, threads;
    bool abort = false, closing = false;
};
namespace {
using ThreadFunction = std::shared_ptr<napi_threadsafe_function__>;
std::mutex registry_lock;
std::unordered_map<napi_threadsafe_function, ThreadFunction> registry;
ThreadFunction pin(napi_threadsafe_function ptr) {
    std::lock_guard<std::mutex> guard(registry_lock);
    auto it = registry.find(ptr);
    return it == registry.end() ? nullptr : it->second;
}
void thread_exception(napi_env e) {
    if (!JS_HasException(e->ctx))
        return;
    Local error(e->ctx, JS_GetException(e->ctx));
    if (e->version >= 10 || e->force_exceptions) {
        Local handled(e->ctx, e->helper("fatalException", {error}));
        if (!JS_IsException(handled) && !JS_ToBool(e->ctx, handled))
            JS_Throw(e->ctx, JS_DupValue(e->ctx, error));
    } else {
        Local warning(e->ctx, e->helper("legacyWarning", {error}));
    }
}
void finish_thread_function(void* ptr) {
    auto key = static_cast<napi_threadsafe_function>(ptr);
    auto f = pin(key);
    if (!f)
        return;
    {
        std::lock_guard<std::mutex> guard(registry_lock);
        registry.erase(key);
    }
    std::deque<void*> discarded;
    {
        std::lock_guard<std::mutex> guard(f->lock);
        f->closing = true;
        discarded.swap(f->queue);
    }
    f->available.notify_all();
    napi_env e = f->env;
    e->threads.erase(key);
    Frame frame(e);
    if (f->invoke)
        for (auto data : discarded)
            f->invoke(nullptr, nullptr, f->context, data);
    if (f->finalize)
        f->finalize(e, f->finalize_data, f->context);
    thread_exception(e);
    JS_FreeValue(e->ctx, f->function);
    napi_async_destroy(e, f->resource);
}
void stop_thread_function(napi_threadsafe_function f) {
    {
        std::lock_guard<std::mutex> guard(f->lock);
        if (f->closing)
            return;
        f->closing = true;
    }
    f->available.notify_all();
    njs_uv_close(f->env->loop, f, finish_thread_function);
}
void dispatch_thread_function(void* ptr) {
    auto f = pin(static_cast<napi_threadsafe_function>(ptr));
    if (!f)
        return;
    napi_env e = f->env;
    void* data = nullptr;
    bool deliver;
    {
        std::lock_guard<std::mutex> guard(f->lock);
        if (f->closing)
            return;
        deliver = !f->abort && !f->queue.empty();
        if (deliver) {
            data = f->queue.front();
            f->queue.pop_front();
        }
    }
    if (deliver) {
        f->available.notify_one();
        Frame frame(e);
        auto fn = JS_IsUndefined(f->function) ? nullptr : e->dup(f->function);
        napi_callback_scope scope;
        if (napi_open_callback_scope(e, nullptr, f->resource, &scope) == napi_ok) {
            if (f->invoke)
                f->invoke(e, fn, f->context, data);
            else
                napi_call_function(e, e->dup(JS_UNDEFINED), fn, 0, nullptr, nullptr);
            napi_close_callback_scope(e, scope);
        }
        thread_exception(e);
    }
    bool close;
    {
        std::lock_guard<std::mutex> guard(f->lock);
        close = f->abort || (!f->threads && f->queue.empty());
        if (!close && !f->queue.empty())
            njs_uv_send(ptr);
    }
    if (close)
        stop_thread_function(f.get());
}
} // namespace
API(napi_create_threadsafe_function)(napi_env e, napi_value fn, napi_value obj, napi_value name,
                                     size_t capacity, size_t threads, void* data,
                                     napi_finalize finalize, void* context,
                                     napi_threadsafe_function_call_js cb,
                                     napi_threadsafe_function* out) {
    READY(out && name && threads && (fn || cb));
    REQUIRE(!fn || JS_IsFunction(e->ctx, val(fn)), napi_function_expected);
    REQUIRE(!e->closing, napi_closing);
    auto f = std::make_shared<napi_threadsafe_function__>();
    auto status = napi_async_init(e, obj, name, &f->resource);
    if (status != napi_ok)
        return status;
    f->env = e;
    f->capacity = capacity;
    f->threads = threads;
    f->context = context;
    f->finalize = finalize;
    f->finalize_data = data;
    f->invoke = cb;
    if (njs_uv_init(e->loop, f.get(), dispatch_thread_function)) {
        napi_async_destroy(e, f->resource);
        return e->status(napi_generic_failure);
    }
    f->function = JS_DupValue(e->ctx, val(fn));
    std::lock_guard<std::mutex> guard(registry_lock);
    registry.emplace(f.get(), f);
    e->threads.insert(f.get());
    *out = f.get();
    return e->status();
}
API(napi_call_threadsafe_function)(napi_threadsafe_function ptr, void* data,
                                   napi_threadsafe_function_call_mode mode) {
    if (!ptr)
        return napi_invalid_arg;
    auto f = pin(ptr);
    if (!f)
        return napi_closing;
    std::unique_lock<std::mutex> guard(f->lock);
    while (!f->abort && !f->closing && f->capacity && f->queue.size() >= f->capacity) {
        if (mode == napi_tsfn_nonblocking)
            return napi_queue_full;
        f->available.wait(guard);
    }
    if (f->abort || f->closing || !f->threads)
        return napi_closing;
    f->queue.push_back(data);
    njs_uv_send(ptr);
    return napi_ok;
}
API(napi_acquire_threadsafe_function)(napi_threadsafe_function ptr) {
    if (!ptr)
        return napi_invalid_arg;
    auto f = pin(ptr);
    if (!f)
        return napi_closing;
    std::lock_guard<std::mutex> guard(f->lock);
    if (f->abort || f->closing || !f->threads)
        return napi_closing;
    ++f->threads;
    return napi_ok;
}
API(napi_release_threadsafe_function)(napi_threadsafe_function ptr,
                                      napi_threadsafe_function_release_mode mode) {
    if (!ptr)
        return napi_invalid_arg;
    auto f = pin(ptr);
    if (!f)
        return napi_closing;
    std::lock_guard<std::mutex> guard(f->lock);
    if (!f->threads)
        return napi_invalid_arg;
    --f->threads;
    if (mode == napi_tsfn_abort) {
        f->abort = true;
        f->available.notify_all();
    }
    if (!f->threads || f->abort)
        njs_uv_send(ptr);
    return napi_ok;
}
API(napi_get_threadsafe_function_context)(napi_threadsafe_function ptr, void** out) {
    auto f = pin(ptr);
    if (!f || !out)
        return napi_invalid_arg;
    *out = f->context;
    return napi_ok;
}
API(napi_ref_threadsafe_function)(napi_env e, napi_threadsafe_function ptr) {
    CHECK(e->threads.count(ptr));
    return e->status(njs_uv_ref(e->loop, ptr, 1) ? napi_generic_failure : napi_ok);
}
API(napi_unref_threadsafe_function)(napi_env e, napi_threadsafe_function ptr) {
    CHECK(e->threads.count(ptr));
    return e->status(njs_uv_ref(e->loop, ptr, 0) ? napi_generic_failure : napi_ok);
}
