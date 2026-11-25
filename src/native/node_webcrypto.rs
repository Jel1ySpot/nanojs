//! Native key handling shared by `node:crypto` and the WinterTC WebCrypto
//! facade.
//!
//! Every asymmetric operation is performed by `ring`; this module only parses
//! and frames PKCS#8/PKCS#1/SPKI/SEC1 DER, owns native key handles, and adapts
//! byte arrays to QuickJS values. The JavaScript layers own WebCrypto algorithm
//! normalization, `CryptoKey`/`KeyObject` state, usages, and error names.
//!
//! Supported asymmetric algorithms:
//! - Ed25519 (RFC 8032): generate, import, export, sign, verify.
//! - ECDSA P-256 with SHA-256 and ECDSA P-384 with SHA-384: generate, import,
//!   export, sign, verify. Verification additionally accepts P-256/SHA-384 and
//!   P-384/SHA-256 because `ring` exposes those verification algorithms.
//! - RSA PKCS#1 v1.5 SHA-256/SHA-384/SHA-512 signing and verification for
//!   existing keys in PKCS#8 or PKCS#1 form. `ring` cannot generate RSA keys,
//!   so RSA key generation is intentionally absent.

use ring::{
    agreement,
    rand::SystemRandom,
    signature::{
        self, EcdsaKeyPair, Ed25519KeyPair, KeyPair, RsaKeyPair, ECDSA_P256_SHA256_ASN1,
        ECDSA_P256_SHA256_ASN1_SIGNING, ECDSA_P256_SHA256_FIXED, ECDSA_P256_SHA384_ASN1,
        ECDSA_P384_SHA256_ASN1, ECDSA_P384_SHA384_ASN1, ECDSA_P384_SHA384_ASN1_SIGNING,
        ECDSA_P384_SHA384_FIXED, ED25519, RSA_PKCS1_2048_8192_SHA256, RSA_PKCS1_2048_8192_SHA384,
        RSA_PKCS1_2048_8192_SHA512, RSA_PKCS1_SHA256, RSA_PKCS1_SHA384, RSA_PKCS1_SHA512,
    },
};
use rquickjs::{
    class::{Class, Trace, Tracer},
    Ctx, Object, Result, TypedArray,
};

use super::node_crypto::{crypto_error, Algorithm, CryptoFailure};

const OID_ED25519: &[u8] = &[0x2b, 0x65, 0x70];
const OID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_SECP384R1: &[u8] = &[0x2b, 0x81, 0x04, 0x00, 0x22];
const OID_RSA_ENCRYPTION: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

const SPKI_ED25519_PREFIX: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];
const SPKI_P256_PREFIX: &[u8] = &[
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
    0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];
const SPKI_P384_PREFIX: &[u8] = &[
    0x30, 0x76, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b,
    0x81, 0x04, 0x00, 0x22, 0x03, 0x62, 0x00,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyKind {
    Ed25519,
    EcdsaP256,
    EcdsaP384,
    Rsa,
}

impl KeyKind {
    fn from_kind_name(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "ed25519" => Some(Self::Ed25519),
            "p256" | "prime256v1" | "p-256" => Some(Self::EcdsaP256),
            "p384" | "secp384r1" | "p-384" => Some(Self::EcdsaP384),
            "rsa" => Some(Self::Rsa),
            _ => None,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Ed25519 => "ed25519",
            Self::EcdsaP256 | Self::EcdsaP384 => "ec",
            Self::Rsa => "rsa",
        }
    }

    fn named_curve(self) -> Option<&'static str> {
        match self {
            Self::EcdsaP256 => Some("prime256v1"),
            Self::EcdsaP384 => Some("secp384r1"),
            _ => None,
        }
    }

    fn coordinate_len(self) -> usize {
        match self {
            Self::EcdsaP256 => 32,
            Self::EcdsaP384 => 48,
            _ => 0,
        }
    }

    fn point_len(self) -> usize {
        match self {
            Self::EcdsaP256 => 65,
            Self::EcdsaP384 => 97,
            _ => 0,
        }
    }
}

// ---------------------------------------------------------------------------
// Minimal DER reader/writer
// ---------------------------------------------------------------------------

fn invalid_der(message: &'static str) -> CryptoFailure {
    CryptoFailure::new("ERR_CRYPTO_INVALID_KEYTYPE", message)
}

fn unsupported_key(message: impl Into<String>) -> CryptoFailure {
    CryptoFailure::new("ERR_NANOJS_UNSUPPORTED", message)
}

struct DerReader<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> DerReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, position: 0 }
    }

    fn is_empty(&self) -> bool {
        self.position >= self.data.len()
    }

    fn next(&mut self) -> std::result::Result<(u8, &'a [u8]), CryptoFailure> {
        if self.position >= self.data.len() {
            return Err(invalid_der("Unexpected end of DER input"));
        }
        let tag = self.data[self.position];
        self.position += 1;
        let length = self.read_length()?;
        let end = self
            .position
            .checked_add(length)
            .ok_or_else(|| invalid_der("DER length overflow"))?;
        if end > self.data.len() {
            return Err(invalid_der("Truncated DER value"));
        }
        let value = &self.data[self.position..end];
        self.position = end;
        Ok((tag, value))
    }

    fn expect(&mut self, tag: u8) -> std::result::Result<&'a [u8], CryptoFailure> {
        let (actual, value) = self.next()?;
        if actual != tag {
            return Err(invalid_der("Unexpected DER tag"));
        }
        Ok(value)
    }

    fn read_length(&mut self) -> std::result::Result<usize, CryptoFailure> {
        if self.position >= self.data.len() {
            return Err(invalid_der("Missing DER length"));
        }
        let first = self.data[self.position];
        self.position += 1;
        if first < 0x80 {
            return Ok(first as usize);
        }
        let count = (first & 0x7f) as usize;
        if count == 0 || count > 4 || self.position + count > self.data.len() {
            return Err(invalid_der("Invalid DER length"));
        }
        let mut length = 0usize;
        for _ in 0..count {
            length = (length << 8) | self.data[self.position] as usize;
            self.position += 1;
        }
        Ok(length)
    }
}

fn der_write_length(length: usize, output: &mut Vec<u8>) {
    if length < 0x80 {
        output.push(length as u8);
        return;
    }
    let bytes = length.to_be_bytes();
    let first = bytes
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(bytes.len() - 1);
    let used = &bytes[first..];
    output.push(0x80 | used.len() as u8);
    output.extend_from_slice(used);
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut output = Vec::with_capacity(body.len() + 6);
    output.push(tag);
    der_write_length(body.len(), &mut output);
    output.extend_from_slice(body);
    output
}

fn der_sequence(parts: &[&[u8]]) -> Vec<u8> {
    let mut body = Vec::new();
    for part in parts {
        body.extend_from_slice(part);
    }
    der_tlv(0x30, &body)
}

