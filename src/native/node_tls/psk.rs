use foreign_types::ForeignTypeRef;
use openssl::ssl::SslRef;
use openssl_sys as ffi;
use rquickjs::{Ctx, Function, Object, Result, TypedArray};
use std::cell::Cell;
use std::ffi::{c_char, c_uint, CStr, CString};
use std::ptr;

use super::{
    ssl_error,
    tickets::{self, Ticket},
    wire::bytes,
};

type Client = unsafe extern "C" fn(
    *mut ffi::SSL,
    *const c_char,
    *mut c_char,
    c_uint,
    *mut u8,
    c_uint,
) -> c_uint;
type Server = unsafe extern "C" fn(*mut ffi::SSL, *const c_char, *mut u8, c_uint) -> c_uint;
unsafe extern "C" {
    fn SSL_set_psk_client_callback(ssl: *mut ffi::SSL, callback: Client);
    fn SSL_set_psk_server_callback(ssl: *mut ffi::SSL, callback: Server);
    fn SSL_use_psk_identity_hint(ssl: *mut ffi::SSL, hint: *const c_char) -> i32;
}

pub(super) fn enable(ctx: &Ctx, ssl: &SslRef, hint: Option<String>) -> Result<()> {
    unsafe {
        if ssl.is_server() {
            if let Some(hint) = hint {
                let hint = CString::new(hint).map_err(|_| {
                    rquickjs::Exception::throw_type(ctx, "Invalid PSK identity hint")
                })?;
                if SSL_use_psk_identity_hint(ssl.as_ptr(), hint.as_ptr()) != 1 {
                    return Err(ssl_error(ctx, &openssl::error::ErrorStack::get()));
                }
            }
            SSL_set_psk_server_callback(ssl.as_ptr(), server);
        } else {
            SSL_set_psk_client_callback(ssl.as_ptr(), client);
        }
    }
    Ok(())
}

struct Handler<'a> {
    ssl: *mut ffi::SSL,
    ticket: &'a dyn Fn(&[u8], &[u8], bool) -> Option<Ticket>,
    call: &'a dyn Fn(Option<&str>, &mut [u8], &mut [u8]) -> usize,
}
thread_local! {
    static ACTIVE: Cell<*const Handler<'static>> = const { Cell::new(ptr::null()) };
}
struct Restore(*const Handler<'static>);
impl Drop for Restore {
    fn drop(&mut self) {
        ACTIVE.set(self.0);
    }
}

pub(super) fn during<'js, T>(
    ctx: &Ctx<'js>,
    ssl: *mut ffi::SSL,
    callback: Option<Function<'js>>,
    ticket_callback: Option<Function<'js>>,
    run: impl FnOnce() -> T,
) -> Result<T> {
    if callback.is_none() && ticket_callback.is_none() {
        return Ok(run());
    }
    let error = Cell::new(None);
    let invoke = |hint: Option<&str>, id: &mut [u8], key: &mut [u8]| -> Result<usize> {
        let Some(callback) = &callback else {
            return Ok(0);
        };
        let Some(credentials) = callback.call::<_, Option<Object>>((hint, id.len(), key.len()))?
        else {
            return Ok(0);
        };
        if !id.is_empty() {
            let identity: String = credentials.get("identity")?;
            if identity.len() >= id.len() || identity.contains('\0') {
                return Ok(0);
            }
            id[..identity.len()].copy_from_slice(identity.as_bytes());
            id[identity.len()] = 0;
        }
        let psk: TypedArray<u8> = credentials.get("psk")?;
        let data = bytes(ctx, &psk)?;
        if data.len() > key.len() {
            return Ok(0);
        }
        key[..data.len()].copy_from_slice(data);
        Ok(data.len())
    };
    let handler = Handler {
        ssl,
        ticket: &|name, iv, encrypt| {
            let callback = ticket_callback.as_ref()?;
            match tickets::invoke(ctx, callback, name, iv, encrypt) {
                Ok(ticket) => Some(ticket),
                Err(e) => {
                    error.set(Some(e));
                    None
                }
            }
        },
        call: &|hint, id, key| match invoke(hint, id, key) {
            Ok(n) => n,
            Err(e) => {
                error.set(Some(e));
                0
            }
        },
    };
    // OpenSSL calls back synchronously. Restore the outer scope on reentry or unwind.
    let _restore = Restore(ACTIVE.replace(ptr::from_ref(&handler).cast()));
    let result = run();
    match error.take() {
        Some(e) => Err(e),
        None => Ok(result),
    }
}

pub(super) fn ticket(ssl: *mut ffi::SSL, name: &[u8], iv: &[u8], encrypt: bool) -> Option<Ticket> {
    let handler = unsafe { ACTIVE.get().as_ref() }?;
    if handler.ssl != ssl {
        return None;
    }
    (handler.ticket)(name, iv, encrypt)
}
unsafe extern "C" fn server(
    ssl: *mut ffi::SSL,
    identity: *const c_char,
    key: *mut u8,
    len: c_uint,
) -> c_uint {
    unsafe { client(ssl, identity, ptr::null_mut(), 0, key, len) }
}
unsafe extern "C" fn client(
    ssl: *mut ffi::SSL,
    hint: *const c_char,
    id: *mut c_char,
    capacity: c_uint,
    key: *mut u8,
    len: c_uint,
) -> c_uint {
    // The active stack frame is pinned by the synchronous handshake on this thread.
    let Some(handler) = (unsafe { ACTIVE.get().as_ref() }) else {
        return 0;
    };
    if handler.ssl != ssl {
        return 0;
    }
    let hint = if hint.is_null() {
        None
    } else {
        let Ok(value) = unsafe { CStr::from_ptr(hint) }.to_str() else {
            return 0;
        };
        Some(value)
    };
    let id = if id.is_null() {
        &mut [][..]
    } else {
        unsafe { std::slice::from_raw_parts_mut(id.cast(), capacity as usize) }
    };
    let key = unsafe { std::slice::from_raw_parts_mut(key, len as usize) };
    (handler.call)(hint, id, key) as c_uint
}
