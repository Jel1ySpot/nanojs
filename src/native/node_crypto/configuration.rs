use crate::engine::Startup;
use openssl_sys as ffi;
use rquickjs::{Ctx, Object, Result};
use std::{
    ffi::{c_char, c_int, CString},
    ptr,
    sync::OnceLock,
};
static HEAP: OnceLock<(usize, usize)> = OnceLock::new();
unsafe extern "C" {
    fn CRYPTO_secure_malloc_init(size: usize, min: usize) -> c_int;
    fn CRYPTO_secure_used() -> usize;
    fn OPENSSL_INIT_new() -> *mut ffi::OPENSSL_INIT_SETTINGS;
    fn OPENSSL_INIT_free(settings: *mut ffi::OPENSSL_INIT_SETTINGS);
    fn OPENSSL_INIT_set_config_filename(
        settings: *mut ffi::OPENSSL_INIT_SETTINGS,
        path: *const c_char,
    ) -> c_int;
    fn OPENSSL_INIT_set_config_file_flags(
        settings: *mut ffi::OPENSSL_INIT_SETTINGS,
        flags: std::ffi::c_ulong,
    );
    fn OPENSSL_INIT_set_config_appname(
        settings: *mut ffi::OPENSSL_INIT_SETTINGS,
        name: *const c_char,
    ) -> c_int;
    fn OPENSSL_init_crypto(opts: u64, settings: *const ffi::OPENSSL_INIT_SETTINGS) -> c_int;
}
pub(crate) fn configure_crypto(options: &Startup) -> std::result::Result<(), String> {
    let size = options.crypto.secure_heap.unwrap_or(0);
    let minimum = options.crypto.secure_heap_min.unwrap_or(2);
    let mut errors = Vec::new();
    if size != 0 && !size.is_power_of_two() {
        errors.push("--secure-heap must be a power of 2");
    }
    if !minimum.is_power_of_two() {
        errors.push("--secure-heap-min must be a power of 2");
    }
    if !errors.is_empty() {
        return Err(errors.join("\n"));
    }
    if size > 0 {
        if size < 2 || size > i32::MAX as usize || minimum > size / 2 {
            return Err("Invalid secure heap size or minimum allocation".into());
        }
        if HEAP.get().is_none() {
            if unsafe { CRYPTO_secure_malloc_init(size, minimum) } == 0 {
                return Err("Cannot initialize OpenSSL secure heap".into());
            }
            HEAP.set((size, minimum))
                .map_err(|_| "Secure heap already initialized")?;
        }
        if HEAP.get() != Some(&(size, minimum)) {
            return Err("Secure heap already initialized with different settings".into());
        }
    }
    let configured = options.crypto.openssl_config.clone().or_else(|| {
        options
            .env("OPENSSL_CONF")
            .and_then(|p| p.into_string().ok())
    });
    #[cfg(target_os = "linux")]
    let configured = configured.or_else(|| Some("/etc/ssl/openssl.cnf".into()));
    if let Some(path) = configured.filter(|s| !s.is_empty()) {
        const LOAD_CONFIG: u64 = 0x40;
        let path = CString::new(path.as_str()).map_err(|_| "Invalid OpenSSL configuration path")?;
        unsafe {
            let settings = OPENSSL_INIT_new();
            if settings.is_null() {
                return Err("Cannot allocate OpenSSL initialization settings".into());
            }
            const IGNORE_MISSING_FILE: std::ffi::c_ulong = 0x10;
            OPENSSL_INIT_set_config_file_flags(settings, IGNORE_MISSING_FILE);
            let ok = OPENSSL_INIT_set_config_filename(settings, path.as_ptr()) == 1
                && OPENSSL_INIT_set_config_appname(settings, c"nodejs_conf".as_ptr()) == 1
                && OPENSSL_init_crypto(LOAD_CONFIG, settings) == 1;
            OPENSSL_INIT_free(settings);
            if !ok {
                return Err(format!(
                    "OpenSSL configuration error: {}",
                    openssl::error::ErrorStack::get()
                ));
            }
        }
        let errors = openssl::error::ErrorStack::get();
        if !errors.errors().is_empty() {
            return Err(format!("OpenSSL configuration error: {errors}"));
        }
        if options.crypto.openssl_config.is_none() {
            return Ok(());
        }
        // A configured provider must supply a working CSPRNG before user code runs.
        if let Err(error) = openssl::rand::rand_bytes(&mut [0; 16]) {
            eprintln!("OpenSSL random generator initialization failed: {error}");
            crate::native::process::abort();
        }
    }
    Ok(())
}
#[rquickjs::function]
fn secure_heap_used<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let (total, min) = HEAP.get().copied().unwrap_or((0, 2));
    let used = if total == 0 {
        0
    } else {
        unsafe { CRYPTO_secure_used() }
    };
    let out = Object::new(ctx)?;
    out.set("total", total)?;
    out.set("min", min)?;
    out.set("used", used)?;
    out.set(
        "utilization",
        if total == 0 {
            0.0
        } else {
            used as f64 / total as f64
        },
    )?;
    Ok(out)
}
#[rquickjs::function]
fn get_fips() -> i32 {
    openssl::init();
    unsafe { ffi::EVP_default_properties_is_fips_enabled(ptr::null_mut()) }
}
#[rquickjs::function]
fn set_fips(ctx: Ctx<'_>, enabled: bool) -> Result<()> {
    openssl::init();
    if unsafe { ffi::EVP_default_properties_enable_fips(ptr::null_mut(), enabled.into()) } != 1 {
        return Err(super::crypto_error(
            &ctx,
            "ERR_CRYPTO_FIPS_UNAVAILABLE",
            &openssl::error::ErrorStack::get().to_string(),
        ));
    }
    Ok(())
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("getFips", js_get_fips)?;
    crypto.set("setFips", js_set_fips)?;
    crypto.set("secureHeapUsed", js_secure_heap_used)
}