fn der_oid(oid: &[u8]) -> Vec<u8> {
    der_tlv(0x06, oid)
}

fn der_octet_string(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x04, bytes)
}

fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(bytes.len() + 1);
    body.push(0);
    body.extend_from_slice(bytes);
    der_tlv(0x03, &body)
}

fn strip_leading_zero(bytes: &[u8]) -> &[u8] {
    if bytes.len() > 1 && bytes[0] == 0 {
        &bytes[1..]
    } else {
        bytes
    }
}

fn parse_algorithm_identifier<'a>(
    reader: &mut DerReader<'a>,
) -> std::result::Result<KeyKind, CryptoFailure> {
    let body = reader.expect(0x30)?;
    let mut algorithm = DerReader::new(body);
    let oid = algorithm.expect(0x06)?;
    if oid == OID_ED25519 {
        return Ok(KeyKind::Ed25519);
    }
    if oid == OID_EC_PUBLIC_KEY {
        let curve = algorithm.expect(0x06)?;
        return match curve {
            OID_PRIME256V1 => Ok(KeyKind::EcdsaP256),
            OID_SECP384R1 => Ok(KeyKind::EcdsaP384),
            _ => Err(unsupported_key("Unsupported elliptic curve")),
        };
    }
    if oid == OID_RSA_ENCRYPTION {
        return Ok(KeyKind::Rsa);
    }
    Err(unsupported_key(
        "Unsupported asymmetric key algorithm: only Ed25519, ECDSA P-256/P-384, and RSA are supported",
    ))
}

struct ParsedPkcs8<'a> {
    kind: KeyKind,
    private: &'a [u8],
    public: Option<&'a [u8]>,
}

fn parse_pkcs8(der: &[u8]) -> std::result::Result<ParsedPkcs8<'_>, CryptoFailure> {
    let mut outer = DerReader::new(der);
    let body = outer.expect(0x30)?;
    if !outer.is_empty() {
        return Err(invalid_der("Trailing data after PKCS#8 structure"));
    }
    let mut reader = DerReader::new(body);
    let version = reader.expect(0x02)?;
    if version != [0] && version != [1] {
        return Err(invalid_der("Unsupported PKCS#8 version"));
    }
    let kind = parse_algorithm_identifier(&mut reader)?;
    let private = reader.expect(0x04)?;
    let mut public = None;
    while !reader.is_empty() {
        let (tag, value) = reader.next()?;
        match tag {
            0xa0 => {}
            0x81 => {
                if value.is_empty() || value[0] != 0 {
                    return Err(invalid_der("Invalid PKCS#8 public key bit string"));
                }
                public = Some(&value[1..]);
            }
            0xa1 => {
                let mut inner = DerReader::new(value);
                let bits = inner.expect(0x03)?;
                if bits.is_empty() || bits[0] != 0 {
                    return Err(invalid_der("Invalid PKCS#8 public key bit string"));
                }
                public = Some(&bits[1..]);
            }
            _ => return Err(invalid_der("Unsupported PKCS#8 member")),
        }
    }
    Ok(ParsedPkcs8 {
        kind,
        private,
        public,
    })
}

struct Sec1Info<'a> {
    curve: Option<KeyKind>,
    scalar: &'a [u8],
    public: Option<&'a [u8]>,
}

fn parse_sec1(der: &[u8]) -> std::result::Result<Sec1Info<'_>, CryptoFailure> {
    let mut outer = DerReader::new(der);
    let body = outer.expect(0x30)?;
    if !outer.is_empty() {
        return Err(invalid_der("Trailing data after EC private key structure"));
    }
    let mut reader = DerReader::new(body);
    let version = reader.expect(0x02)?;
    if version != [1] {
        return Err(invalid_der("Unsupported EC private key version"));
    }
    let scalar = reader.expect(0x04)?;
    let mut curve = None;
    let mut public = None;
    while !reader.is_empty() {
        let (tag, value) = reader.next()?;
        match tag {
            0xa0 => {
                let mut inner = DerReader::new(value);
                let oid = inner.expect(0x06)?;
                curve = match oid {
                    OID_PRIME256V1 => Some(KeyKind::EcdsaP256),
                    OID_SECP384R1 => Some(KeyKind::EcdsaP384),
                    _ => return Err(unsupported_key("Unsupported elliptic curve")),
                };
            }
            0xa1 => {
                let mut inner = DerReader::new(value);
                let bits = inner.expect(0x03)?;
                if bits.is_empty() || bits[0] != 0 {
                    return Err(invalid_der("Invalid EC public key bit string"));
                }
                public = Some(&bits[1..]);
            }
            _ => return Err(invalid_der("Unsupported EC private key member")),
        }
    }
    Ok(Sec1Info {
        curve,
        scalar,
        public,
    })
}

struct RsaPrivateInfo<'a> {
    n: &'a [u8],
    e: &'a [u8],
    d: &'a [u8],
    p: &'a [u8],
    q: &'a [u8],
    dp: &'a [u8],
    dq: &'a [u8],
    qi: &'a [u8],
}

fn read_uint<'a>(reader: &mut DerReader<'a>) -> std::result::Result<&'a [u8], CryptoFailure> {
    let value = reader.expect(0x02)?;
    if value.is_empty() || value[0] & 0x80 != 0 {
        return Err(invalid_der("Invalid RSA integer"));
    }
    Ok(strip_leading_zero(value))
}

fn parse_rsa_private(pkcs1: &[u8]) -> std::result::Result<RsaPrivateInfo<'_>, CryptoFailure> {
    let mut outer = DerReader::new(pkcs1);
    let body = outer.expect(0x30)?;
    if !outer.is_empty() {
        return Err(invalid_der("Trailing data after RSA private key structure"));
    }
    let mut reader = DerReader::new(body);
    let version = reader.expect(0x02)?;
    if version != [0] {
        return Err(invalid_der("Unsupported RSA private key version"));
    }
    let n = read_uint(&mut reader)?;
    let e = read_uint(&mut reader)?;
    let d = read_uint(&mut reader)?;
    let p = read_uint(&mut reader)?;
    let q = read_uint(&mut reader)?;
    let dp = read_uint(&mut reader)?;
    let dq = read_uint(&mut reader)?;
    let qi = read_uint(&mut reader)?;
    Ok(RsaPrivateInfo {
        n,
        e,
        d,
        p,
        q,
        dp,
        dq,
        qi,
    })
}

struct RsaPublicInfo<'a> {
    pkcs1: &'a [u8],
    n: &'a [u8],
    e: &'a [u8],
}

