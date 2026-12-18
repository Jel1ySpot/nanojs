// Compile against the unmodified uv.h provided with the target Node headers.
#include <stddef.h>
#include <uv.h>
#include <node_api.h>
#include <assert.h>
#include <stdlib.h>
#include <stdio.h>

_Static_assert(offsetof(uv_async_t, data) == 0, "uv_handle_t.data");
_Static_assert(offsetof(uv_async_t, loop) == sizeof(void*), "uv_handle_t.loop");
_Static_assert(offsetof(uv_async_t, type) == 2 * sizeof(void*), "uv_handle_t.type");
_Static_assert(offsetof(uv_work_t, data) == 0, "uv_req_t.data");
_Static_assert(offsetof(uv_work_t, type) == sizeof(void*), "uv_req_t.type");
_Static_assert(UV_WORK == 7 && UV_ASYNC == 1, "uv type codes");

static void closed(uv_handle_t* handle) {
    assert(handle->data == handle);
    free(handle);
    puts("closed");
}
static void wake(uv_async_t* handle) {
    assert(handle->data == handle && handle->type == UV_ASYNC);
    assert(!uv_is_closing((uv_handle_t*)handle));
    uv_close((uv_handle_t*)handle, closed);
    assert(uv_is_closing((uv_handle_t*)handle));
}
static void send_wake(void* data) {
    assert(uv_async_send(data) == 0);
    assert(uv_async_send(data) == 0);
}
NAPI_MODULE_INIT() {
    uv_loop_t* loop;
    assert(napi_get_uv_event_loop(env, &loop) == napi_ok);
    uv_async_t* handle = calloc(1, sizeof(*handle));
    handle->data = handle;
    assert(uv_async_init(loop, handle, wake) == 0);
    assert(handle->loop == loop);
    uv_unref((uv_handle_t*)handle);
    uv_ref((uv_handle_t*)handle);
    uv_thread_t thread;
    assert(uv_thread_create(&thread, send_wake, handle) == 0);
    assert(uv_thread_join(&thread) == 0);
    return exports;
}
