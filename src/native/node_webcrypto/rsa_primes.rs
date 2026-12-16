use super::{
    crypto_error,
    keys::{bytes, failure},
};
use foreign_types::{ForeignType, ForeignTypeRef};
use openssl::{
    bn::{BigNum, BigNumRef},
    pkey::Private,
    rsa::RsaRef,
};
use openssl_sys::{BIGNUM, RSA};
use rquickjs::{Array, Ctx, Object, Result, TypedArray};
use std::{ffi::c_int, ptr};
unsafe extern "C" {
    fn RSA_get_multi_prime_extra_count(key: *const RSA) -> c_int;
    fn RSA_get0_multi_prime_factors(key: *const RSA, primes: *mut *const BIGNUM) -> c_int;
    fn RSA_get0_multi_prime_crt_params(
        key: *const RSA,
        exps: *mut *const BIGNUM,
        coeffs: *mut *const BIGNUM,
    ) -> c_int;
    fn RSA_set0_multi_prime_params(
        key: *mut RSA,
        primes: *mut *mut BIGNUM,
        exps: *mut *mut BIGNUM,
        coeffs: *mut *mut BIGNUM,
        count: c_int,
    ) -> c_int;
}
fn invalid(ctx: &Ctx) -> rquickjs::Error {
    crypto_error(ctx, "ERR_CRYPTO_INVALID_JWK", "Invalid JWK RSA key")
}
pub(super) fn export<'js>(ctx: &Ctx<'js>, rsa: &RsaRef<Private>, obj: &Object<'js>) -> Result<()> {
    let key = rsa.as_ptr();
    let count = unsafe { RSA_get_multi_prime_extra_count(key) };
    if count <= 0 {
        return Ok(());
    }
    let n = count as usize;
    let mut primes = vec![ptr::null(); n];
    let mut exps = vec![ptr::null(); n];
    let mut coeffs = vec![ptr::null(); n];
    // The RSA key retains ownership of all three arrays of numbers.
    unsafe {
        if RSA_get0_multi_prime_factors(key, primes.as_mut_ptr()) != 1
            || RSA_get0_multi_prime_crt_params(key, exps.as_mut_ptr(), coeffs.as_mut_ptr()) != 1
        {
            return Err(invalid(ctx));
        }
    }
    let others = Array::new(ctx.clone())?;
    for i in 0..n {
        let row = Object::new(ctx.clone())?;
        for (label, bn) in [("r", primes[i]), ("d", exps[i]), ("t", coeffs[i])] {
            if bn.is_null() {
                return Err(invalid(ctx));
            }
            let value = unsafe { BigNumRef::from_ptr(bn.cast_mut()) }.to_vec();
            row.set(label, TypedArray::new(ctx.clone(), value)?)?;
        }
        others.set(i, row)?;
    }
    obj.set("oth", others)
}
pub(super) fn import<'js>(
    ctx: &Ctx<'js>,
    rsa: &mut RsaRef<Private>,
    others: Array<'js>,
) -> Result<()> {
    let count = others.len();
    if count == 0 || count > i32::MAX as usize {
        return Err(invalid(ctx));
    }
    let mut numbers = Vec::with_capacity(count * 3);
    for field in ["r", "d", "t"] {
        for row in others.iter::<Object>() {
            let value: TypedArray<u8> = row?.get(field)?;
            numbers.push(BigNum::from_slice(bytes(ctx, &value)?).map_err(|e| failure(ctx, e))?);
        }
    }
    let mut raw = numbers.iter().map(|bn| bn.as_ptr()).collect::<Vec<_>>();
    let p = raw.as_mut_ptr();
    // set0 takes the numbers only on success; retain the Vec allocation locally.
    if unsafe {
        RSA_set0_multi_prime_params(
            rsa.as_ptr(),
            p,
            p.add(count),
            p.add(count * 2),
            count as i32,
        )
    } != 1
    {
        return Err(invalid(ctx));
    }
    for bn in numbers {
        std::mem::forget(bn);
    }
    Ok(())
}