fn parse_rsa_public(pkcs1: &[u8]) -> std::result::Result<RsaPublicInfo<'_>, CryptoFailure> {
    let mut outer = DerReader::new(pkcs1);
    let body = outer.expect(0x30)?;
    if !outer.is_empty() {
        return Err(invalid_der("Trailing data after RSA public key structure"));
    }
    let mut reader = DerReader::new(body);
    let n = read_uint(&mut reader)?;
    let e = read_uint(&mut reader)?;
    if !reader.is_empty() {
        return Err(invalid_der("Trailing data after RSA public key"));
    }
    Ok(RsaPublicInfo { pkcs1, n, e })
}

fn rsa_public_der(n: &[u8], e: &[u8]) -> Vec<u8> {
    let mut n_body = Vec::new();
    if n.first().map_or(false, |byte| byte & 0x80 != 0) {
        n_body.push(0);
    }
    n_body.extend_from_slice(n);
    let mut e_body = Vec::new();
    if e.first().map_or(false, |byte| byte & 0x80 != 0) {
        e_body.push(0);
    }
    e_body.extend_from_slice(e);
    der_sequence(&[&der_tlv(0x02, &n_body), &der_tlv(0x02, &e_body)])
}

fn wrap_rsa_pkcs1(pkcs1: &[u8]) -> Vec<u8> {
    let algorithm = der_sequence(&[&der_oid(OID_RSA_ENCRYPTION), &[0x05, 0x00]]);
    der_sequence(&[&[0x02, 0x01, 0x00], &algorithm, &der_octet_string(pkcs1)])
}

fn wrap_ec_pkcs8(kind: KeyKind, sec1: &[u8]) -> Vec<u8> {
    let curve = match kind {
        KeyKind::EcdsaP256 => OID_PRIME256V1,
        KeyKind::EcdsaP384 => OID_SECP384R1,
        _ => return Vec::new(),
    };
    let algorithm = der_sequence(&[&der_oid(OID_EC_PUBLIC_KEY), &der_oid(curve)]);
    der_sequence(&[&[0x02, 0x01, 0x00], &algorithm, &der_octet_string(sec1)])
}

fn wrap_ed25519_pkcs8(seed: &[u8]) -> Vec<u8> {
    let algorithm = der_sequence(&[&der_oid(OID_ED25519)]);
    der_sequence(&[
        &[0x02, 0x01, 0x00],
        &algorithm,
        &der_octet_string(&der_octet_string(seed)),
    ])
}

fn build_sec1(kind: KeyKind, scalar: &[u8], point: &[u8]) -> Vec<u8> {
    let curve = match kind {
        KeyKind::EcdsaP256 => OID_PRIME256V1,
        KeyKind::EcdsaP384 => OID_SECP384R1,
        _ => return Vec::new(),
    };
    let mut private = Vec::with_capacity(kind.coordinate_len());
    private.resize(kind.coordinate_len().saturating_sub(scalar.len()), 0);
    private.extend_from_slice(&scalar[scalar.len().saturating_sub(kind.coordinate_len())..]);
    der_sequence(&[
        &[0x02, 0x01, 0x01],
        &der_octet_string(&private),
        &der_tlv(0xa0, &der_oid(curve)),
        &der_tlv(0xa1, &der_bit_string(point)),
    ])
}

fn ed25519_seed(private: &[u8]) -> std::result::Result<&[u8], CryptoFailure> {
    if private.len() == 32 {
        return Ok(private);
    }
    let mut reader = DerReader::new(private);
    let seed = reader.expect(0x04)?;
    if seed.len() != 32 || !reader.is_empty() {
        return Err(invalid_der("Invalid Ed25519 private key"));
    }
    Ok(seed)
}

fn public_der(kind: KeyKind, raw: &[u8]) -> Vec<u8> {
    match kind {
        KeyKind::Ed25519 => {
            let mut output = SPKI_ED25519_PREFIX.to_vec();
            output.extend_from_slice(raw);
            output
        }
        KeyKind::EcdsaP256 => {
            let mut output = SPKI_P256_PREFIX.to_vec();
            output.extend_from_slice(raw);
            output
        }
        KeyKind::EcdsaP384 => {
            let mut output = SPKI_P384_PREFIX.to_vec();
            output.extend_from_slice(raw);
            output
        }
        KeyKind::Rsa => {
            let algorithm = der_sequence(&[&der_oid(OID_RSA_ENCRYPTION), &[0x05, 0x00]]);
            der_sequence(&[&algorithm, &der_bit_string(raw)])
        }
    }
}

fn validate_ec_point(kind: KeyKind, raw: &[u8]) -> std::result::Result<(), CryptoFailure> {
    let algorithm: &'static agreement::Algorithm = match kind {
        KeyKind::EcdsaP256 => &agreement::ECDH_P256,
        KeyKind::EcdsaP384 => &agreement::ECDH_P384,
        _ => return Ok(()),
    };
    let private = agreement::EphemeralPrivateKey::generate(algorithm, &SystemRandom::new())
        .map_err(|_| invalid_der("Failed to validate elliptic curve public key"))?;
    let peer = agreement::UnparsedPublicKey::new(algorithm, raw);
    // `agree_ephemeral` parses and validates the peer point before deriving.
    agreement::agree_ephemeral(private, &peer, |_| ())
        .map_err(|_| invalid_der("Invalid elliptic curve public key"))
}

fn validate_public(kind: KeyKind, raw: &[u8]) -> std::result::Result<(), CryptoFailure> {
    match kind {
        KeyKind::Ed25519 if raw.len() == 32 => Ok(()),
        KeyKind::EcdsaP256 | KeyKind::EcdsaP384 => {
            if raw.len() != kind.point_len() || raw.first() != Some(&0x04) {
                return Err(invalid_der("Invalid elliptic curve public key"));
            }
            validate_ec_point(kind, raw)
        }
        KeyKind::Rsa => {
            parse_rsa_public(raw)?;
            Ok(())
        }
        _ => Err(invalid_der("Invalid public key length")),
    }
}

// ---------------------------------------------------------------------------
// Native key handles
// ---------------------------------------------------------------------------

pub(crate) struct PrivateKeyData {
    pub(crate) kind: KeyKind,
    pkcs8: Vec<u8>,
    pkcs1: Option<Vec<u8>>,
    sec1: Option<Vec<u8>>,
    private_raw: Vec<u8>,
    public_raw: Vec<u8>,
}

enum Signer {
    Ed25519(Ed25519KeyPair),
    EcdsaP256(EcdsaKeyPair),
    EcdsaP384(EcdsaKeyPair),
    Rsa(RsaKeyPair),
}

#[rquickjs::class]
pub(crate) struct PrivateKey {
    data: PrivateKeyData,
    signer: Signer,
}

pub(crate) struct PublicKeyData {
    pub(crate) kind: KeyKind,
    raw: Vec<u8>,
}

#[rquickjs::class]
pub(crate) struct PublicKey {
    data: PublicKeyData,
}

