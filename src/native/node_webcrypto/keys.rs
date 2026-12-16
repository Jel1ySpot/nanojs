use super::{crypto_error, provider};
use openssl::{
    bn::BigNumContext,
    ec::PointConversionForm,
    error::ErrorStack,
    pkey::{HasPublic, Id, PKey, PKeyRef, Private, Public},
};
use rquickjs::function::Opt;
use rquickjs::{
    class::{Trace, Tracer},
    Class, Ctx, JsLifetime, Object, Result, TypedArray,
};

pub(super) fn failure(ctx: &Ctx, stack: ErrorStack) -> rquickjs::Error {
    let Some(cause) = stack.errors().first() else {
        return crypto_error(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Key operation failed");
    };
    let reason = cause.reason().unwrap_or("unknown");
    let library = cause.library().unwrap_or("unknown");
    let code = match reason {
        "unsupported" if library == "DECODER routines" => "ERR_OSSL_UNSUPPORTED".to_owned(),
        "unsupported" => "ERR_OSSL_EVP_UNSUPPORTED".to_owned(),
        "oaep decoding error" => "ERR_OSSL_RSA_OAEP_DECODING_ERROR".to_owned(),
        _ if library == "asn1 encoding routines" => {
            format!("ERR_OSSL_ASN1_{}", reason.replace(' ', "_").to_uppercase())
        }
        "digest too big for rsa key" => "ERR_OSSL_RSA_DIGEST_TOO_BIG_FOR_RSA_KEY".to_owned(),
        "operation not supported for this keytype" => {
            "ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE".to_owned()
        }
        "bad decrypt" => "ERR_OSSL_BAD_DECRYPT".to_owned(),
        _ => format!("ERR_OSSL_{}", reason.replace(' ', "_").to_uppercase()),
    };
    let message = format!("error:{:08X}:{library}::{reason}", cause.code());
    let ex = match rquickjs::Exception::from_message(ctx.clone(), &message) {
        Ok(e) => e,
        Err(e) => return e,
    };
    let obj = ex.as_object();
    if let Err(err) = obj.remove("message").and_then(|_| {
        obj.prop(
            "message",
            rquickjs::object::Property::from(message)
                .writable()
                .configurable(),
        )
    }) {
        return err;
    }
    if let Err(e) = obj
        .set("code", code)
        .and_then(|_| obj.set("reason", reason))
        .and_then(|_| obj.set("library", library))
    {
        return e;
    }
    ex.throw()
}
pub(super) fn bytes<'a>(ctx: &Ctx, v: &'a TypedArray<u8>) -> Result<&'a [u8]> {
    // The caller must finish reading before invoking any JS.
    unsafe { v.as_bytes() }
        .ok_or_else(|| crypto_error(ctx, "ERR_INVALID_ARG_TYPE", "The buffer was detached"))
}
pub(super) fn output<'js>(
    ctx: Ctx<'js>,
    data: std::result::Result<Vec<u8>, ErrorStack>,
) -> Result<TypedArray<'js, u8>> {
    let data = data.map_err(|e| failure(&ctx, e))?;
    TypedArray::new(ctx, data)
}
#[rquickjs::class]
pub(super) struct PrivateKey {
    pub key: PKey<Private>,
}
#[rquickjs::class]
pub(super) struct PublicKey {
    pub key: PKey<Public>,
}
macro_rules! native_key {
    ($kind:ty) => {
        impl<'js> Trace<'js> for $kind {
            fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
        }
        unsafe impl<'js> JsLifetime<'js> for $kind {
            type Changed<'to> = Self;
        }
    };
}
native_key!(PrivateKey);
native_key!(PublicKey);
fn kind(id: Id) -> &'static str {
    match id {
        Id::RSA => "rsa",
        Id::RSA_PSS => "rsa-pss",
        Id::EC => "ec",
        Id::ED25519 => "ed25519",
        Id::ED448 => "ed448",
        Id::X25519 => "x25519",
        Id::X448 => "x448",
        Id::DH | Id::DHX => "dh",
        Id::DSA => "dsa",
        _ => "unknown",
    }
}
fn details<'js, T: HasPublic>(ctx: Ctx<'js>, key: &PKeyRef<T>) -> Result<Object<'js>> {
    let out = Object::new(ctx.clone())?;
    let algorithm = kind(key.id());
    let custom;
    let name = if algorithm == "unknown" {
        custom = provider::name(key);
        if custom == "sm2" {
            "ec"
        } else if provider::is_pq(&custom) {
            custom.as_str()
        } else {
            algorithm
        }
    } else {
        algorithm
    };
    if name == "unknown" {
        return Err(crypto_error(
            &ctx,
            "ERR_CRYPTO_INVALID_KEYTYPE",
            "Unsupported asymmetric key type",
        ));
    }
    out.set("kind", name)?;
    match key.id() {
        _ if algorithm == "unknown" && name == "ec" => out.set("namedCurve", "SM2")?,
        Id::EC => {
            let key = key.ec_key().map_err(|e| failure(&ctx, e))?;
            let nid = key
                .group()
                .curve_name()
                .ok_or_else(|| crypto_error(&ctx, "ERR_CRYPTO_INVALID_CURVE", "Unknown curve"))?;
            out.set(
                "namedCurve",
                nid.short_name().map_err(|e| failure(&ctx, e))?,
            )?;
        }
        Id::RSA | Id::RSA_PSS => {
            if key.id() == Id::RSA_PSS {
                provider::pss_details(key, &out)?;
            }
            let rsa = key.rsa().map_err(|e| failure(&ctx, e))?;
            out.set("modulusLength", key.bits())?;
            out.set(
                "publicExponent",
                rsa.e()
                    .to_dec_str()
                    .map_err(|e| failure(&ctx, e))?
                    .to_string(),
            )?;
        }
        Id::DSA => {
            let dsa = key.dsa().map_err(|e| failure(&ctx, e))?;
            out.set("modulusLength", key.bits())?;
            out.set("divisorLength", dsa.q().num_bits())?;
        }
        _ => {}
    }
    Ok(out)
}
fn raw<T: HasPublic>(key: &PKeyRef<T>) -> std::result::Result<Vec<u8>, ErrorStack> {
    if key.id() == Id::EC {
        let ec = key.ec_key()?;
        let mut ctx = BigNumContext::new()?;
        ec.public_key()
            .to_bytes(ec.group(), PointConversionForm::UNCOMPRESSED, &mut ctx)
    } else {
        key.raw_public_key()
    }
}
fn jwk<'js, T: HasPublic>(
    ctx: &Ctx<'js>,
    key: &PKeyRef<T>,
    private: Option<&PKeyRef<Private>>,
) -> Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    let set = |name: &str, data: Vec<u8>| obj.set(name, TypedArray::new(ctx.clone(), data)?);
    let err = |e| failure(ctx, e);
    match key.id() {
        Id::RSA => {
            obj.set("kty", "RSA")?;
            let rsa = key.rsa().map_err(err)?;
            set("n", rsa.n().to_vec())?;
            set("e", rsa.e().to_vec())?;
            if let Some(privkey) = private {
                let rsa = privkey.rsa().map_err(err)?;
                set("d", rsa.d().to_vec())?;
                super::rsa_primes::export(ctx, &rsa, &obj)?;
                for (name, part) in [
                    ("p", rsa.p()),
                    ("q", rsa.q()),
                    ("dp", rsa.dmp1()),
                    ("dq", rsa.dmq1()),
                    ("qi", rsa.iqmp()),
                ] {
                    let part = part.ok_or_else(|| {
                        crypto_error(
                            ctx,
                            "ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE",
                            "Incomplete RSA key",
                        )
                    })?;
                    set(name, part.to_vec())?;
                }
            }
        }
        Id::EC => {
            let point = raw(key).map_err(err)?;
            let length = (point.len() - 1) / 2;
            let nid = key
                .ec_key()
                .map_err(err)?
                .group()
                .curve_name()
                .ok_or_else(|| crypto_error(ctx, "ERR_CRYPTO_INVALID_CURVE", "Unknown curve"))?;
            let curve = match nid {
                openssl::nid::Nid::X9_62_PRIME256V1 => "P-256",
                openssl::nid::Nid::SECP384R1 => "P-384",
                openssl::nid::Nid::SECP521R1 => "P-521",
                _ => nid.short_name().map_err(err)?,
            };
            obj.set("kty", "EC")?;
            obj.set("crv", curve)?;
            set("x", point[1..1 + length].to_vec())?;
            set("y", point[1 + length..].to_vec())?;
            if let Some(privkey) = private {
                set(
                    "d",
                    privkey
                        .ec_key()
                        .map_err(err)?
                        .private_key()
                        .to_vec_padded(length as i32)
                        .map_err(err)?,
                )?;
            }
        }
        Id::ED25519 | Id::ED448 | Id::X25519 | Id::X448 => {
            obj.set("kty", "OKP")?;
            obj.set(
                "crv",
                match key.id() {
                    Id::ED25519 => "Ed25519",
                    Id::ED448 => "Ed448",
                    Id::X25519 => "X25519",
                    _ => "X448",
                },
            )?;
            set("x", raw(key).map_err(err)?)?;
            if let Some(k) = private {
                set("d", k.raw_private_key().map_err(err)?)?;
            }
        }
        _ if provider::is_pq(&provider::name(key)) => {
            let name = provider::name(key);
            let mut alg = name.to_ascii_uppercase();
            if name.starts_with("slh-") {
                alg[name.len() - 1..].make_ascii_lowercase();
            }
            obj.set("kty", "AKP")?;
            obj.set("alg", alg)?;
            set("pub", raw(key).map_err(err)?)?;
            if let Some(k) = private {
                let data = if name.starts_with("ml-") {
                    provider::seed(k).map_err(|_| {
                        crypto_error(
                            ctx,
                            "ERR_CRYPTO_OPERATION_FAILED",
                            "key does not have an available seed",
                        )
                    })?
                } else {
                    k.raw_private_key().map_err(err)?
                };
                set("priv", data)?;
            }
        }
        _ => {
            return Err(crypto_error(
                ctx,
                "ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE",
                "Unsupported JWK Key Type.",
            ))
        }
    }
    Ok(obj)
}
#[rquickjs::methods]
impl PrivateKey {
    fn details<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        details(ctx, &self.key)
    }
    fn jwk<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        jwk(&ctx, &self.key, Some(&self.key))
    }
    #[qjs(rename = "exportPkcs8")]
    fn pkcs8<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        output(ctx, self.key.private_key_to_pkcs8())
    }
    #[qjs(rename = "exportRaw")]
    fn raw_private<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        if self.key.id() == Id::EC {
            let data = self.key.ec_key().and_then(|ec| {
                ec.private_key()
                    .to_vec_padded(self.key.bits().div_ceil(8) as i32)
            });
            return output(ctx, data);
        }
        output(ctx, self.key.raw_private_key())
    }
    fn seed<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let seed = provider::seed(&self.key).map_err(|_| {
            crypto_error(
                &ctx,
                "ERR_CRYPTO_OPERATION_FAILED",
                "key does not have an available seed",
            )
        })?;
        TypedArray::new(ctx, seed)
    }
    fn decapsulate<'js>(
        &self,
        ctx: Ctx<'js>,
        data: TypedArray<'js, u8>,
    ) -> Result<TypedArray<'js, u8>> {
        let data = bytes(&ctx, &data)?;
        provider::decapsulate(ctx, &self.key, data)
    }
    fn encode<'js>(
        &self,
        ctx: Ctx<'js>,
        format: String,
        kind: String,
        cipher: Option<String>,
        pass: Option<TypedArray<'js, u8>>,
    ) -> Result<TypedArray<'js, u8>> {
        super::key_io::encode(ctx, &self.key, &format, &kind, cipher, pass)
    }
    fn sign<'js>(
        &self,
        ctx: Ctx<'js>,
        algorithm: Option<String>,
        data: TypedArray<'js, u8>,
        encoding: String,
        padding: Opt<Option<i32>>,
        salt: Opt<Option<i32>>,
        context: Opt<Option<TypedArray<'js, u8>>>,
        stream: Opt<bool>,
    ) -> Result<TypedArray<'js, u8>> {
        let data = bytes(&ctx, &data)?;
        let signature = super::signatures::sign(
            &ctx,
            &self.key,
            algorithm.as_deref(),
            data,
            &encoding,
            padding.0.flatten(),
            salt.0.flatten(),
            context
                .0
                .flatten()
                .as_ref()
                .map(|v| bytes(&ctx, v))
                .transpose()?,
            stream.0.unwrap_or(false),
        )?;
        TypedArray::new(ctx, signature)
    }
    fn matches<'js>(&self, peer: Class<'js, PublicKey>) -> Result<bool> {
        Ok(self.key.public_eq(&peer.try_borrow()?.key))
    }
    fn derive<'js>(
        &self,
        ctx: Ctx<'js>,
        peer: Class<'js, PublicKey>,
    ) -> Result<TypedArray<'js, u8>> {
        let peer = peer.try_borrow()?;
        let mut deriver = openssl::derive::Deriver::new(&self.key).map_err(|e| failure(&ctx, e))?;
        deriver.set_peer(&peer.key).map_err(|e| failure(&ctx, e))?;
        let mut secret = deriver.derive_to_vec().map_err(|e| failure(&ctx, e))?;
        if self.key.id() == Id::DH && secret.len() < self.key.size() {
            let len = secret.len();
            let pad = self.key.size() - len;
            secret.resize(self.key.size(), 0);
            secret.copy_within(..len, pad);
            secret[..pad].fill(0);
        }
        TypedArray::new(ctx, secret)
    }
    fn decrypt<'js>(
        &self,
        ctx: Ctx<'js>,
        data: TypedArray<'js, u8>,
        padding: i32,
        hash: String,
        mgf: String,
        label: TypedArray<'js, u8>,
    ) -> Result<TypedArray<'js, u8>> {
        let result = super::signatures::decrypt(
            &self.key,
            bytes(&ctx, &data)?,
            padding,
            &hash,
            &mgf,
            bytes(&ctx, &label)?,
        );
        output(ctx, result)
    }
}
#[rquickjs::methods]
impl PublicKey {
    fn details<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        details(ctx, &self.key)
    }
    fn jwk<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        jwk(&ctx, &self.key, None)
    }
    #[qjs(rename = "exportSpki")]
    fn spki<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        output(ctx, self.key.public_key_to_der())
    }
    #[qjs(rename = "exportPkcs1")]
    fn pkcs1<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        output(
            ctx,
            self.key.rsa().and_then(|rsa| rsa.public_key_to_der_pkcs1()),
        )
    }
    #[qjs(rename = "exportRaw")]
    fn export_raw<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        output(ctx, raw(&self.key))
    }
    fn encapsulate<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        provider::encapsulate(ctx, &self.key)
    }
    fn compressed<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let result = self.key.ec_key().and_then(|ec| {
            let mut bn = BigNumContext::new()?;
            ec.public_key()
                .to_bytes(ec.group(), PointConversionForm::COMPRESSED, &mut bn)
        });
        output(ctx, result)
    }
    fn verify<'js>(
        &self,
        ctx: Ctx<'js>,
        algorithm: Option<String>,
        data: TypedArray<'js, u8>,
        signature: TypedArray<'js, u8>,
        encoding: String,
        padding: Opt<Option<i32>>,
        salt: Opt<Option<i32>>,
        context: Opt<Option<TypedArray<'js, u8>>>,
        stream: Opt<bool>,
    ) -> Result<bool> {
        super::signatures::verify(
            &ctx,
            &self.key,
            algorithm.as_deref(),
            bytes(&ctx, &data)?,
            bytes(&ctx, &signature)?,
            &encoding,
            padding.0.flatten(),
            salt.0.flatten(),
            context
                .0
                .flatten()
                .as_ref()
                .map(|v| bytes(&ctx, v))
                .transpose()?,
            stream.0.unwrap_or(false),
        )
    }
    fn encrypt<'js>(
        &self,
        ctx: Ctx<'js>,
        data: TypedArray<'js, u8>,
        padding: i32,
        hash: String,
        mgf: String,
        label: TypedArray<'js, u8>,
    ) -> Result<TypedArray<'js, u8>> {
        let result = super::signatures::encrypt(
            &self.key,
            bytes(&ctx, &data)?,
            padding,
            &hash,
            &mgf,
            bytes(&ctx, &label)?,
        );
        output(ctx, result)
    }
}
