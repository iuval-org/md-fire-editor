//! `fmd1` envelope and keyring library for Rust (`ring` + `flate2` + `p256`).
//!
//! Wire format:
//!   bytes = version(1)=0x01 | flags(1) | keyIdLen(1) | keyId(keyIdLen) | nonce(12) | AES-256-GCM(ciphertext + tag)
//!   flags = bit 0: plaintext was gzipped before encryption
//!   AAD   = header(version | flags | keyIdLen | keyId) | utf8("fmd1\n" + slot + "\nv" + noteVersion)
//!
//! No UI and no call sites live here. See docs/encryption-plan.md (§5.1, §5.2, §5.6).

use std::io::{Read, Write};
use std::num::NonZeroU32;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use ring::{
    aead, hkdf, pbkdf2,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

pub const FMD1_VERSION: u8 = 1;
pub const FLAG_GZIP: u8 = 1;
pub const PBKDF2_ITERATIONS: u32 = 600_000;
pub const KDF_NAME: &str = "pbkdf2-sha256";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KdfParams {
    pub name: String,
    pub iterations: u32,
    pub salt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyringUmk {
    #[serde(rename = "byPassphrase")]
    pub by_passphrase: String,
    #[serde(rename = "byRecovery")]
    pub by_recovery: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Keyring {
    pub v: u8,
    pub kdf: KdfParams,
    pub umk: KeyringUmk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub epk: String,
    pub ck: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenResult {
    pub key_id: String,
    pub plaintext: Vec<u8>,
}

#[derive(Debug, thiserror::Error)]
pub enum Fmd1Error {
    #[error("truncated fmd1 envelope")]
    Truncated,
    #[error("unknown fmd1 envelope version: {0}")]
    UnknownVersion(u8),
    #[error("invalid keyId length: {0}")]
    InvalidKeyId(usize),
    #[error("invalid key length: {0}")]
    InvalidKeyLength(usize),
    #[error("invalid PBKDF2 iterations: {0}")]
    InvalidIterations(u32),
    #[error("unsupported keyring version: {0}")]
    UnsupportedKeyringVersion(u8),
    #[error("unsupported kdf: {0}")]
    UnsupportedKdf(String),
    #[error("authentication failed")]
    AuthFailed,
    #[error("invalid UTF-8: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),
    #[error("base64 error: {0}")]
    Base64(#[from] base64::DecodeError),
    #[error("gzip error: {0}")]
    Gzip(#[from] std::io::Error),
    #[error("p256 key error")]
    P256,
}

pub fn to_b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

pub fn from_b64(text: &str) -> Result<Vec<u8>, Fmd1Error> {
    Ok(B64.decode(text)?)
}

pub fn normalize_passphrase(passphrase: &str) -> String {
    passphrase.nfkc().collect()
}

fn build_aad(head: &[u8], slot: &str, note_version: u64) -> Vec<u8> {
    let mut aad = Vec::with_capacity(head.len() + 8 + slot.len() + 24);
    aad.extend_from_slice(head);
    aad.extend_from_slice(format!("fmd1\n{slot}\nv{note_version}").as_bytes());
    aad
}

fn random_bytes<const N: usize>() -> Result<[u8; N], Fmd1Error> {
    let mut out = [0u8; N];
    SystemRandom::new()
        .fill(&mut out)
        .map_err(|_| Fmd1Error::AuthFailed)?;
    Ok(out)
}

pub fn random_key() -> Result<[u8; 32], Fmd1Error> {
    random_bytes::<32>()
}

pub fn derive_passphrase_key(
    passphrase: &str,
    salt: &[u8],
    iterations: u32,
) -> Result<[u8; 32], Fmd1Error> {
    let rounds = NonZeroU32::new(iterations).ok_or(Fmd1Error::InvalidIterations(iterations))?;
    let normalized = normalize_passphrase(passphrase);
    let mut out = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        rounds,
        salt,
        normalized.as_bytes(),
        &mut out,
    );
    Ok(out)
}

struct RawLen(usize);
impl hkdf::KeyType for RawLen {
    fn len(&self) -> usize {
        self.0
    }
}

pub fn derive_recovery_key(recovery_key_raw: &[u8]) -> Result<[u8; 32], Fmd1Error> {
    if recovery_key_raw.len() != 32 {
        return Err(Fmd1Error::InvalidKeyLength(recovery_key_raw.len()));
    }
    let mut out = [0u8; 32];
    hkdf::Salt::new(hkdf::HKDF_SHA256, &[])
        .extract(recovery_key_raw)
        .expand(&[b"fmd1 recovery"], RawLen(32))
        .map_err(|_| Fmd1Error::AuthFailed)?
        .fill(&mut out)
        .map_err(|_| Fmd1Error::AuthFailed)?;
    Ok(out)
}

pub fn seal(
    key_raw: &[u8],
    plain: &[u8],
    key_id: &str,
    slot: &str,
    note_version: u64,
    gzip: bool,
) -> Result<Vec<u8>, Fmd1Error> {
    if key_raw.len() != 32 {
        return Err(Fmd1Error::InvalidKeyLength(key_raw.len()));
    }
    let key_id_bytes = key_id.as_bytes();
    if key_id_bytes.is_empty() || key_id_bytes.len() > 255 {
        return Err(Fmd1Error::InvalidKeyId(key_id_bytes.len()));
    }
    let flags = if gzip { FLAG_GZIP } else { 0 };
    let mut head = Vec::with_capacity(3 + key_id_bytes.len());
    head.push(FMD1_VERSION);
    head.push(flags);
    head.push(key_id_bytes.len() as u8);
    head.extend_from_slice(key_id_bytes);

    let nonce_bytes = random_bytes::<12>()?;
    let mut body = if gzip {
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(plain)?;
        enc.finish()?
    } else {
        plain.to_vec()
    };

    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, key_raw)
        .map_err(|_| Fmd1Error::InvalidKeyLength(key_raw.len()))?;
    let key = aead::LessSafeKey::new(unbound);
    let nonce = aead::Nonce::assume_unique_for_key(nonce_bytes);
    let aad = build_aad(&head, slot, note_version);
    key.seal_in_place_append_tag(nonce, aead::Aad::from(aad), &mut body)
        .map_err(|_| Fmd1Error::AuthFailed)?;

    let mut out = Vec::with_capacity(head.len() + 12 + body.len());
    out.extend_from_slice(&head);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&body);
    Ok(out)
}

pub fn peek_key_id(bytes: &[u8]) -> Result<String, Fmd1Error> {
    if bytes.len() < 3 {
        return Err(Fmd1Error::Truncated);
    }
    if bytes[0] != FMD1_VERSION {
        return Err(Fmd1Error::UnknownVersion(bytes[0]));
    }
    let key_id_len = bytes[2] as usize;
    if key_id_len == 0 {
        return Err(Fmd1Error::InvalidKeyId(0));
    }
    let head_end = 3 + key_id_len;
    if bytes.len() < head_end + 12 + 16 {
        return Err(Fmd1Error::Truncated);
    }
    Ok(String::from_utf8(bytes[3..head_end].to_vec())?)
}

pub fn open(
    key_raw: &[u8],
    bytes: &[u8],
    slot: &str,
    note_version: u64,
) -> Result<OpenResult, Fmd1Error> {
    if key_raw.len() != 32 {
        return Err(Fmd1Error::InvalidKeyLength(key_raw.len()));
    }
    if bytes.len() < 3 {
        return Err(Fmd1Error::Truncated);
    }
    if bytes[0] != FMD1_VERSION {
        return Err(Fmd1Error::UnknownVersion(bytes[0]));
    }
    let flags = bytes[1];
    let key_id_len = bytes[2] as usize;
    if key_id_len == 0 {
        return Err(Fmd1Error::InvalidKeyId(0));
    }
    let head_end = 3 + key_id_len;
    let nonce_end = head_end + 12;
    if bytes.len() < nonce_end + 16 {
        return Err(Fmd1Error::Truncated);
    }
    let head = &bytes[..head_end];
    let key_id = String::from_utf8(bytes[3..head_end].to_vec())?;
    let nonce = aead::Nonce::try_assume_unique_for_key(&bytes[head_end..nonce_end])
        .map_err(|_| Fmd1Error::Truncated)?;
    let aad = build_aad(head, slot, note_version);
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, key_raw)
        .map_err(|_| Fmd1Error::InvalidKeyLength(key_raw.len()))?;
    let key = aead::LessSafeKey::new(unbound);
    let mut data = bytes[nonce_end..].to_vec();
    let plain = key
        .open_in_place(nonce, aead::Aad::from(aad), &mut data)
        .map_err(|_| Fmd1Error::AuthFailed)?;

    let plaintext = if flags & FLAG_GZIP != 0 {
        let mut out = Vec::new();
        GzDecoder::new(&*plain).read_to_end(&mut out)?;
        out
    } else {
        plain.to_vec()
    };
    Ok(OpenResult { key_id, plaintext })
}

pub fn create_keyring(
    passphrase: &str,
    recovery_key_raw: &[u8],
    umk_raw: &[u8],
    salt: &[u8],
    iterations: u32,
) -> Result<Keyring, Fmd1Error> {
    let pass_kek = derive_passphrase_key(passphrase, salt, iterations)?;
    let rec_kek = derive_recovery_key(recovery_key_raw)?;
    let by_passphrase = seal(&pass_kek, umk_raw, "umk", "wrap/umk", 0, false)?;
    let by_recovery = seal(&rec_kek, umk_raw, "umk", "wrap/umk", 0, false)?;
    Ok(Keyring {
        v: 1,
        kdf: KdfParams {
            name: KDF_NAME.to_string(),
            iterations,
            salt: to_b64(salt),
        },
        umk: KeyringUmk {
            by_passphrase: to_b64(&by_passphrase),
            by_recovery: to_b64(&by_recovery),
        },
    })
}

pub fn unlock_keyring_with_passphrase(
    keyring: &Keyring,
    passphrase: &str,
) -> Result<Vec<u8>, Fmd1Error> {
    if keyring.v != 1 {
        return Err(Fmd1Error::UnsupportedKeyringVersion(keyring.v));
    }
    if keyring.kdf.name != KDF_NAME {
        return Err(Fmd1Error::UnsupportedKdf(keyring.kdf.name.clone()));
    }
    let salt = from_b64(&keyring.kdf.salt)?;
    let kek = derive_passphrase_key(passphrase, &salt, keyring.kdf.iterations)?;
    let wrapped = from_b64(&keyring.umk.by_passphrase)?;
    Ok(open(&kek, &wrapped, "wrap/umk", 0)?.plaintext)
}

pub fn unlock_keyring_with_recovery_key(
    keyring: &Keyring,
    recovery_key_raw: &[u8],
) -> Result<Vec<u8>, Fmd1Error> {
    if keyring.v != 1 {
        return Err(Fmd1Error::UnsupportedKeyringVersion(keyring.v));
    }
    let kek = derive_recovery_key(recovery_key_raw)?;
    let wrapped = from_b64(&keyring.umk.by_recovery)?;
    Ok(open(&kek, &wrapped, "wrap/umk", 0)?.plaintext)
}

fn grant_kek(shared: &[u8], epk: &[u8], recipient_public_raw: &[u8]) -> Result<[u8; 32], Fmd1Error> {
    let mut salt = Vec::with_capacity(epk.len() + recipient_public_raw.len());
    salt.extend_from_slice(epk);
    salt.extend_from_slice(recipient_public_raw);
    let mut kek = [0u8; 32];
    hkdf::Salt::new(hkdf::HKDF_SHA256, &salt)
        .extract(shared)
        .expand(&[b"fmd1 grant"], RawLen(32))
        .map_err(|_| Fmd1Error::AuthFailed)?
        .fill(&mut kek)
        .map_err(|_| Fmd1Error::AuthFailed)?;
    Ok(kek)
}

pub fn grant_to(
    recipient_public_raw: &[u8],
    key_raw: &[u8],
    key_id: &str,
    slot: &str,
) -> Result<Grant, Fmd1Error> {
    let peer = p256::PublicKey::from_sec1_bytes(recipient_public_raw).map_err(|_| Fmd1Error::P256)?;
    let eph_bytes = random_bytes::<32>()?;
    let ephemeral = p256::SecretKey::from_slice(&eph_bytes).map_err(|_| Fmd1Error::P256)?;
    let epk = ephemeral.public_key().to_encoded_point(false);
    let shared = p256::ecdh::diffie_hellman(ephemeral.to_nonzero_scalar(), peer.as_affine());
    let kek = grant_kek(shared.raw_secret_bytes(), epk.as_bytes(), recipient_public_raw)?;
    let ck = seal(&kek, key_raw, key_id, slot, 0, false)?;
    Ok(Grant {
        epk: to_b64(epk.as_bytes()),
        ck: to_b64(&ck),
    })
}

pub fn open_grant(
    recipient_private_raw: &[u8],
    grant: &Grant,
    slot: &str,
) -> Result<OpenResult, Fmd1Error> {
    let secret = p256::SecretKey::from_slice(recipient_private_raw).map_err(|_| Fmd1Error::P256)?;
    let epk = from_b64(&grant.epk)?;
    let peer = p256::PublicKey::from_sec1_bytes(&epk).map_err(|_| Fmd1Error::P256)?;
    let shared = p256::ecdh::diffie_hellman(secret.to_nonzero_scalar(), peer.as_affine());
    let pub_raw = secret.public_key().to_encoded_point(false);
    let kek = grant_kek(shared.raw_secret_bytes(), &epk, pub_raw.as_bytes())?;
    open(&kek, &from_b64(&grant.ck)?, slot, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn fixture_path() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/fmd1.json")
    }

    fn load_fixture() -> Value {
        let text = std::fs::read_to_string(fixture_path()).expect("read tests/fixtures/fmd1.json");
        serde_json::from_str(&text).expect("parse fixture json")
    }

    #[test]
    fn reads_shared_fixture_and_rejects_bad_inputs() {
        let f = load_fixture();
        let ck = from_b64(f["ck"].as_str().unwrap()).unwrap();
        let umk_expected = from_b64(f["umk"].as_str().unwrap()).unwrap();
        let recovery_key = from_b64(f["recoveryKey"].as_str().unwrap()).unwrap();
        let key_id = f["keyId"].as_str().unwrap();
        let note_id = f["noteId"].as_str().unwrap();
        let note_version = f["noteVersion"].as_u64().unwrap();
        let slot = f["slot"].as_str().unwrap();
        let plaintext = f["plaintext"].as_str().unwrap().as_bytes();
        let passphrase = f["passphrase"].as_str().unwrap();
        let passphrase_norm = f["passphraseNormalized"].as_str().unwrap();

        assert_eq!(normalize_passphrase(passphrase), passphrase_norm);

        // Plain & gzip envelopes from fixture
        let env_plain = from_b64(f["envelopePlain"].as_str().unwrap()).unwrap();
        let env_gzip = from_b64(f["envelopeGzip"].as_str().unwrap()).unwrap();
        assert_eq!(peek_key_id(&env_plain).unwrap(), key_id);
        assert_eq!(peek_key_id(&env_gzip).unwrap(), key_id);

        let r_plain = open(&ck, &env_plain, slot, note_version).unwrap();
        assert_eq!(r_plain.key_id, key_id);
        assert_eq!(r_plain.plaintext, plaintext);

        let r_gzip = open(&ck, &env_gzip, slot, note_version).unwrap();
        assert_eq!(r_gzip.key_id, key_id);
        assert_eq!(r_gzip.plaintext, plaintext);

        // Reject tampering, wrong slot, wrong noteVersion, wrong key
        let mut tampered = env_plain.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        assert!(open(&ck, &tampered, slot, note_version).is_err());
        assert!(open(&ck, &env_plain, "other/body", note_version).is_err());
        assert!(open(&ck, &env_plain, slot, note_version + 1).is_err());
        let mut wrong_key = ck.clone();
        wrong_key[0] ^= 0xff;
        assert!(open(&wrong_key, &env_plain, slot, note_version).is_err());

        // Keyring: both passphrase (non-NFKC & NFKC) and recovery key
        let keyring: Keyring = serde_json::from_value(f["keyring"].clone()).unwrap();
        assert_eq!(keyring.kdf.iterations, PBKDF2_ITERATIONS);
        assert_eq!(
            unlock_keyring_with_passphrase(&keyring, passphrase).unwrap(),
            umk_expected
        );
        assert_eq!(
            unlock_keyring_with_passphrase(&keyring, passphrase_norm).unwrap(),
            umk_expected
        );
        assert!(unlock_keyring_with_passphrase(&keyring, "wrong passphrase").is_err());
        assert_eq!(
            unlock_keyring_with_recovery_key(&keyring, &recovery_key).unwrap(),
            umk_expected
        );

        // P-256 grant
        let recipient_priv = from_b64(f["recipient"]["privateKey"].as_str().unwrap()).unwrap();
        let recipient_uid = f["recipient"]["uid"].as_str().unwrap();
        let grant_slot = format!("grant/{note_id}/{recipient_uid}");
        let grant: Grant = serde_json::from_value(f["grant"].clone()).unwrap();
        let granted = open_grant(&recipient_priv, &grant, &grant_slot).unwrap();
        assert_eq!(granted.key_id, key_id);
        assert_eq!(granted.plaintext, ck);
        assert!(open_grant(&recipient_priv, &grant, "grant/other/agent").is_err());
    }

    #[test]
    fn writes_and_reopens_all_structures() {
        let f = load_fixture();
        let ck = from_b64(f["ck"].as_str().unwrap()).unwrap();
        let umk = from_b64(f["umk"].as_str().unwrap()).unwrap();
        let recovery_key = from_b64(f["recoveryKey"].as_str().unwrap()).unwrap();
        let salt = from_b64(f["keyring"]["kdf"]["salt"].as_str().unwrap()).unwrap();
        let key_id = f["keyId"].as_str().unwrap();
        let note_id = f["noteId"].as_str().unwrap();
        let note_version = f["noteVersion"].as_u64().unwrap();
        let slot = f["slot"].as_str().unwrap();
        let plaintext = f["plaintext"].as_str().unwrap().as_bytes();
        let passphrase = f["passphrase"].as_str().unwrap();
        let recipient_pub = from_b64(f["recipient"]["publicKey"].as_str().unwrap()).unwrap();
        let recipient_priv = from_b64(f["recipient"]["privateKey"].as_str().unwrap()).unwrap();
        let recipient_uid = f["recipient"]["uid"].as_str().unwrap();
        let grant_slot = format!("grant/{note_id}/{recipient_uid}");

        let sealed_plain = seal(&ck, plaintext, key_id, slot, note_version, false).unwrap();
        assert_eq!(open(&ck, &sealed_plain, slot, note_version).unwrap().plaintext, plaintext);

        let sealed_gzip = seal(&ck, plaintext, key_id, slot, note_version, true).unwrap();
        assert_eq!(open(&ck, &sealed_gzip, slot, note_version).unwrap().plaintext, plaintext);

        let kr = create_keyring(passphrase, &recovery_key, &umk, &salt, 1_000).unwrap();
        assert_eq!(unlock_keyring_with_passphrase(&kr, passphrase).unwrap(), umk);
        assert_eq!(unlock_keyring_with_recovery_key(&kr, &recovery_key).unwrap(), umk);

        let grant = grant_to(&recipient_pub, &ck, key_id, &grant_slot).unwrap();
        assert_eq!(open_grant(&recipient_priv, &grant, &grant_slot).unwrap().plaintext, ck);
    }
}