impl<'js> Trace<'js> for PrivateKey {
    fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// The struct contains no JavaScript values.
unsafe impl<'js> rquickjs::JsLifetime<'js> for PrivateKey {
    type Changed<'to> = PrivateKey;
}

impl<'js> Trace<'js> for PublicKey {
    fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// The struct contains no JavaScript values.
unsafe impl<'js> rquickjs::JsLifetime<'js> for PublicKey {
    type Changed<'to> = PublicKey;
}

impl PrivateKey {
    fn from_pkcs8_der(der: Vec<u8>) -> std::result::Result<Self, CryptoFailure> {
        let parsed = parse_pkcs8(&der)?;
        let private_inner = parsed.private.to_vec();
        let public_bits = parsed.public.map(|bytes| bytes.to_vec());
        let kind = parsed.kind;
        let rng = SystemRandom::new();
        let (signer, public_raw) = match kind {
            KeyKind::Ed25519 => {
                let key_pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der)
                    .map_err(|_| invalid_der("Invalid Ed25519 private key"))?;
                let public = key_pair.public_key().as_ref().to_vec();
                (Signer::Ed25519(key_pair), public)
            }
            KeyKind::EcdsaP256 => {
                let key_pair =
                    EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &der, &rng)
                        .map_err(|_| invalid_der("Invalid P-256 private key"))?;
                let public = key_pair.public_key().as_ref().to_vec();
                (Signer::EcdsaP256(key_pair), public)
            }
            KeyKind::EcdsaP384 => {
                let key_pair =
                    EcdsaKeyPair::from_pkcs8(&ECDSA_P384_SHA384_ASN1_SIGNING, &der, &rng)
                        .map_err(|_| invalid_der("Invalid P-384 private key"))?;
                let public = key_pair.public_key().as_ref().to_vec();
                (Signer::EcdsaP384(key_pair), public)
            }
            KeyKind::Rsa => {
                let key_pair = RsaKeyPair::from_pkcs8(&der)
                    .map_err(|_| invalid_der("Invalid RSA private key"))?;
                let info = parse_rsa_private(&private_inner)?;
                let public = rsa_public_der(info.n, info.e);
                (Signer::Rsa(key_pair), public)
            }
        };
        let mut data = PrivateKeyData {
            kind,
            pkcs8: der,
            pkcs1: None,
            sec1: None,
            private_raw: Vec::new(),
            public_raw,
        };
        match kind {
            KeyKind::Ed25519 => {
                data.private_raw = ed25519_seed(&private_inner)?.to_vec();
            }
            KeyKind::EcdsaP256 | KeyKind::EcdsaP384 => {
                let info = parse_sec1(&private_inner)?;
                if let Some(curve) = info.curve {
                    if curve != kind {
                        return Err(invalid_der("EC curve does not match the PKCS#8 algorithm"));
                    }
                }
                if info.scalar.len() > kind.coordinate_len() {
                    return Err(invalid_der("Invalid EC private scalar length"));
                }
                let mut scalar = vec![0; kind.coordinate_len()];
                scalar[kind.coordinate_len() - info.scalar.len()..].copy_from_slice(info.scalar);
                data.private_raw = scalar;
                data.sec1 = Some(private_inner);
            }
            KeyKind::Rsa => {
                data.pkcs1 = Some(private_inner.clone());
                data.private_raw = private_inner;
            }
        }
        let _ = public_bits;
        Ok(Self { data, signer })
    }

    fn from_raw(
        kind: KeyKind,
        private: &[u8],
        public: &[u8],
    ) -> std::result::Result<Self, CryptoFailure> {
        match kind {
            KeyKind::Ed25519 => {
                if private.len() != 32 || public.len() != 32 {
                    return Err(invalid_der("Invalid Ed25519 key length"));
                }
                let pkcs8 = wrap_ed25519_pkcs8(private);
                let mut key = Self::from_pkcs8_der(pkcs8)?;
                // `from_seed_and_public_key` rejects a mismatched JWK x while
                // `from_pkcs8` alone accepts a v1 key without a public field.
                Ed25519KeyPair::from_seed_and_public_key(private, public)
                    .map_err(|_| invalid_der("Ed25519 public key does not match the seed"))
                    .and_then(|pair| {
                        key.signer = Signer::Ed25519(pair);
                        Ok(())
                    })?;
                Ok(key)
            }
            KeyKind::EcdsaP256 | KeyKind::EcdsaP384 => {
                if private.len() != kind.coordinate_len() || public.len() != kind.point_len() {
                    return Err(invalid_der("Invalid EC key length"));
                }
                let rng = SystemRandom::new();
                let signer = match kind {
                    KeyKind::EcdsaP256 => Signer::EcdsaP256(
                        EcdsaKeyPair::from_private_key_and_public_key(
                            &ECDSA_P256_SHA256_ASN1_SIGNING,
                            private,
                            public,
                            &rng,
                        )
                        .map_err(|_| invalid_der("Invalid P-256 key pair"))?,
                    ),
                    _ => Signer::EcdsaP384(
                        EcdsaKeyPair::from_private_key_and_public_key(
                            &ECDSA_P384_SHA384_ASN1_SIGNING,
                            private,
                            public,
                            &rng,
                        )
                        .map_err(|_| invalid_der("Invalid P-384 key pair"))?,
                    ),
                };
                let sec1 = build_sec1(kind, private, public);
                let pkcs8 = wrap_ec_pkcs8(kind, &sec1);
                Ok(Self {
                    data: PrivateKeyData {
                        kind,
                        pkcs8,
                        pkcs1: None,
                        sec1: Some(sec1),
                        private_raw: private.to_vec(),
                        public_raw: public.to_vec(),
                    },
                    signer,
                })
            }
            KeyKind::Rsa => Err(unsupported_key(
                "RSA imports require PKCS#8 or PKCS#1 DER, not raw components",
            )),
        }
    }

