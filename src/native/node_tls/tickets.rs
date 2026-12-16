use foreign_types::ForeignType;
use openssl::ssl::SslContext;
use openssl_sys as ffi;
use rquickjs::{Array, Ctx, Exception, Function, Result, TypedArray};
use std::ffi::{c_char, c_int};
use std::ptr;

use super::{psk, ssl_error, wire::bytes};

type TicketCallback = unsafe extern "C" fn(
    *mut ffi::SSL,
    *mut u8,
    *mut u8,
    *mut ffi::EVP_CIPHER_CTX,
    *mut ffi::EVP_MAC_CTX,
    c_int,
) -> c_int;
unsafe extern "C" {
    fn SSL_CTX_set_tlsext_ticket_key_evp_cb(
        context: *mut ffi::SSL_CTX,
        callback: TicketCallback,
    ) -> c_int;
    fn OSSL_PARAM_construct_utf8_string(
        name: *const c_char,
        text: *mut c_char,
        size: usize,
    ) -> ffi::OSSL_PARAM;
}

pub(super) fn enable(ctx: &Ctx, context: &SslContext) -> Result<()> {
    if unsafe { SSL_CTX_set_tlsext_ticket_key_evp_cb(context.as_ptr(), ticket) } != 1 {
        return Err(ssl_error(ctx, &openssl::error::ErrorStack::get()));
    }
    Ok(())
}

pub(super) struct Ticket {
    pub status: i32,
    pub name: [u8; 16],
    pub iv: [u8; 16],
    pub mac: Vec<u8>,
    pub key: [u8; 16],
}

pub(super) fn invoke<'js>(
    ctx: &Ctx<'js>,
    callback: &Function<'js>,
    name: &[u8],
    iv: &[u8],
    encrypt: bool,
) -> Result<Ticket> {
    let result: Array = callback.call((
        TypedArray::new_copy(ctx.clone(), name)?,
        TypedArray::new_copy(ctx.clone(), iv)?,
        encrypt,
    ))?;
    let status: i32 = result.get(0)?;
    let mut value = Ticket {
        status,
        name: [0; 16],
        iv: [0; 16],
        mac: Vec::new(),
        key: [0; 16],
    };
    if status <= 0 {
        return Ok(value);
    }
    let fixed = |i| -> Result<[u8; 16]> {
        let data: TypedArray<u8> = result.get(i)?;
        bytes(ctx, &data)?
            .try_into()
            .map_err(|_| Exception::throw_type(ctx, "Expected 16 ticket key bytes"))
    };
    let mac: TypedArray<u8> = result.get(1)?;
    value.mac = bytes(ctx, &mac)?.to_vec();
    value.key = fixed(2)?;
    if encrypt {
        value.name = fixed(3)?;
        value.iv = fixed(4)?;
    }
    Ok(value)
}

unsafe extern "C" fn ticket(
    ssl: *mut ffi::SSL,
    name: *mut u8,
    iv: *mut u8,
    cipher: *mut ffi::EVP_CIPHER_CTX,
    mac: *mut ffi::EVP_MAC_CTX,
    encrypt: c_int,
) -> c_int {
    // OpenSSL leaves the output buffers uninitialized when issuing a ticket.
    let (input_name, input_iv) = if encrypt != 0 {
        (&[0u8; 16][..], &[0u8; 16][..])
    } else {
        unsafe {
            (
                std::slice::from_raw_parts(name, 16),
                std::slice::from_raw_parts(iv, 16),
            )
        }
    };
    let Some(value) = psk::ticket(ssl, input_name, input_iv, encrypt != 0) else {
        return -1;
    };
    if value.status <= 0 {
        return value.status;
    }
    unsafe {
        if encrypt != 0 {
            ptr::copy_nonoverlapping(value.name.as_ptr(), name, 16);
            ptr::copy_nonoverlapping(value.iv.as_ptr(), iv, 16);
        }
        let mut digest = *b"SHA256\0";
        let params = [
            OSSL_PARAM_construct_utf8_string(c"digest".as_ptr(), digest.as_mut_ptr().cast(), 0),
            ffi::OSSL_PARAM_construct_end(),
        ];
        if ffi::EVP_CipherInit_ex(
            cipher,
            ffi::EVP_aes_128_cbc(),
            ptr::null_mut(),
            value.key.as_ptr(),
            iv,
            encrypt,
        ) != 1
            || ffi::EVP_MAC_init(mac, value.mac.as_ptr(), value.mac.len(), params.as_ptr()) != 1
        {
            return -1;
        }
    }
    value.status
}
