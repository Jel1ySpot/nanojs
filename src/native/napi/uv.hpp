#pragma once
#include "env.hpp"
#include <thread>
#include <chrono>
#ifndef _WIN32
#include <pthread.h>
#include <cerrno>
constexpr int invalid_argument = -EINVAL;
#else
constexpr int invalid_argument = -4071;
#endif

// libuv 1.x public prefixes, validated against Node's uv.h by the ABI test.
// Leave data and every private field untouched. Neither requests nor handles
// are owned by nanojs, and their callbacks are allowed to free them.
using NativeCall = void (*)(void*);
using NativeAfter = void (*)(void*, int);
struct HandlePrefix {
    void* data;
    uv_loop_s* loop;
    int type;
};
struct RequestPrefix {
    void* data;
    int type;
};
extern "C" {
uv_loop_s* njs_uv_new(JSContext*);
int njs_uv_init(uv_loop_s*, void*, NativeCall);
int njs_uv_send(void*);
int njs_uv_ref(uv_loop_s*, void*, int);
void njs_uv_close(uv_loop_s*, void*, NativeCall);
int njs_uv_work(uv_loop_s*, void*, NativeCall, NativeAfter);
int njs_uv_cancel(void*);
void njs_uv_drain(uv_loop_s*, bool);
void njs_uv_begin_shutdown(uv_loop_s*);
void njs_uv_finish_work(uv_loop_s*);
void njs_uv_drop(uv_loop_s*);
uint64_t njs_uv_hrtime();
}
API(napi_get_uv_event_loop)(napi_env e, uv_loop_s** out) {
    CHECK(out);
    *out = e->loop;
    return e->status();
}
EXPORT(uv_hrtime) uint64_t uv_hrtime() { return njs_uv_hrtime(); }
EXPORT(uv_sleep) void uv_sleep(unsigned ms) {
    std::this_thread::sleep_for(std::chrono::milliseconds(ms));
}
struct ThreadEntry {
    NativeCall cb;
    void* data;
};
#ifdef _WIN32
using Thread = HANDLE;
static DWORD WINAPI start_thread(void* p) {
#else
using Thread = pthread_t;
static void* start_thread(void* p) {
#endif
    std::unique_ptr<ThreadEntry> entry(static_cast<ThreadEntry*>(p));
    entry->cb(entry->data);
    return 0;
}
EXPORT(uv_thread_create) int uv_thread_create(Thread* out, NativeCall cb, void* data) {
    if (!out || !cb)
        return invalid_argument;
    auto entry = new ThreadEntry{cb, data};
#ifdef _WIN32
    *out = CreateThread(nullptr, 0, start_thread, entry, 0, nullptr);
    int err = *out ? 0 : -4088;
#else
    int err = -pthread_create(out, nullptr, start_thread, entry);
#endif
    if (err)
        delete entry;
    return err;
}
EXPORT(uv_thread_join) int uv_thread_join(Thread* thread) {
    if (!thread)
        return invalid_argument;
#ifdef _WIN32
    if (WaitForSingleObject(*thread, INFINITE) != WAIT_OBJECT_0)
        return invalid_argument;
    CloseHandle(*thread);
    return 0;
#else
    return -pthread_join(*thread, nullptr);
#endif
}
EXPORT(uv_async_init) int uv_async_init(uv_loop_s* loop, HandlePrefix* handle, NativeCall cb) {
    if (!loop || !handle || !cb)
        return invalid_argument;
    int status = njs_uv_init(loop, handle, cb);
    if (!status) {
        handle->loop = loop;
        handle->type = 1;
    }
    return status;
}
EXPORT(uv_async_send) int uv_async_send(void* handle) { return njs_uv_send(handle); }
EXPORT(uv_close) void uv_close(HandlePrefix* h, NativeCall cb) { njs_uv_close(h->loop, h, cb); }
EXPORT(uv_is_closing) int uv_is_closing(HandlePrefix* h) { return njs_uv_ref(h->loop, h, -1); }
EXPORT(uv_ref) void uv_ref(HandlePrefix* h) { njs_uv_ref(h->loop, h, 1); }
EXPORT(uv_unref) void uv_unref(HandlePrefix* h) { njs_uv_ref(h->loop, h, 0); }
EXPORT(uv_queue_work)
int uv_queue_work(uv_loop_s* loop, RequestPrefix* req, NativeCall execute, NativeAfter after) {
    if (!loop || !req || !execute)
        return invalid_argument;
    req->type = 7;
    return njs_uv_work(loop, req, execute, after);
}
EXPORT(uv_cancel) int uv_cancel(void* req) { return njs_uv_cancel(req); }

struct napi_async_cleanup_hook_handle__ {
    napi_env env;
    napi_async_cleanup_hook cb;
    void* data;
    bool called = false;
};
API(napi_add_async_cleanup_hook)(napi_env e, napi_async_cleanup_hook cb, void* data,
                                 napi_async_cleanup_hook_handle* out) {
    CHECK(cb);
    auto hook = new napi_async_cleanup_hook_handle__{e, cb, data};
    e->hooks.push_back(hook);
    if (out)
        *out = hook;
    return e->status();
}
API(napi_remove_async_cleanup_hook)(napi_async_cleanup_hook_handle hook) {
    if (!hook)
        return napi_invalid_arg;
    auto e = hook->env;
    auto it = std::find(e->hooks.begin(), e->hooks.end(), hook);
    CHECK(it != e->hooks.end());
    e->hooks.erase(it);
    delete hook;
    return e->status();
}
static void run_cleanup_hooks(napi_env e) {
    while (!e->hooks.empty()) {
        auto it = std::find_if(e->hooks.rbegin(), e->hooks.rend(),
                               [](auto hook) { return !hook->called; });
        if (it == e->hooks.rend()) {
            njs_uv_drain(e->loop, true);
            continue;
        }
        auto hook = *it;
        hook->called = true;
        hook->cb(hook, hook->data);
    }
}