    fn sign_bytes(
        &self,
        algorithm: Option<&str>,
        data: &[u8],
        dsa_encoding: &str,
    ) -> std::result::Result<Vec<u8>, CryptoFailure> {
        let fixed = parse_dsa_encoding(dsa_encoding)?;
        match &self.signer {
            Signer::Ed25519(key) => {
                if algorithm.map_or(false, |name| !name.is_empty()) {
                    return Err(CryptoFailure::new(
                        "ERR_CRYPTO_INVALID_DIGEST",
                        "Ed25519 does not accept a digest algorithm",
                    ));
                }
                Ok(key.sign(data).as_ref().to_vec())
            }
            Signer::EcdsaP256(key) => {
                let digest = required_digest(algorithm)?;
                if digest != Algorithm::Sha256 {
                    return Err(unsupported_key(
                        "ECDSA P-256 signing is implemented for SHA-256 only",
                    ));
                }
                let rng = SystemRandom::new();
                let signature = key
                    .sign(&rng, data)
                    .map_err(|_| {
                        CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", "Signing failed")
                    })?
                    .as_ref()
                    .to_vec();
                if fixed {
                    ecdsa_der_to_raw(&signature, KeyKind::EcdsaP256.coordinate_len())
                } else {
                    Ok(signature)
                }
            }
            Signer::EcdsaP384(key) => {
                let digest = required_digest(algorithm)?;
                if digest != Algorithm::Sha384 {
                    return Err(unsupported_key(
                        "ECDSA P-384 signing is implemented for SHA-384 only",
                    ));
                }
                let rng = SystemRandom::new();
                let signature = key
                    .sign(&rng, data)
                    .map_err(|_| {
                        CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", "Signing failed")
                    })?
                    .as_ref()
                    .to_vec();
                if fixed {
                    ecdsa_der_to_raw(&signature, KeyKind::EcdsaP384.coordinate_len())
                } else {
                    Ok(signature)
                }
            }
            Signer::Rsa(key) => {
                let digest = required_digest(algorithm)?;
                let padding = match digest {
                    Algorithm::Sha1 => {
                        return Err(unsupported_key(
                            "RSA SHA-1 signing is not supported; use SHA-256 or stronger",
                        ))
                    }
                    Algorithm::Sha256 => &RSA_PKCS1_SHA256,
                    Algorithm::Sha384 => &RSA_PKCS1_SHA384,
                    Algorithm::Sha512 => &RSA_PKCS1_SHA512,
                };
                let mut signature = vec![0; key.public().modulus_len()];
                key.sign(padding, &SystemRandom::new(), data, &mut signature)
                    .map_err(|_| {
                        CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", "Signing failed")
                    })?;
                Ok(signature)
            }
        }
    }

    fn public_key(&self) -> PublicKey {
        PublicKey {
            data: PublicKeyData {
                kind: self.data.kind,
                raw: self.data.public_raw.clone(),
            },
        }
    }
}

impl PublicKey {
    fn from_data(kind: KeyKind, raw: Vec<u8>) -> std::result::Result<Self, CryptoFailure> {
        validate_public(kind, &raw)?;
        Ok(Self {
            data: PublicKeyData { kind, raw },
        })
    }

    fn from_spki(der: &[u8]) -> std::result::Result<Self, CryptoFailure> {
        let mut outer = DerReader::new(der);
        let body = outer.expect(0x30)?;
        if !outer.is_empty() {
            return Err(invalid_der("Trailing data after SPKI structure"));
        }
        let mut reader = DerReader::new(body);
        let kind = parse_algorithm_identifier(&mut reader)?;
        let bits = reader.expect(0x03)?;
        if bits.is_empty() || bits[0] != 0 {
            return Err(invalid_der("Invalid SPKI bit string"));
        }
        let raw = &bits[1..];
        match kind {
            KeyKind::Rsa => {
                let info = parse_rsa_public(raw)?;
                Self::from_data(kind, info.pkcs1.to_vec())
            }
            _ => Self::from_data(kind, raw.to_vec()),
        }
    }

    fn verify_bytes(
        &self,
        algorithm: Option<&str>,
        data: &[u8],
        signature: &[u8],
        dsa_encoding: &str,
    ) -> std::result::Result<bool, CryptoFailure> {
        let fixed = parse_dsa_encoding(dsa_encoding)?;
        match self.data.kind {
            KeyKind::Ed25519 => {
                if algorithm.map_or(false, |name| !name.is_empty()) {
                    return Err(CryptoFailure::new(
                        "ERR_CRYPTO_INVALID_DIGEST",
                        "Ed25519 does not accept a digest algorithm",
                    ));
                }
                Ok(signature::UnparsedPublicKey::new(&ED25519, &self.data.raw)
                    .verify(data, signature)
                    .is_ok())
            }
            KeyKind::EcdsaP256 | KeyKind::EcdsaP384 => {
                let digest = required_digest(algorithm)?;
                let verification: &'static dyn signature::VerificationAlgorithm =
                    match (self.data.kind, digest, fixed) {
                        (KeyKind::EcdsaP256, Algorithm::Sha256, false) => &ECDSA_P256_SHA256_ASN1,
                        (KeyKind::EcdsaP256, Algorithm::Sha256, true) => &ECDSA_P256_SHA256_FIXED,
                        (KeyKind::EcdsaP256, Algorithm::Sha384, false) => &ECDSA_P256_SHA384_ASN1,
                        (KeyKind::EcdsaP384, Algorithm::Sha256, false) => &ECDSA_P384_SHA256_ASN1,
                        (KeyKind::EcdsaP384, Algorithm::Sha384, false) => &ECDSA_P384_SHA384_ASN1,
                        (KeyKind::EcdsaP384, Algorithm::Sha384, true) => &ECDSA_P384_SHA384_FIXED,
                        _ => {
                            return Err(unsupported_key(
                                "This ECDSA curve/digest/encoding combination is not supported",
                            ))
                        }
                    };
                Ok(
                    signature::UnparsedPublicKey::new(verification, &self.data.raw)
                        .verify(data, signature)
                        .is_ok(),
                )
            }
            KeyKind::Rsa => {
                let digest = required_digest(algorithm)?;
                let verification: &'static dyn signature::VerificationAlgorithm = match digest {
                    Algorithm::Sha1 => &signature::RSA_PKCS1_2048_8192_SHA1_FOR_LEGACY_USE_ONLY,
                    Algorithm::Sha256 => &RSA_PKCS1_2048_8192_SHA256,
                    Algorithm::Sha384 => &RSA_PKCS1_2048_8192_SHA384,
                    Algorithm::Sha512 => &RSA_PKCS1_2048_8192_SHA512,
                };
                Ok(
                    signature::UnparsedPublicKey::new(verification, &self.data.raw)
                        .verify(data, signature)
                        .is_ok(),
                )
            }
        }
    }
}

fn ecdsa_der_to_raw(
    der: &[u8],
    coordinate_len: usize,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let mut outer = DerReader::new(der);
    let body = outer.expect(0x30)?;
    if !outer.is_empty() {
        return Err(invalid_der("Invalid ECDSA signature"));
    }
    let mut reader = DerReader::new(body);
    let r = reader.expect(0x02)?;
    let s = reader.expect(0x02)?;
    if !reader.is_empty() || r.is_empty() || s.is_empty() {
        return Err(invalid_der("Invalid ECDSA signature"));
    }
    let r = strip_leading_zero(r);
    let s = strip_leading_zero(s);
    if r.len() > coordinate_len || s.len() > coordinate_len {
        return Err(invalid_der("Invalid ECDSA signature"));
    }
    let mut output = vec![0; coordinate_len * 2];
    output[coordinate_len - r.len()..coordinate_len].copy_from_slice(r);
    output[coordinate_len * 2 - s.len()..].copy_from_slice(s);
    Ok(output)
}

