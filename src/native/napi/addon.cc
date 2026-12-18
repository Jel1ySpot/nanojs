// Public Node-API entry points. Use only the public QuickJS C embedding API.
#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include "env.hpp"
#include <mutex>
#include <unordered_map>
#ifdef NJS_ASYNC_IO
#include "uv.hpp"
#endif

namespace {
thread_local napi_module* registration = nullptr;
thread_local std::unordered_map<JSContext*, std::vector<std::unique_ptr<napi_env__>>> environments;

int fail(JSContext* ctx, const char* message) {
    JSValue error = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, error, "message", JS_NewString(ctx, message));
    JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, "ERR_DLOPEN_FAILED"));
    JS_Throw(ctx, error);
    return -1;
}

#ifdef _WIN32
using Library = HMODULE;
Library load(const char* path, int) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, nullptr, 0);
    if (!n)
        return nullptr;
    std::vector<wchar_t> wide(n);
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wide.data(), n);
    return LoadLibraryExW(wide.data(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
}
auto symbol(Library lib, const char* key) { return GetProcAddress(lib, key); }
void close_lib(Library lib) { FreeLibrary(lib); }
#else
using Library = void*;
Library load(const char* path, int flags) {
    // Resolve eagerly by default so unsupported imports fail at require time.
    return dlopen(path, flags ? flags : RTLD_NOW | RTLD_LOCAL);
}
auto symbol(Library lib, const char* key) { return dlsym(lib, key); }
void close_lib(Library lib) { dlclose(lib); }
#endif

// Constructors only run on the first load. Pin each initialized image once,
// because callbacks and external backing stores can outlive require.cache.
struct Entry {
    napi_addon_register_func init;
    int version;
};
Entry lookup(const char* path, int flags, std::string& error) {
    static std::recursive_mutex lock;
    static std::unordered_map<Library, Entry> loaded;
    std::lock_guard<std::recursive_mutex> guard(lock);
    auto previous = registration;
    registration = nullptr;
    auto lib = load(path, flags);
    auto legacy = registration;
    registration = previous;
    if (!lib) {
#ifdef _WIN32
        auto code = GetLastError();
        error = code == ERROR_BAD_EXE_FORMAT ? "Invalid native addon format"
                : code == ERROR_MOD_NOT_FOUND
                    ? "The specified module could not be found"
                    : "Cannot load native addon (Windows error " + std::to_string(code) + ")";
#else
        auto message = dlerror();
        error = message ? message : "Cannot load native addon";
#endif
        return {};
    }
    auto known = loaded.find(lib);
    if (known != loaded.end()) {
        close_lib(lib);
        return known->second;
    }
    auto init = reinterpret_cast<napi_addon_register_func>(symbol(lib, "napi_register_module_v1"));
    auto query = reinterpret_cast<node_api_addon_get_api_version_func>(
        symbol(lib, "node_api_module_get_api_version_v1"));
    int version = query ? query() : 8;
    if (legacy && legacy->nm_version == NAPI_MODULE_VERSION)
        init = legacy->nm_register_func;
    if (!init)
        error = legacy ? "Module has no declared entry point." : "Module did not self-register.";
    else if (version > NAPI_VERSION && version != NAPI_VERSION_EXPERIMENTAL)
        error = "Module requires Node-API version " + std::to_string(version) +
                ", but this version of Node.js only supports version " +
                std::to_string(NAPI_VERSION) + " add-ons.";
    if (!error.empty()) {
        close_lib(lib);
        return {};
    }
    return loaded.emplace(lib, Entry{init, version}).first->second;
}
} // namespace

EXPORT(napi_module_register) void NAPI_CDECL napi_module_register(napi_module* module) {
    registration = module;
}

