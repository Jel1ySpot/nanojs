use super::provider;
use super::{
    crypto_error,
    keys::{bytes, failure, output, PrivateKey, PublicKey},
};
use openssl::{
    bn::{BigNum, BigNumContext},
    ec::{Asn1Flag, EcGroup, EcKey, EcPoint},
    error::ErrorStack,
    nid::Nid,
    pkey::{Id, PKey, PKeyRef, Private, Public},
    pkey_ctx::PkeyCtx,
    rsa::Rsa,
    symm::Cipher,
};
use rquickjs::{function::Opt, Class, Ctx, Object, Result, TypedArray};

fn curve(name: &str) -> Option<Nid> {
    match name {
        "p256" | "P-256" | "prime256v1" | "secp256r1" => Some(Nid::X9_62_PRIME256V1),
        "p384" | "P-384" | "secp384r1" => Some(Nid::SECP384R1),
        "p521" | "P-521" | "secp521r1" => Some(Nid::SECP521R1),
        "secp256k1" => Some(Nid::SECP256K1),
        "secp224r1" => Some(Nid::SECP224R1),
        _ => None,
    }
}
fn raw_id(kind: &str) -> Option<Id> {
    match kind {
        "ed25519" => Some(Id::ED25519),
        "ed448" => Some(Id::ED448),
        "x25519" => Some(Id::X25519),
        "x448" => Some(Id::X448),
        _ => None,
    }
}
fn private<'js>(
    ctx: Ctx<'js>,
    key: std::result::Result<PKey<Private>, ErrorStack>,
) -> Result<Class<'js, PrivateKey>> {
    let key = key.map_err(|e| failure(&ctx, e))?;
    Class::instance(ctx, PrivateKey { key })
}
fn public<'js>(
    ctx: Ctx<'js>,
    key: std::result::Result<PKey<Public>, ErrorStack>,
) -> Result<Class<'js, PublicKey>> {
    let key = key.map_err(|e| failure(&ctx, e))?;
    Class::instance(ctx, PublicKey { key })
}
struct Generate {
    kind: String,
    bits: u32,
    exponent: u32,
    explicit: bool,
    prime: Option<Vec<u8>>,
    generator: u32,
    hash: Option<String>,
    mgf: Option<String>,
    salt: Option<i32>,
}
impl Generate {
    fn parse(ctx: &Ctx, kind: String, options: Opt<Object>) -> Result<Self> {
        let mut params = Self {
            kind,
            bits: 0,
            exponent: 65537,
            explicit: false,
            prime: None,
            generator: 2,
            hash: None,
            mgf: None,
            salt: None,
        };
        if let Some(opts) = options.0 {
            params.bits = opts
                .get::<_, Option<u32>>(if params.kind == "dh" {
                    "primeLength"
                } else {
                    "modulusLength"
                })?
                .unwrap_or(0);
            if params.kind == "rsa" || params.kind == "rsa-pss" {
                params.exponent = opts
                    .get::<_, Option<u32>>("publicExponent")?
                    .unwrap_or(65537);
            }
            if params.kind == "dh" {
                params.prime = opts
                    .get::<_, Option<TypedArray<u8>>>("prime")?
                    .as_ref()
                    .map(super::super::copy_typed_bytes);
                params.generator = opts.get::<_, Option<u32>>("generator")?.unwrap_or(2);
            }
            if params.kind == "rsa-pss" {
                params.hash = opts.get("hashAlgorithm")?;
                params.mgf = opts.get("mgf1HashAlgorithm")?;
                params.salt = opts.get("saltLength")?;
            }
            params.explicit =
                opts.get::<_, Option<String>>("paramEncoding")?.as_deref() == Some("explicit");
        }
        if curve(&params.kind).is_none()
            && raw_id(&params.kind).is_none()
            && !provider::is_pq(&params.kind)
            && !matches!(params.kind.as_str(), "rsa" | "rsa-pss" | "dsa" | "dh")
        {
            return Err(crypto_error(
                ctx,
                "ERR_CRYPTO_INVALID_CURVE",
                "Invalid named curve",
            ));
        }
        Ok(params)
    }
    fn run(self) -> std::result::Result<PKey<Private>, ErrorStack> {
        match self.kind.as_str() {
            "rsa" | "rsa-pss" => {
                let mut ctx = PkeyCtx::new_id(if self.kind == "rsa" {
                    Id::RSA
                } else {
                    Id::RSA_PSS
                })?;
                ctx.keygen_init()?;
                ctx.set_rsa_keygen_bits(self.bits)?;
                let exponent = BigNum::from_u32(self.exponent)?;
                ctx.set_rsa_keygen_pubexp(&exponent)?;
                if self.kind == "rsa-pss" {
                    provider::configure_pss(
                        &ctx,
                        self.hash.as_deref(),
                        self.mgf.as_deref(),
                        self.salt,
                    )?;
                }
                ctx.keygen()
            }
            name if provider::is_pq(name) => provider::generate(name),
            "dh" => {
                use openssl::dh::Dh;
                let dh = if let Some(prime) = self.prime {
                    Dh::from_pqg(
                        BigNum::from_slice(&prime)?,
                        None,
                        BigNum::from_u32(self.generator)?,
                    )?
                } else {
                    Dh::generate_params(self.bits, self.generator)?
                };
                PKey::from_dh(dh.generate_key()?)
            }
            "dsa" => PKey::from_dsa(openssl::dsa::Dsa::generate(self.bits)?),
            "x25519" => PKey::generate_x25519(),
            "x448" => PKey::generate_x448(),
            "ed25519" => PKey::generate_ed25519(),
            "ed448" => PKey::generate_ed448(),
            _ => {
                let mut group =
                    EcGroup::from_curve_name(curve(&self.kind).expect("validated curve"))?;
                if self.explicit {
                    group.set_asn1_flag(Asn1Flag::EXPLICIT_CURVE);
                }
                PKey::from_ec_key(EcKey::generate(&group)?)
            }
        }
    }
}
#[rquickjs::function]
fn generate<'js>(
    ctx: Ctx<'js>,
    kind: String,
    options: Opt<Object<'js>>,
) -> Result<Class<'js, PrivateKey>> {
    let params = Generate::parse(&ctx, kind, options)?;
    private(ctx, params.run())
}
#[cfg(feature = "async-io")]
#[rquickjs::function]
fn generate_async<'js>(
    ctx: Ctx<'js>,
    kind: String,
    options: Opt<Object<'js>>,
) -> Result<rquickjs::Promise<'js>> {
    use crate::engine::event_loop::TaskDelivery;
    let params = Generate::parse(&ctx, kind, options)?;
    super::super::promise::spawn_promise(&ctx, true, async move {
        match blocking::unblock(move || params.run()).await {
            Ok(key) => TaskDelivery::resolve(move |ctx| {
                Ok(Class::instance(ctx.clone(), PrivateKey { key })?.into_value())
            }),
            Err(error) => TaskDelivery::reject(move |ctx| {
                let ex = rquickjs::Exception::from_message(ctx.clone(), &error.to_string())?;
                ex.as_object().set("code", "ERR_CRYPTO_OPERATION_FAILED")?;
                Ok(ex.into_value())
            }),
        }
    })
}
#[rquickjs::function]
fn from_private<'js>(ctx: Ctx<'js>, key: Class<'js, PrivateKey>) -> Result<Class<'js, PublicKey>> {
    let key = key.try_borrow()?;
    public(
        ctx,
        key.key
            .public_key_to_der()
            .and_then(|der| PKey::public_key_from_der(&der)),
    )
}
#[rquickjs::function]
fn private_der<'js>(ctx: Ctx<'js>, der: TypedArray<'js, u8>) -> Result<Class<'js, PrivateKey>> {
    let key = PKey::private_key_from_der(bytes(&ctx, &der)?).and_then(|key| {
        if key.id() != Id::EC {
            return Ok(key);
        }
        let ec = key.ec_key()?;
        let canonical =
            EcKey::from_private_components(ec.group(), ec.private_key(), ec.public_key())?;
        canonical.check_key()?;
        PKey::from_ec_key(canonical)
    });
    private(ctx, key)
}
#[rquickjs::function]
fn private_encrypted<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
    pass: TypedArray<'js, u8>,
    pem: bool,
) -> Result<Class<'js, PrivateKey>> {
    let input = bytes(&ctx, &der)?;
    let pass = bytes(&ctx, &pass)?;
    let password = |buf: &mut [u8]| {
        if pass.len() > buf.len() {
            return Err(ErrorStack::get());
        }
        buf[..pass.len()].copy_from_slice(pass);
        Ok(pass.len())
    };
    let key = if pem {
        PKey::private_key_from_pem_callback(input, password)
    } else {
        PKey::private_key_from_pkcs8_callback(input, password)
    };
    private(ctx, key)
}
#[rquickjs::function]
fn public_der<'js>(ctx: Ctx<'js>, der: TypedArray<'js, u8>) -> Result<Class<'js, PublicKey>> {
    let key = PKey::public_key_from_der(bytes(&ctx, &der)?).and_then(|key| {
        if key.id() != Id::EC {
            return Ok(key);
        }
        let ec = key.ec_key()?;
        let canonical = EcKey::from_public_key(ec.group(), ec.public_key())?;
        canonical.check_key()?;
        PKey::from_ec_key(canonical)
    });
    public(ctx, key)
}
#[rquickjs::function]
fn certificate_public<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
) -> Result<Class<'js, PublicKey>> {
    let key = openssl::x509::X509::from_der(bytes(&ctx, &der)?).and_then(|cert| cert.public_key());
    public(ctx, key)
}
#[rquickjs::function]
fn public_pkcs1<'js>(ctx: Ctx<'js>, der: TypedArray<'js, u8>) -> Result<Class<'js, PublicKey>> {
    let key = Rsa::public_key_from_der_pkcs1(bytes(&ctx, &der)?).and_then(PKey::from_rsa);
    public(ctx, key)
}
#[rquickjs::function]
fn public_raw<'js>(
    ctx: Ctx<'js>,
    kind: String,
    raw: TypedArray<'js, u8>,
) -> Result<Class<'js, PublicKey>> {
    let raw = bytes(&ctx, &raw)?;
    let key = if provider::is_pq(&kind) {
        provider::raw_public(&kind, raw)
    } else if let Some(id) = raw_id(&kind) {
        PKey::public_key_from_raw_bytes(raw, id)
    } else {
        let nid = curve(&kind)
            .ok_or_else(|| crypto_error(&ctx, "ERR_CRYPTO_INVALID_CURVE", "Invalid named curve"))?;
        (|| {
            let group = EcGroup::from_curve_name(nid)?;
            let mut bn = BigNumContext::new()?;
            let point = EcPoint::from_bytes(&group, raw, &mut bn)?;
            let key = EcKey::from_public_key(&group, &point)?;
            key.check_key()?;
            PKey::from_ec_key(key)
        })()
    };
    public(ctx, key)
}
#[rquickjs::function]
fn private_raw<'js>(
    ctx: Ctx<'js>,
    kind: String,
    raw: TypedArray<'js, u8>,
    point: Option<TypedArray<'js, u8>>,
) -> Result<Class<'js, PrivateKey>> {
    let raw = bytes(&ctx, &raw)?;
    let point = point.as_ref().map(|p| bytes(&ctx, p)).transpose()?;
    let key = if raw_id(&kind).is_some() || provider::is_pq(&kind) {
        let key = match raw_id(&kind) {
            Some(id) => PKey::private_key_from_raw_bytes(raw, id),
            None => provider::raw_private(&kind, raw),
        }
        .map_err(|e| failure(&ctx, e))?;
        if let Some(expected) = point {
            if key.raw_public_key().map_err(|e| failure(&ctx, e))? != expected {
                return Err(crypto_error(&ctx, "ERR_CRYPTO_INVALID_JWK", "Invalid JWK"));
            }
        }
        Ok(key)
    } else {
        let nid = curve(&kind)
            .ok_or_else(|| crypto_error(&ctx, "ERR_CRYPTO_INVALID_CURVE", "Invalid named curve"))?;
        (|| {
            let group = EcGroup::from_curve_name(nid)?;
            let mut bn = BigNumContext::new()?;
            let scalar = BigNum::from_slice(raw)?;
            let point = if let Some(point) = point {
                EcPoint::from_bytes(&group, point, &mut bn)?
            } else {
                let mut p = EcPoint::new(&group)?;
                p.mul_generator2(&group, &scalar, &mut bn)?;
                p
            };
            let key = EcKey::from_private_components(&group, &scalar, &point)?;
            key.check_key()?;
            PKey::from_ec_key(key)
        })()
    };
    private(ctx, key)
}
#[rquickjs::function]
fn rsa_jwk<'js>(ctx: Ctx<'js>, parts: Object<'js>, secret: bool) -> Result<rquickjs::Value<'js>> {
    let part = |name: &str| {
        let value: TypedArray<u8> = parts.get(name)?;
        BigNum::from_slice(bytes(&ctx, &value)?).map_err(|e| failure(&ctx, e))
    };
    let n = part("n")?;
    let e = part("e")?;
    if secret {
        let mut rsa = Rsa::from_private_components(
            n,
            e,
            part("d")?,
            part("p")?,
            part("q")?,
            part("dp")?,
            part("dq")?,
            part("qi")?,
        )
        .map_err(|e| failure(&ctx, e))?;
        if let Some(others) = parts.get::<_, Option<rquickjs::Array>>("oth")? {
            super::rsa_primes::import(&ctx, &mut rsa, others)?;
            if !rsa.check_key().map_err(|e| failure(&ctx, e))? {
                return Err(crypto_error(
                    &ctx,
                    "ERR_CRYPTO_INVALID_JWK",
                    "Invalid JWK RSA key",
                ));
            }
        } else {
            // Node validates the factorization at import, without a primality test.
            let fail = |e| failure(&ctx, e);
            let mut bn = BigNumContext::new().map_err(fail)?;
            let mut modulus = BigNum::new().map_err(fail)?;
            modulus
                .checked_mul(rsa.p().unwrap(), rsa.q().unwrap(), &mut bn)
                .map_err(fail)?;
            if modulus.num_bits() == 0 || modulus.as_ref() != rsa.n() {
                return Err(crypto_error(
                    &ctx,
                    "ERR_CRYPTO_INVALID_JWK",
                    "Invalid JWK RSA key",
                ));
            }
        }
        Ok(private(ctx, PKey::from_rsa(rsa))?.into_value())
    } else {
        Ok(public(
            ctx,
            Rsa::from_public_components(n, e).and_then(PKey::from_rsa),
        )?
        .into_value())
    }
}