fn parse_dsa_encoding(value: &str) -> std::result::Result<bool, CryptoFailure> {
    match value {
        "der" => Ok(false),
        "ieee-p1363" => Ok(true),
        other => Err(CryptoFailure::new(
            "ERR_INVALID_ARG_VALUE",
            format!("The property 'options.dsaEncoding' is invalid. Received '{other}'"),
        )),
    }
}

fn required_digest(algorithm: Option<&str>) -> std::result::Result<Algorithm, CryptoFailure> {
    let algorithm = algorithm.ok_or_else(|| {
        CryptoFailure::new(
            "ERR_CRYPTO_INVALID_DIGEST",
            "A digest algorithm is required for this key type",
        )
    })?;
    Algorithm::parse(algorithm).ok_or_else(|| CryptoFailure::invalid_digest(algorithm))
}

// ---------------------------------------------------------------------------
// Key construction entry points (shared with `node:crypto`)
// ---------------------------------------------------------------------------

pub(crate) fn generate_private(kind_name: &str) -> std::result::Result<PrivateKey, CryptoFailure> {
    let kind = KeyKind::from_kind_name(kind_name)
        .ok_or_else(|| unsupported_key(format!("Unsupported key type '{kind_name}'")))?;
    let rng = SystemRandom::new();
    let document = match kind {
        KeyKind::Ed25519 => Ed25519KeyPair::generate_pkcs8(&rng)
            .map_err(|_| CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", "Key generation failed"))?,
        KeyKind::EcdsaP256 => {
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).map_err(|_| {
                CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", "Key generation failed")
            })?
        }
        KeyKind::EcdsaP384 => {
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P384_SHA384_ASN1_SIGNING, &rng).map_err(|_| {
                CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", "Key generation failed")
            })?
        }
        KeyKind::Rsa => {
            return Err(unsupported_key(
                "RSA key generation is not supported by this build; import an existing PKCS#8 or PKCS#1 key instead",
            ))
        }
    };
    PrivateKey::from_pkcs8_der(document.as_ref().to_vec())
}

pub(crate) fn private_from_pkcs8(der: &[u8]) -> std::result::Result<PrivateKey, CryptoFailure> {
    PrivateKey::from_pkcs8_der(der.to_vec())
}

pub(crate) fn private_from_pkcs1(der: &[u8]) -> std::result::Result<PrivateKey, CryptoFailure> {
    let info = parse_rsa_private(der)?;
    let _ = info;
    PrivateKey::from_pkcs8_der(wrap_rsa_pkcs1(der))
}

pub(crate) fn private_from_sec1(
    der: &[u8],
    curve_hint: Option<&str>,
) -> std::result::Result<PrivateKey, CryptoFailure> {
    let info = parse_sec1(der)?;
    let kind = info
        .curve
        .or_else(|| curve_hint.and_then(KeyKind::from_kind_name))
        .or_else(|| match info.public.map(<[u8]>::len) {
            Some(65) => Some(KeyKind::EcdsaP256),
            Some(97) => Some(KeyKind::EcdsaP384),
            _ => None,
        })
        .ok_or_else(|| invalid_der("EC private key does not name a supported curve"))?;
    if let Some(hint) = curve_hint.and_then(KeyKind::from_kind_name) {
        if hint != kind {
            return Err(invalid_der("EC curve hint does not match the key"));
        }
    }
    PrivateKey::from_pkcs8_der(wrap_ec_pkcs8(kind, der))
}

pub(crate) fn private_from_raw(
    kind_name: &str,
    private: &[u8],
    public: &[u8],
) -> std::result::Result<PrivateKey, CryptoFailure> {
    let kind = KeyKind::from_kind_name(kind_name)
        .ok_or_else(|| unsupported_key(format!("Unsupported key type '{kind_name}'")))?;
    PrivateKey::from_raw(kind, private, public)
}

pub(crate) fn public_from_spki(der: &[u8]) -> std::result::Result<PublicKey, CryptoFailure> {
    PublicKey::from_spki(der)
}

pub(crate) fn public_from_pkcs1(der: &[u8]) -> std::result::Result<PublicKey, CryptoFailure> {
    let info = parse_rsa_public(der)?;
    PublicKey::from_data(KeyKind::Rsa, info.pkcs1.to_vec())
}

pub(crate) fn public_from_raw(
    kind_name: &str,
    raw: &[u8],
) -> std::result::Result<PublicKey, CryptoFailure> {
    let kind = KeyKind::from_kind_name(kind_name)
        .ok_or_else(|| unsupported_key(format!("Unsupported key type '{kind_name}'")))?;
    PublicKey::from_data(kind, raw.to_vec())
}

pub(crate) fn public_from_private(key: &PrivateKey) -> PublicKey {
    key.public_key()
}

// ---------------------------------------------------------------------------
// QuickJS class methods used by the JavaScript key objects
// ---------------------------------------------------------------------------

#[rquickjs::methods]
impl PrivateKey {
    #[qjs(rename = "sign")]
    fn js_sign<'js>(
        &self,
        ctx: Ctx<'js>,
        algorithm: Option<String>,
        data: TypedArray<'js, u8>,
        dsa_encoding: Option<String>,
    ) -> Result<TypedArray<'js, u8>> {
        let bytes = super::copy_typed_bytes(&data);
        let signature = self
            .sign_bytes(
                algorithm.as_deref(),
                &bytes,
                dsa_encoding.as_deref().unwrap_or("der"),
            )
            .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
        TypedArray::new(ctx, signature)
    }

    #[qjs(rename = "exportPkcs8")]
    fn js_export_pkcs8<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        TypedArray::new(ctx, self.data.pkcs8.clone())
    }

    #[qjs(rename = "exportSpki")]
    fn js_export_spki<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        TypedArray::new(ctx, public_der(self.data.kind, &self.data.public_raw))
    }

    #[qjs(rename = "exportPkcs1")]
    fn js_export_pkcs1<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        match &self.data.pkcs1 {
            Some(der) => TypedArray::new(ctx, der.clone()),
            None => Err(crypto_error(
                &ctx,
                "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                "The selected key encoding pkcs1 can only be used for RSA keys.",
            )),
        }
    }

    #[qjs(rename = "exportSec1")]
    fn js_export_sec1<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        match &self.data.sec1 {
            Some(der) => TypedArray::new(ctx, der.clone()),
            None => Err(crypto_error(
                &ctx,
                "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                "The selected key encoding sec1 can only be used for EC keys.",
            )),
        }
    }

    #[qjs(rename = "exportRaw")]
    fn js_export_raw<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        TypedArray::new(ctx, self.data.private_raw.clone())
    }

    #[qjs(rename = "publicKey")]
    fn js_public_key<'js>(&self, ctx: Ctx<'js>) -> Result<Class<'js, PublicKey>> {
        Class::instance(ctx, self.public_key())
    }

    #[qjs(rename = "details")]
    fn js_details<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        key_details(&ctx, self.data.kind, &self.data.public_raw)
    }

    #[qjs(rename = "jwk")]
    fn js_jwk<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        private_jwk(
            &ctx,
            self.data.kind,
            &self.data.private_raw,
            &self.data.public_raw,
        )
    }
}