extern "C" int njs_addon_open(JSContext* ctx, const char* path, const char* url, int flags,
                              const JSValue* exports, const JSValue* factory, JSValue* out) {
    auto existing = environments.find(ctx);
    if (existing != environments.end() && existing->second.front()->closing)
        return fail(ctx, "Cannot load an addon during environment shutdown");
    std::string message;
    auto entry = lookup(path, flags, message);
    if (!entry.init)
        return fail(ctx, (std::string(path) + ": " + message).c_str());
    auto& list = environments[ctx];
    list.emplace_back(std::make_unique<napi_env__>(ctx, *factory, url, entry.version));
    napi_env e = list.back().get();
    Local force(ctx, JS_GetPropertyStr(ctx, *factory, "forceExceptions"));
    e->force_exceptions = JS_ToBool(ctx, force) > 0;
#ifdef NJS_ASYNC_IO
    e->loop = list.size() == 1 ? njs_uv_new(ctx) : list.front()->loop;
#endif
    Frame frame(e);
    *out = frame.result(entry.init(e, e->dup(*exports)), *exports);
    return JS_IsException(*out) ? -1 : 0;
}
#include "references.hpp"
#include "values.hpp"
#include "objects.hpp"
#include "extra.hpp"
#include "buffers.hpp"
#ifdef NJS_ASYNC_IO
#include "threadsafe.hpp"
#endif

extern "C" int njs_addon_flush(JSContext* ctx) {
    auto it = environments.find(ctx);
    if (it == environments.end())
        return 0;
    for (size_t i = 0; i < it->second.size(); i++) {
        auto e = it->second[i].get();
        if (!drain_finalizers(e))
            return -1;
    }
    return 0;
}
extern "C" void njs_addon_cleanup(JSContext* ctx) {
    auto it = environments.find(ctx);
    if (it == environments.end())
        return;
    for (auto& owner : it->second)
        owner->closing = true;
#ifdef NJS_ASYNC_IO
    auto loop = it->second.front()->loop;
    njs_uv_begin_shutdown(loop);
    for (auto& owner : it->second)
        for (auto f : owner->threads)
            stop_thread_function(f);
    njs_uv_drain(loop, false);
    for (auto& owner : it->second)
        run_cleanup_hooks(owner.get());
    njs_uv_finish_work(loop);
#endif
    // Keep every environment address valid until the last callback has
    // returned. A finalizer may still hold a function from a sibling addon.
    for (auto owner = it->second.rbegin(); owner != it->second.rend(); ++owner) {
        auto e = owner->get();
        Frame frame(e);
        while (!e->cleanup.empty()) {
            auto hook = e->cleanup.back();
            e->cleanup.pop_back();
            hook.first(hook.second);
        }
    }
    for (auto owner = it->second.rbegin(); owner != it->second.rend(); ++owner) {
        auto e = owner->get();
        Frame frame(e);
        e->shutdown = true;
        while (!e->attached.empty()) {
            auto record = e->attached.begin()->second;
            release_attachment(record);
        }
        drain_finalizers(e);
        while (!e->buffers.empty()) {
            auto it = e->buffers.begin();
            *static_cast<napi_env*>(it->first) = nullptr;
            e->pending.push_back(it->second);
            e->buffers.erase(it);
        }
        drain_finalizers(e);
        if (e->finalize)
            e->finalize(e, e->instance, e->hint);
#ifdef NJS_ASYNC_IO
        for (auto w : e->work)
            delete w;
        for (auto context : e->contexts) {
            JS_FreeValue(ctx, context->frame);
            delete context;
        }
#endif
        while (!e->refs.empty())
            napi_delete_reference(e, *e->refs.begin());
        for (auto promise : e->promises) {
            for (auto fn : promise->funcs)
                JS_FreeValue(ctx, fn);
            delete promise;
        }
        JS_FreeValue(ctx, e->factory);
    }
#ifdef NJS_ASYNC_IO
    njs_uv_drop(loop);
#endif
    environments.erase(ctx);
}
API(napi_get_version)(napi_env e, uint32_t* out) {
    CHECK(out);
    *out = NAPI_VERSION;
    return e->status();
}
API(node_api_get_module_file_name)(napi_env e, const char** out) {
    CHECK(out);
    *out = e->url.c_str();
    return e->status();
}
API(napi_get_last_error_info)(napi_env e, const napi_extended_error_info** out) {
    CHECK(out);
    *out = &e->last;
    return napi_ok;
}
API(napi_add_env_cleanup_hook)(napi_env e, napi_cleanup_hook cb, void* arg) {
    CHECK(cb);
    e->cleanup.emplace_back(cb, arg);
    return e->status();
}
API(napi_remove_env_cleanup_hook)(napi_env e, napi_cleanup_hook cb, void* arg) {
    CHECK(cb);
    auto it = std::find(e->cleanup.begin(), e->cleanup.end(), std::make_pair(cb, arg));
    CHECK(it != e->cleanup.end());
    e->cleanup.erase(it);
    return e->status();
}
API(napi_set_instance_data)(napi_env e, void* data, napi_finalize cb, void* hint) {
    CHECK(true);
    e->instance = data;
    e->finalize = cb;
    e->hint = hint;
    return e->status();
}
API(napi_get_instance_data)(napi_env e, void** out) {
    CHECK(out);
    *out = e->instance;
    return e->status();
}
API(napi_open_handle_scope)(napi_env e, napi_handle_scope* out) {
    CHECK(out);
    *out = e->scope = new napi_handle_scope__(e->scope);
    return e->status();
}
API(napi_open_escapable_handle_scope)(napi_env e, napi_escapable_handle_scope* out) {
    CHECK(out);
    e->scope = *out = new napi_escapable_handle_scope__(e->scope);
    return e->status();
}
API(napi_close_handle_scope)(napi_env e, napi_handle_scope scope) {
    CHECK(scope);
    REQUIRE(e->scope == scope, napi_handle_scope_mismatch);
    e->pop();
    return e->status();
}
API(napi_close_escapable_handle_scope)(napi_env e, napi_escapable_handle_scope scope) {
    return napi_close_handle_scope(e, scope);
}
API(napi_escape_handle)(napi_env e, napi_escapable_handle_scope scope, napi_value value,
                        napi_value* out) {
    CHECK(scope && value && out && scope == e->scope && scope->parent);
    REQUIRE(!scope->escaped, napi_escape_called_twice);
    scope->escaped = true;
    *out = scope->parent->retain(JS_DupValue(e->ctx, val(value)));
    return e->status();
}

