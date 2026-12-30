//! Device P-256 key pair, grant storage, and `fmd1` helpers for encrypted
//! folders and notes on desktop.
//!
//! Uses the same `~/.config/firemd/secrets.json` (mode `0o600`) format as
//! `agent/device-grant.mjs` and `agent/keychain.mjs` so keys granted through
//! either flow work seamlessly across CLI and desktop.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use p256::elliptic_curve::sec1::ToEncodedPoint;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth;
use crate::error::{AppError, Result};
use crate::fmd1::{self, Grant};
use crate::i18n;

const DEVICE_KEY_ACCOUNT: &str = "device-p256-keypair";
const GRANTED_KEYS_ACCOUNT: &str = "granted-keys";
const GZIP_THRESHOLD_BYTES: usize = 1024;
const MIN_FMD1_CHARS: usize = 44;

pub const UMK_GRANT_SLOT: &str = "grant/umk";

pub fn folder_grant_slot(folder_id: &str) -> String {
    format!("grant/fk/{folder_id}")
}

pub fn valid_grant_slot(slot: &str) -> bool {
    slot == UMK_GRANT_SLOT || slot.strip_prefix("grant/fk/").is_some_and(|id| !id.is_empty())
}

pub fn secrets_path() -> PathBuf {
    auth::config_dir().join("secrets.json")
}

/// Format SHA-256(publicKeyRaw) first 8 bytes as `XXXX-XXXX-XXXX-XXXX`.
pub fn device_key_fingerprint(public_key_raw: &[u8]) -> String {
    let digest = Sha256::digest(public_key_raw);
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02X}")).collect();
    format!(
        "{}-{}-{}-{}",
        &hex[0..4],
        &hex[4..8],
        &hex[8..12],
        &hex[12..16]
    )
}