#[rquickjs::methods]
impl PublicKey {
    #[qjs(rename = "verify")]
    fn js_verify<'js>(
        &self,
        ctx: Ctx<'js>,
        algorithm: Option<String>,
        data: TypedArray<'js, u8>,
        signature: TypedArray<'js, u8>,
        dsa_encoding: Option<String>,
    ) -> Result<bool> {
        let data = super::copy_typed_bytes(&data);
        let signature = super::copy_typed_bytes(&signature);
        self.verify_bytes(
            algorithm.as_deref(),
            &data,
            &signature,
            dsa_encoding.as_deref().unwrap_or("der"),
        )
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))
    }

    #[qjs(rename = "exportSpki")]
    fn js_export_spki<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        TypedArray::new(ctx, public_der(self.data.kind, &self.data.raw))
    }

    #[qjs(rename = "exportPkcs1")]
    fn js_export_pkcs1<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        if self.data.kind != KeyKind::Rsa {
            return Err(crypto_error(
                &ctx,
                "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                "The selected key encoding pkcs1 can only be used for RSA keys.",
            ));
        }
        TypedArray::new(ctx, self.data.raw.clone())
    }

    #[qjs(rename = "exportRaw")]
    fn js_export_raw<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        TypedArray::new(ctx, self.data.raw.clone())
    }

    #[qjs(rename = "details")]
    fn js_details<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        key_details(&ctx, self.data.kind, &self.data.raw)
    }

    #[qjs(rename = "jwk")]
    fn js_jwk<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        public_jwk(&ctx, self.data.kind, &self.data.raw)
    }
}

fn key_details<'js>(ctx: &Ctx<'js>, kind: KeyKind, public_raw: &[u8]) -> Result<Object<'js>> {
    let output = Object::new(ctx.clone())?;
    output.set("kind", kind.name())?;
    if let Some(curve) = kind.named_curve() {
        output.set("namedCurve", curve)?;
    }
    if kind == KeyKind::Rsa {
        let info = parse_rsa_public(public_raw)
            .map_err(|failure| crypto_error(ctx, failure.code, &failure.message))?;
        let modulus_length = info.n.first().map_or(0u32, |first| {
            ((info.n.len() as u32) * 8) - first.leading_zeros()
        });
        let mut exponent = 0u32;
        for byte in info.e {
            exponent = exponent.saturating_mul(256).saturating_add(*byte as u32);
        }
        output.set("modulusLength", modulus_length)?;
        output.set("publicExponent", exponent)?;
    }
    Ok(output)
}

fn set_bytes<'js>(ctx: &Ctx<'js>, object: &Object<'js>, name: &str, bytes: &[u8]) -> Result<()> {
    object.set(name, TypedArray::new(ctx.clone(), bytes.to_vec())?)
}

fn public_jwk<'js>(ctx: &Ctx<'js>, kind: KeyKind, raw: &[u8]) -> Result<Object<'js>> {
    let output = Object::new(ctx.clone())?;
    match kind {
        KeyKind::Ed25519 => {
            output.set("kty", "OKP")?;
            output.set("crv", "Ed25519")?;
            set_bytes(ctx, &output, "x", raw)?;
        }
        KeyKind::EcdsaP256 | KeyKind::EcdsaP384 => {
            let half = (raw.len() - 1) / 2;
            output.set("kty", "EC")?;
            output.set(
                "crv",
                if kind == KeyKind::EcdsaP256 {
                    "P-256"
                } else {
                    "P-384"
                },
            )?;
            set_bytes(ctx, &output, "x", &raw[1..1 + half])?;
            set_bytes(ctx, &output, "y", &raw[1 + half..])?;
        }
        KeyKind::Rsa => {
            let info = parse_rsa_public(raw)
                .map_err(|failure| crypto_error(ctx, failure.code, &failure.message))?;
            output.set("kty", "RSA")?;
            set_bytes(ctx, &output, "n", info.n)?;
            set_bytes(ctx, &output, "e", info.e)?;
        }
    }
    Ok(output)
}

fn private_jwk<'js>(
    ctx: &Ctx<'js>,
    kind: KeyKind,
    private_raw: &[u8],
    public_raw: &[u8],
) -> Result<Object<'js>> {
    let output = public_jwk(ctx, kind, public_raw)?;
    match kind {
        KeyKind::Ed25519 => set_bytes(ctx, &output, "d", private_raw)?,
        KeyKind::EcdsaP256 | KeyKind::EcdsaP384 => {
            set_bytes(ctx, &output, "d", private_raw)?;
        }
        KeyKind::Rsa => {
            let info = parse_rsa_private(private_raw)
                .map_err(|failure| crypto_error(ctx, failure.code, &failure.message))?;
            set_bytes(ctx, &output, "d", info.d)?;
            set_bytes(ctx, &output, "p", info.p)?;
            set_bytes(ctx, &output, "q", info.q)?;
            set_bytes(ctx, &output, "dp", info.dp)?;
            set_bytes(ctx, &output, "dq", info.dq)?;
            set_bytes(ctx, &output, "qi", info.qi)?;
        }
    }
    Ok(output)
}

// ---------------------------------------------------------------------------
// WebCrypto private bridge
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn wc_generate_private_key<'js>(ctx: Ctx<'js>, kind: String) -> Result<Class<'js, PrivateKey>> {
    let key = generate_private(&kind)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_private_from_pkcs8<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
) -> Result<Class<'js, PrivateKey>> {
    let bytes = super::copy_typed_bytes(&der);
    let key = private_from_pkcs8(&bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_private_from_pkcs1<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
) -> Result<Class<'js, PrivateKey>> {
    let bytes = super::copy_typed_bytes(&der);
    let key = private_from_pkcs1(&bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_private_from_sec1<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
    curve: Option<String>,
) -> Result<Class<'js, PrivateKey>> {
    let bytes = super::copy_typed_bytes(&der);
    let key = private_from_sec1(&bytes, curve.as_deref())
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_private_from_raw<'js>(
    ctx: Ctx<'js>,
    kind: String,
    private: TypedArray<'js, u8>,
    public: TypedArray<'js, u8>,
) -> Result<Class<'js, PrivateKey>> {
    let private = super::copy_typed_bytes(&private);
    let public = super::copy_typed_bytes(&public);
    let key = private_from_raw(&kind, &private, &public)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_public_from_spki<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
) -> Result<Class<'js, PublicKey>> {
    let bytes = super::copy_typed_bytes(&der);
    let key = public_from_spki(&bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_public_from_pkcs1<'js>(
    ctx: Ctx<'js>,
    der: TypedArray<'js, u8>,
) -> Result<Class<'js, PublicKey>> {
    let bytes = super::copy_typed_bytes(&der);
    let key = public_from_pkcs1(&bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_public_from_raw<'js>(
    ctx: Ctx<'js>,
    kind: String,
    raw: TypedArray<'js, u8>,
) -> Result<Class<'js, PublicKey>> {
    let bytes = super::copy_typed_bytes(&raw);
    let key = public_from_raw(&kind, &bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Class::instance(ctx, key)
}

