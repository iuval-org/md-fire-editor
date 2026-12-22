//! Spike #27: reads the `fmd1` envelope from Rust, by both key paths.
//! stdin: { noteId, passphrase, markdown, grant: { epk, ck }, agentUid, agentKey }
use std::io::Read;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ring::{aead, hkdf, pbkdf2};
use serde_json::Value;

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_else(|| panic!("missing {name}"))
}
fn b64(text: &str) -> Vec<u8> {
    B64.decode(text).expect("base64")
}

fn open(key: &[u8], bytes: &[u8], context: &str) -> Vec<u8> {
    assert_eq!(bytes[0], 1, "envelope version");
    let mut aad = bytes[..2].to_vec();
    aad.extend_from_slice(format!("fmd1\n{context}").as_bytes());
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, key).unwrap());
    let nonce = aead::Nonce::try_assume_unique_for_key(&bytes[2..14]).unwrap();
    let mut data = bytes[14..].to_vec();
    let plain = key.open_in_place(nonce, aead::Aad::from(aad), &mut data).expect("tag mismatch");
    if bytes[1] & 1 == 0 {
        return plain.to_vec();
    }
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(&*plain).read_to_end(&mut out).expect("gzip");
    out
}

/// Account path: passphrase -> UMK -> CK. Only `ring`.
fn from_passphrase(header: &Value, passphrase: &str, note: &str) -> Vec<u8> {
    let mut kek = [0u8; 32];
    let rounds = std::num::NonZeroU32::new(header["it"].as_u64().unwrap() as u32).unwrap();
    // The real client must NFKC-normalise first; the spike passphrase is ASCII.
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, rounds, &b64(field(header, "salt")), passphrase.as_bytes(), &mut kek);
    let umk = open(&kek, &b64(field(header, "umk")), "wrap/umk");
    open(&umk, &b64(field(header, "ck")), &format!("wrap/ck/{note}"))
}

/// Grant path: a stored P-256 key. `p256` does the ECDH, `ring` the rest.
fn from_grant(grant: &Value, secret: &[u8], note: &str, uid: &str) -> Vec<u8> {
    use p256::elliptic_curve::sec1::ToEncodedPoint;
    let secret = p256::SecretKey::from_slice(secret).expect("private key");
    let epk = b64(field(grant, "epk"));
    let peer = p256::PublicKey::from_sec1_bytes(&epk).expect("ephemeral key");
    let shared = p256::ecdh::diffie_hellman(secret.to_nonzero_scalar(), peer.as_affine());
    let salt = [&epk[..], secret.public_key().to_encoded_point(false).as_bytes()].concat();
    let mut kek = [0u8; 32];
    hkdf::Salt::new(hkdf::HKDF_SHA256, &salt)
        .extract(shared.raw_secret_bytes())
        .expand(&[b"fmd1 grant"], hkdf::HKDF_SHA256)
        .unwrap()
        .fill(&mut kek)
        .unwrap();
    open(&kek, &b64(field(grant, "ck")), &format!("grant/{note}/{uid}"))
}

fn main() {
    let input: Value = serde_json::from_reader(std::io::stdin()).expect("json");
    let note = field(&input, "noteId");
    let mut parts = field(&input, "markdown").split(':').skip(1);
    let header: Value = serde_json::from_slice(&b64(parts.next().unwrap())).unwrap();
    let body = b64(parts.next().unwrap());
    let context = format!("{note}/body");

    let account = open(&from_passphrase(&header, field(&input, "passphrase"), note), &body, &context);
    let granted = from_grant(&input["grant"], &b64(field(&input, "agentKey")), note, field(&input, "agentUid"));
    assert_eq!(account, open(&granted, &body, &context), "both key paths must read the same text");
    print!("{}", String::from_utf8(account).unwrap());
}