/// Structural check matching `isFmd1()` in `firestore.rules` and `server/src/core.mjs`.
pub fn is_fmd1_string(value: &str) -> bool {
    if value.len() < MIN_FMD1_CHARS {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes[0] != b'A' || bytes[1] != b'Q' || !(b'A'..=b'H').contains(&bytes[2]) {
        return false;
    }
    let mut eq_seen = 0usize;
    for &b in &bytes[3..] {
        if b == b'=' {
            eq_seen += 1;
            if eq_seen > 2 {
                return false;
            }
        } else if eq_seen > 0 {
            return false;
        } else if !(b.is_ascii_alphanumeric() || b == b'+' || b == b'/') {
            return false;
        }
    }
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredKeyPair {
    #[serde(rename = "publicKeyB64")]
    public_key_b64: String,
    #[serde(rename = "privateKeyB64")]
    private_key_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredGrantEntry {
    #[serde(rename = "keyB64")]
    key_b64: String,
    #[serde(rename = "savedAt", default)]
    saved_at: String,
}

#[derive(Debug, Clone)]
pub struct DeviceKeyPair {
    pub public_key: Vec<u8>,
    pub private_key: [u8; 32],
}

impl DeviceKeyPair {
    pub fn generate() -> Result<Self> {
        let priv_bytes = fmd1::random_key().map_err(|e| AppError::Locked(e.to_string()))?;
        let secret = p256::SecretKey::from_slice(&priv_bytes)
            .map_err(|_| AppError::Locked("failed to generate P-256 device key".into()))?;
        let pub_raw = secret.public_key().to_encoded_point(false);
        Ok(Self {
            public_key: pub_raw.as_bytes().to_vec(),
            private_key: priv_bytes,
        })
    }

    pub fn from_raw(public_key: Vec<u8>, private_key: &[u8]) -> Result<Self> {
        let priv_arr = to_key_array(private_key)?;
        Ok(Self {
            public_key,
            private_key: priv_arr,
        })
    }

    pub fn public_key_b64(&self) -> String {
        fmd1::to_b64(&self.public_key)
    }

    pub fn fingerprint(&self) -> String {
        device_key_fingerprint(&self.public_key)
    }

    pub fn load_or_create_at(path: &Path) -> Result<Self> {
        let mut store = read_secrets_map(path);
        if let Some(raw) = store.get(DEVICE_KEY_ACCOUNT) {
            if let Ok(parsed) = serde_json::from_str::<StoredKeyPair>(raw) {
                if let (Ok(pub_raw), Ok(priv_raw)) = (
                    fmd1::from_b64(&parsed.public_key_b64),
                    fmd1::from_b64(&parsed.private_key_b64),
                ) {
                    if let Ok(pair) = Self::from_raw(pub_raw, &priv_raw) {
                        return Ok(pair);
                    }
                }
            }
        }
        let pair = Self::generate()?;
        let encoded = serde_json::to_string(&StoredKeyPair {
            public_key_b64: pair.public_key_b64(),
            private_key_b64: fmd1::to_b64(&pair.private_key),
        })?;
        store.insert(DEVICE_KEY_ACCOUNT.to_string(), encoded);
        write_secrets_map(path, &store)?;
        Ok(pair)
    }

    pub fn open_grant(&self, slot: &str, grant: &Grant) -> Result<[u8; 32]> {
        if !valid_grant_slot(slot) {
            return Err(AppError::Locked(format!("invalid grant slot: {slot}")));
        }
        let opened = fmd1::open_grant(&self.private_key, grant, slot)
            .map_err(|e| AppError::Locked(format!("failed to open device grant: {e}")))?;
        to_key_array(&opened.plaintext)
    }
}

#[derive(Debug, Clone, Default)]
pub struct KeyStore {
    granted: BTreeMap<String, [u8; 32]>,
}

impl KeyStore {
    pub fn load() -> Self {
        Self::load_from(&secrets_path())
    }

    pub fn load_from(path: &Path) -> Self {
        let map = read_secrets_map(path);
        let Some(raw) = map.get(GRANTED_KEYS_ACCOUNT) else {
            return Self::default();
        };
        let Ok(entries) = serde_json::from_str::<BTreeMap<String, StoredGrantEntry>>(raw) else {
            return Self::default();
        };
        let mut granted = BTreeMap::new();
        for (slot, entry) in entries {
            if !valid_grant_slot(&slot) {
                continue;
            }
            if let Ok(bytes) = fmd1::from_b64(&entry.key_b64) {
                if let Ok(arr) = to_key_array(&bytes) {
                    granted.insert(slot, arr);
                }
            }
        }
        Self { granted }
    }

    pub fn from_granted_keys(granted: BTreeMap<String, [u8; 32]>) -> Self {
        Self { granted }
    }

    pub fn with_grant(mut self, slot: impl Into<String>, key: [u8; 32]) -> Self {
        self.granted.insert(slot.into(), key);
        self
    }

    pub fn save_granted_key(path: &Path, slot: &str, key_raw: &[u8; 32]) -> Result<()> {
        if !valid_grant_slot(slot) {
            return Err(AppError::Locked(format!("invalid grant slot: {slot}")));
        }
        let mut store = read_secrets_map(path);
        let mut entries: BTreeMap<String, StoredGrantEntry> = store
            .get(GRANTED_KEYS_ACCOUNT)
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or_default();
        entries.insert(
            slot.to_string(),
            StoredGrantEntry {
                key_b64: fmd1::to_b64(key_raw),
                saved_at: now_ms_string(),
            },
        );
        store.insert(GRANTED_KEYS_ACCOUNT.to_string(), serde_json::to_string(&entries)?);
        write_secrets_map(path, &store)
    }

    pub fn accept_and_save_grant(path: &Path, slot: &str, grant: &Grant) -> Result<[u8; 32]> {
        let pair = DeviceKeyPair::load_or_create_at(path)?;
        let key_raw = pair.open_grant(slot, grant)?;
        Self::save_granted_key(path, slot, &key_raw)?;
        Ok(key_raw)
    }

    pub fn umk(&self) -> Option<&[u8; 32]> {
        self.granted.get(UMK_GRANT_SLOT)
    }

    pub fn folder_key(&self, folder_id: &str, encrypted_key: Option<&str>) -> Option<[u8; 32]> {
        if let Some(fk) = self.granted.get(&folder_grant_slot(folder_id)) {
            return Some(*fk);
        }
        let umk = self.umk()?;
        let wrapped = encrypted_key?;
        open_folder_key(umk, folder_id, wrapped).ok()
    }

    pub fn note_key(
        &self,
        folder_id: &str,
        folder_encrypted_key: Option<&str>,
        note_id: &str,
        note_encrypted_key: &str,
    ) -> Result<[u8; 32]> {
        let fk = self
            .folder_key(folder_id, folder_encrypted_key)
            .ok_or_else(|| AppError::Locked(i18n::t("error.locked")))?;
        open_note_key(&fk, note_id, note_encrypted_key)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteMetaPayload {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

fn to_key_array(bytes: &[u8]) -> Result<[u8; 32]> {
    bytes
        .try_into()
        .map_err(|_| AppError::Locked(format!("expected 32-byte key, got {}", bytes.len())))
}

pub fn open_folder_key(umk: &[u8; 32], folder_id: &str, encrypted_key: &str) -> Result<[u8; 32]> {
    let wrapped =
        fmd1::from_b64(encrypted_key).map_err(|e| AppError::Locked(e.to_string()))?;
    let opened = fmd1::open(umk, &wrapped, &format!("wrap/fk/{folder_id}"), 0)
        .map_err(|e| AppError::Locked(e.to_string()))?;
    to_key_array(&opened.plaintext)
}

pub fn wrap_folder_key(umk: &[u8; 32], folder_id: &str, fk: &[u8; 32]) -> Result<String> {
    let sealed = fmd1::seal(umk, fk, "umk", &format!("wrap/fk/{folder_id}"), 0, false)
        .map_err(|e| AppError::Locked(e.to_string()))?;
    Ok(fmd1::to_b64(&sealed))
}

pub fn seal_folder_name(fk: &[u8; 32], folder_id: &str, name: &str) -> Result<String> {
    let sealed = fmd1::seal(
        fk,
        name.as_bytes(),
        &format!("{folder_id}:1"),
        &format!("{folder_id}/name"),
        0,
        false,
    )
    .map_err(|e| AppError::Locked(e.to_string()))?;
    Ok(fmd1::to_b64(&sealed))
}

pub fn open_folder_name(fk: &[u8; 32], folder_id: &str, encrypted_name: &str) -> Result<String> {
    let raw = fmd1::from_b64(encrypted_name).map_err(|e| AppError::Locked(e.to_string()))?;
    let opened = fmd1::open(fk, &raw, &format!("{folder_id}/name"), 0)
        .map_err(|e| AppError::Locked(e.to_string()))?;
    String::from_utf8(opened.plaintext).map_err(|e| AppError::Locked(e.to_string()))
}

pub fn wrap_note_key(
    fk: &[u8; 32],
    folder_id: &str,
    note_id: &str,
    ck: &[u8; 32],
) -> Result<String> {
    let sealed = fmd1::seal(
        fk,
        ck,
        &format!("{folder_id}:1"),
        &format!("wrap/ck/{note_id}"),
        0,
        false,
    )
    .map_err(|e| AppError::Locked(e.to_string()))?;
    Ok(fmd1::to_b64(&sealed))
}

pub fn open_note_key(fk: &[u8; 32], note_id: &str, encrypted_key: &str) -> Result<[u8; 32]> {
    let wrapped = fmd1::from_b64(encrypted_key).map_err(|e| AppError::Locked(e.to_string()))?;
    let opened = fmd1::open(fk, &wrapped, &format!("wrap/ck/{note_id}"), 0)
        .map_err(|e| AppError::Locked(e.to_string()))?;
    to_key_array(&opened.plaintext)
}

pub fn seal_note_meta(ck: &[u8; 32], note_id: &str, meta: &NoteMetaPayload) -> Result<String> {
    let plain = serde_json::to_vec(meta)?;
    let sealed = fmd1::seal(
        ck,
        &plain,
        &format!("{note_id}:1"),
        &format!("{note_id}/meta"),
        0,
        false,
    )
    .map_err(|e| AppError::Locked(e.to_string()))?;
    Ok(fmd1::to_b64(&sealed))
}

pub fn open_note_meta(
    ck: &[u8; 32],
    note_id: &str,
    encrypted_meta: &str,
) -> Result<NoteMetaPayload> {
    let raw = fmd1::from_b64(encrypted_meta).map_err(|e| AppError::Locked(e.to_string()))?;
    let opened = fmd1::open(ck, &raw, &format!("{note_id}/meta"), 0)
        .map_err(|e| AppError::Locked(e.to_string()))?;
    serde_json::from_slice(&opened.plaintext).map_err(|e| AppError::Locked(e.to_string()))
}

pub fn seal_note_body(ck: &[u8; 32], note_id: &str, markdown: &str) -> Result<String> {
    let plain = markdown.as_bytes();
    let sealed = fmd1::seal(
        ck,
        plain,
        &format!("{note_id}:1"),
        &format!("{note_id}/body"),
        0,
        plain.len() > GZIP_THRESHOLD_BYTES,
    )
    .map_err(|e| AppError::Locked(e.to_string()))?;
    Ok(fmd1::to_b64(&sealed))
}

pub fn open_note_body(ck: &[u8; 32], note_id: &str, envelope_b64: &str) -> Result<String> {
    let raw = fmd1::from_b64(envelope_b64).map_err(|e| AppError::Locked(e.to_string()))?;
    let opened = fmd1::open(ck, &raw, &format!("{note_id}/body"), 0)
        .map_err(|e| AppError::Locked(e.to_string()))?;
    String::from_utf8(opened.plaintext).map_err(|e| AppError::Locked(e.to_string()))
}

fn read_secrets_map(path: &Path) -> BTreeMap<String, String> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write_secrets_map(path: &Path, map: &BTreeMap<String, String>) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut body = serde_json::to_string_pretty(map)?;
    body.push('\n');
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(body.as_bytes())?;
        // Ensure an already-existing file with wider permissions is tightened.
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(path, body)?;
    }
    Ok(())
}

fn now_ms_string() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_secrets(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "firemd-grants-{label}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("secrets.json")
    }

    #[test]
    fn device_keypair_accepts_and_persists_folder_grant() {
        let path = temp_secrets("accept");
        let pair = DeviceKeyPair::load_or_create_at(&path).unwrap();
        let reloaded = DeviceKeyPair::load_or_create_at(&path).unwrap();
        assert_eq!(pair.public_key, reloaded.public_key);
        assert_eq!(pair.fingerprint(), reloaded.fingerprint());
        assert_eq!(pair.fingerprint().len(), 19);

        let fk = fmd1::random_key().unwrap();
        let slot = folder_grant_slot("f-secret");
        let grant = fmd1::grant_to(&pair.public_key, &fk, "f-secret:1", &slot).unwrap();

        let opened = KeyStore::accept_and_save_grant(&path, &slot, &grant).unwrap();
        assert_eq!(opened, fk);

        let loaded = KeyStore::load_from(&path);
        assert_eq!(loaded.folder_key("f-secret", None), Some(fk));
        assert_eq!(loaded.folder_key("f-other", None), None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn umk_grant_unwraps_folder_and_note_envelopes() {
        let umk = fmd1::random_key().unwrap();
        let fk = fmd1::random_key().unwrap();
        let ck = fmd1::random_key().unwrap();

        let enc_fk = wrap_folder_key(&umk, "f1", &fk).unwrap();
        let enc_name = seal_folder_name(&fk, "f1", "Private Notes").unwrap();
        let enc_ck = wrap_note_key(&fk, "f1", "n1", &ck).unwrap();
        let meta = NoteMetaPayload {
            title: "Secret title".into(),
            tags: vec!["private".into()],
        };
        let enc_meta = seal_note_meta(&ck, "n1", &meta).unwrap();
        let body_text = "# Secret\n\n".to_string() + &"lorem ipsum ".repeat(120);
        let enc_body = seal_note_body(&ck, "n1", &body_text).unwrap();

        assert!(is_fmd1_string(&enc_body));
        assert!(is_fmd1_string(&enc_meta));
        assert!(!is_fmd1_string("plain markdown text"));

        let store = KeyStore::default().with_grant(UMK_GRANT_SLOT, umk);
        let unwrapped_fk = store.folder_key("f1", Some(&enc_fk)).unwrap();
        assert_eq!(unwrapped_fk, fk);
        assert_eq!(open_folder_name(&unwrapped_fk, "f1", &enc_name).unwrap(), "Private Notes");

        let unwrapped_ck = store.note_key("f1", Some(&enc_fk), "n1", &enc_ck).unwrap();
        assert_eq!(unwrapped_ck, ck);
        assert_eq!(open_note_meta(&unwrapped_ck, "n1", &enc_meta).unwrap(), meta);
        assert_eq!(open_note_body(&unwrapped_ck, "n1", &enc_body).unwrap(), body_text);
    }

    #[test]
    fn wrong_slot_or_missing_grant_fails_closed() {
        let path = temp_secrets("wrong-slot");
        let pair = DeviceKeyPair::load_or_create_at(&path).unwrap();
        let fk = fmd1::random_key().unwrap();
        let grant = fmd1::grant_to(&pair.public_key, &fk, "f1:1", "grant/fk/f1").unwrap();
        assert!(pair.open_grant("grant/fk/f2", &grant).is_err());
        assert!(pair.open_grant("bad/slot", &grant).is_err());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
