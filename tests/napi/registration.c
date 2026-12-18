#include <node_api.h>

static napi_value init(napi_env env, napi_value exports) {
    napi_value result;
    if (napi_create_int32(env, 42, &result) != napi_ok) return NULL;
    return result;
}

#if defined(LEGACY)
static napi_module registration = {NAPI_MODULE_VERSION, 0, __FILE__, init, "legacy", NULL, {0}};
#ifdef _MSC_VER
#pragma section(".CRT$XCU", read)
static void register_addon(void);
__declspec(dllexport, allocate(".CRT$XCU")) void (*register_ptr)(void) = register_addon;
#else
__attribute__((constructor))
#endif
static void register_addon(void) { napi_module_register(&registration); }
#elif defined(UNVERSIONED)
NAPI_MODULE_EXPORT napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    return init(env, exports);
}
#else
NAPI_MODULE(example, init)
#endif