#include <ctime>
#if defined(__APPLE__) || defined(__GLIBC__)
#include <execinfo.h>
#endif
extern "C" void njs_fatal_report(const char*, const char*, void**, size_t);
EXPORT(napi_fatal_error)
NAPI_NO_RETURN void NAPI_CDECL napi_fatal_error(const char* location, size_t len,
                                                const char* message, size_t n) {
    auto write = [](const char* str, size_t size) {
        if (str)
            std::fwrite(str, 1, size == NAPI_AUTO_LENGTH ? std::strlen(str) : size, stderr);
    };
    std::fputs("FATAL ERROR: ", stderr);
    write(location, len);
    std::fputc(' ', stderr);
    write(message, n);
    std::fputc('\n', stderr);
    std::fflush(stderr);
    std::time_t now = std::time(nullptr);
    std::tm utc{};
#ifdef _WIN32
    gmtime_s(&utc, &now);
#else
    gmtime_r(&now, &utc);
#endif
    char stamp[32] = {};
    void* frames[64];
    size_t count = 0;
#ifdef _WIN32
    count = CaptureStackBackTrace(0, 64, frames, nullptr);
#elif defined(__APPLE__) || defined(__GLIBC__)
    count = static_cast<size_t>(backtrace(frames, 64));
#endif
    if (std::strftime(stamp, sizeof(stamp), "%Y-%m-%dT%H:%M:%SZ", &utc)) {
        std::string event = message
                                ? std::string(message, n == NAPI_AUTO_LENGTH ? strlen(message) : n)
                                : "Fatal error";
        njs_fatal_report(event.c_str(), stamp, frames, count);
    }
    std::_Exit(134);
}
API(napi_fatal_exception)(napi_env e, napi_value err) {
    READY(err);
    Local handled(e->ctx, e->helper("fatalException", {val(err)}));
    REQUIRE(!JS_IsException(handled), napi_pending_exception);
    if (!JS_ToBool(e->ctx, handled))
        return napi_throw(e, err);
    return e->status();
}
API(napi_get_node_version)(napi_env e, const napi_node_version** out) {
    CHECK(out);
    static const napi_node_version version = {NJS_NODE_MAJOR, NJS_NODE_MINOR, NJS_NODE_PATCH,
                                              "nanojs"};
    *out = &version;
    return e->status();
}