pub(super) fn encode<'js>(
    ctx: Ctx<'js>,
    key: &PKeyRef<Private>,
    format: &str,
    kind: &str,
    cipher: Option<String>,
    pass: Option<TypedArray<'js, u8>>,
) -> Result<TypedArray<'js, u8>> {
    let cipher = cipher
        .map(|name| {
            (!name.as_bytes().contains(&0))
                .then(|| openssl::cipher::Cipher::fetch(None, &name, None).ok())
                .flatten()
                .and_then(|c| {
                    (c.nid().as_raw() > 0)
                        .then(|| Cipher::from_nid(c.nid()))
                        .flatten()
                })
                .ok_or_else(|| crypto_error(&ctx, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher"))
        })
        .transpose()?;
    let pass = pass
        .as_ref()
        .map(|p| bytes(&ctx, p))
        .transpose()?
        .unwrap_or_default();
    let pem = format == "pem";
    let encoded = match (kind, pem, cipher) {
        ("pkcs8", true, None) => key.private_key_to_pem_pkcs8(),
        ("pkcs8", true, Some(c)) => key.private_key_to_pem_pkcs8_passphrase(c, pass),
        ("pkcs8", false, None) => key.private_key_to_pkcs8(),
        ("pkcs8", false, Some(c)) => key.private_key_to_pkcs8_passphrase(c, pass),
        ("pkcs1", _, _) if key.id() == Id::RSA => key.rsa().and_then(|rsa| match (pem, cipher) {
            (true, Some(c)) => rsa.private_key_to_pem_passphrase(c, pass),
            (true, None) => rsa.private_key_to_pem(),
            _ => rsa.private_key_to_der(),
        }),
        ("sec1", _, _) if key.id() == Id::EC => key.ec_key().and_then(|ec| match (pem, cipher) {
            (true, Some(c)) => ec.private_key_to_pem_passphrase(c, pass),
            (true, None) => ec.private_key_to_pem(),
            _ => ec.private_key_to_der(),
        }),
        _ => {
            return Err(crypto_error(
                &ctx,
                "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                &format!("Incompatible private key encoding: {kind}"),
            ))
        }
    };
    output(ctx, encoded)
}
pub(super) fn install(bridge: &Object) -> Result<()> {
    bridge.set("generatePrivateKey", js_generate)?;
    #[cfg(feature = "async-io")]
    bridge.set("generatePrivateKeyAsync", js_generate_async)?;
    bridge.set("privateFromEncrypted", js_private_encrypted)?;
    bridge.set("privateFromPkcs8", js_private_der)?;
    bridge.set("privateFromRaw", js_private_raw)?;
    bridge.set("publicFromCertificate", js_certificate_public)?;
    bridge.set("publicFromSpki", js_public_der)?;
    bridge.set("publicFromPkcs1", js_public_pkcs1)?;
    bridge.set("publicFromRaw", js_public_raw)?;
    bridge.set("publicFromPrivate", js_from_private)?;
    bridge.set("rsaFromJwk", js_rsa_jwk)?;
    Ok(())
}