#[rquickjs::function]
fn wc_public_from_private<'js>(
    ctx: Ctx<'js>,
    key: Class<'js, PrivateKey>,
) -> Result<Class<'js, PublicKey>> {
    let borrowed = key.try_borrow()?;
    Class::instance(ctx, public_from_private(&borrowed))
}

#[rquickjs::function]
fn wc_digest<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    data: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let bytes = super::copy_typed_bytes(&data);
    let output = super::node_crypto::digest_bytes(&algorithm, &bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn wc_hmac_sign<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    data: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let key = super::copy_typed_bytes(&key);
    let data = super::copy_typed_bytes(&data);
    let output = super::node_crypto::hmac_sign_bytes(&algorithm, &key, &data)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn wc_hmac_verify<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    data: TypedArray<'js, u8>,
    signature: TypedArray<'js, u8>,
) -> Result<bool> {
    let key = super::copy_typed_bytes(&key);
    let data = super::copy_typed_bytes(&data);
    let signature = super::copy_typed_bytes(&signature);
    super::node_crypto::hmac_verify_bytes(&algorithm, &key, &data, &signature)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))
}

#[rquickjs::function]
fn wc_aes_gcm_seal<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    aad: TypedArray<'js, u8>,
    plaintext: TypedArray<'js, u8>,
) -> Result<Object<'js>> {
    let key = super::copy_typed_bytes(&key);
    let nonce = super::copy_typed_bytes(&nonce);
    let aad = super::copy_typed_bytes(&aad);
    let plaintext = super::copy_typed_bytes(&plaintext);
    let (ciphertext, tag) =
        super::node_crypto::aes_gcm_seal_bytes(&algorithm, &key, &nonce, &aad, &plaintext)
            .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    let output = Object::new(ctx.clone())?;
    output.set("ciphertext", TypedArray::new(ctx.clone(), ciphertext)?)?;
    output.set("tag", TypedArray::new(ctx, tag)?)?;
    Ok(output)
}

#[rquickjs::function]
fn wc_aes_gcm_open<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    aad: TypedArray<'js, u8>,
    ciphertext: TypedArray<'js, u8>,
    tag: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let key = super::copy_typed_bytes(&key);
    let nonce = super::copy_typed_bytes(&nonce);
    let aad = super::copy_typed_bytes(&aad);
    let ciphertext = super::copy_typed_bytes(&ciphertext);
    let tag = super::copy_typed_bytes(&tag);
    let plaintext =
        super::node_crypto::aes_gcm_open_bytes(&algorithm, &key, &nonce, &aad, &ciphertext, &tag)
            .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, plaintext)
}

#[rquickjs::function]
fn wc_random_bytes<'js>(ctx: Ctx<'js>, size: u32) -> Result<TypedArray<'js, u8>> {
    let output = super::node_crypto::random_bytes_vec(size as usize)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn wc_random_fill<'js>(ctx: Ctx<'js>, target: TypedArray<'js, u8>) -> Result<u32> {
    let length = target.len();
    let Some(raw) = target.as_raw() else {
        return Err(crypto_error(
            &ctx,
            "ERR_INVALID_ARG_TYPE",
            "The buffer was detached",
        ));
    };
    // SAFETY: see `node_crypto::random_fill`; no JavaScript runs while the
    // slice is borrowed.
    let bytes = unsafe { std::slice::from_raw_parts_mut(raw.as_ptr() as *mut u8, length) };
    super::node_crypto::random_fill_bytes(bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Ok(length as u32)
}

/// Install key constructors on the private `njs.crypto` object used by
/// `node:crypto`.
pub(crate) fn install_node_keys<'js>(crypto: &Object<'js>) -> Result<()> {
    crypto.set("generatePrivateKey", js_wc_generate_private_key)?;
    crypto.set("privateFromPkcs8", js_wc_private_from_pkcs8)?;
    crypto.set("privateFromPkcs1", js_wc_private_from_pkcs1)?;
    crypto.set("privateFromSec1", js_wc_private_from_sec1)?;
    crypto.set("privateFromRaw", js_wc_private_from_raw)?;
    crypto.set("publicFromSpki", js_wc_public_from_spki)?;
    crypto.set("publicFromPkcs1", js_wc_public_from_pkcs1)?;
    crypto.set("publicFromRaw", js_wc_public_from_raw)?;
    crypto.set("publicFromPrivate", js_wc_public_from_private)?;
    Ok(())
}

/// Install the private bridge consumed by `src/js/webcrypto.js`.
pub(crate) fn install<'js>(ctx: &Ctx<'js>) -> Result<()> {
    let bridge = Object::new(ctx.clone())?;
    bridge.set("generatePrivateKey", js_wc_generate_private_key)?;
    bridge.set("privateFromPkcs8", js_wc_private_from_pkcs8)?;
    bridge.set("privateFromPkcs1", js_wc_private_from_pkcs1)?;
    bridge.set("privateFromSec1", js_wc_private_from_sec1)?;
    bridge.set("privateFromRaw", js_wc_private_from_raw)?;
    bridge.set("publicFromSpki", js_wc_public_from_spki)?;
    bridge.set("publicFromPkcs1", js_wc_public_from_pkcs1)?;
    bridge.set("publicFromRaw", js_wc_public_from_raw)?;
    bridge.set("publicFromPrivate", js_wc_public_from_private)?;
    bridge.set("digest", js_wc_digest)?;
    bridge.set("hmacSign", js_wc_hmac_sign)?;
    bridge.set("hmacVerify", js_wc_hmac_verify)?;
    bridge.set("aesGcmSeal", js_wc_aes_gcm_seal)?;
    bridge.set("aesGcmOpen", js_wc_aes_gcm_open)?;
    bridge.set("randomBytes", js_wc_random_bytes)?;
    bridge.set("randomFill", js_wc_random_fill)?;
    ctx.globals().set("__njs_webcrypto", bridge)?;
    Ok(())
}
