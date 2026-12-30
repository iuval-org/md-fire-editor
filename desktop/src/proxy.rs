//! Cliente del proxy prepago (Cloud Run) para el push del escritorio.
//!
//! El motor deja de escribir `notes/{id}/body/main` directo a Firestore: con
//! `config/proxy.enforced` esa escritura está denegada, y además así la
//! operación pasa por el medidor (cuota gratuita, saldo y stock de storage).
//! Las lecturas siguen yendo por Firestore: nunca se cobran (D9).
//!
//! El `opId` se deriva del contenido que se envía, así un reintento del mismo
//! payload no se cobra dos veces y un contenido distinto usa un id nuevo.
//! `expectedVersion` es la precondición: si la nota cambió entre la lectura y
//! el envío, el proxy responde `409` en vez de pisar la edición de otro.
//!
//! Ver `docs/proxy.md` §2 y `docs/prepaid-usage-model.md` §5.2.

use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value as Json};

use crate::error::{AppError, QuotaWall, Result};
use crate::i18n;
use crate::model::{etag_of, NoteBody, NoteKind, NoteMeta, NoteWrite};

/// URL por defecto: el mismo origen del sitio, que tiene la rewrite de
/// `firebase.json` (`/api/**` → Cloud Run). `FIREMD_PROXY_URL` la pisa, por
/// ejemplo para apuntar a la URL del servicio cuando la rewrite no streamea.
pub const DEFAULT_PROXY_URL: &str = "https://md-sync-app.web.app/api";

pub fn base_url() -> String {
    std::env::var("FIREMD_PROXY_URL")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_PROXY_URL.to_string())
}

/// Quien escribe el cuerpo en la nube. El motor no sabe que hay HTTP detrás:
/// los tests del push metrado usan un escritor en memoria.
pub trait BodyWriter {
    /// Sube el cuerpo completo de una nota. `version` es la que tiene que quedar
    /// escrita; la precondición viaja en `note.version`.
    fn put_body(&self, note: &NoteMeta, markdown: &str, version: i64) -> Result<Receipt>;

    /// Sube el cuerpo cifrado (`fmd1`) de una nota encriptada. `opId` se deriva
    /// del ciphertext (nunca del plaintext) y `tags` va vacío.
    fn put_encrypted_body(
        &self,
        _note: &NoteMeta,
        _ciphertext: &str,
        _version: i64,
        _encrypted_meta: Option<&str>,
    ) -> Result<Receipt> {
        Err(AppError::Proxy(i18n::t("backend.encryptedUnsupported")))
    }
}

/// Recibo de una operación del proxy (`docs/proxy.md` §2).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Receipt {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub idempotent: bool,
    #[serde(rename = "chargeUsd", default)]
    pub charge_usd: f64,
    #[serde(rename = "balanceUsd", default)]
    pub balance_usd: f64,
    /// `free` | `paid` | `low` | `subscribed` | `free-exhausted` | …
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub subscribed: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct Allowance {
    #[serde(rename = "renewsAt", default)]
    renews_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct Rejection {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(rename = "renewsAt", default)]
    renews_at: Option<String>,
    #[serde(default)]
    allowance: Option<Allowance>,
    #[serde(default)]
    version: Option<i64>,
}

/// `opId` estable por payload: mismo contenido y misma base → mismo id.
pub fn op_id(note_id: &str, version: i64, markdown: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(note_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(version.to_string().as_bytes());
    hasher.update(b"\0");
    hasher.update(markdown.as_bytes());
    hasher
        .finalize()
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `opId` derived from ciphertext bytes for encrypted notes (§7.3 of
/// `docs/encryption-plan.md`). Hashing plaintext would let the server confirm
/// a content guess; callers keep the sealed payload so retries reuse this id.
pub fn op_id_for_ciphertext(note_id: &str, version: i64, ciphertext: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"fmd1-op\0");
    hasher.update(note_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(version.to_string().as_bytes());
    hasher.update(b"\0");
    hasher.update(ciphertext.as_bytes());
    hasher
        .finalize()
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Techo del cuerpo que el cliente pide al proxy. El proxy lo recorta a 600.000
/// igual: un canvas guarda JSON y no se puede recortar, una nota sí.
fn max_chars(kind: NoteKind) -> i64 {
    match kind {
        NoteKind::Canvas => 600_000,
        NoteKind::Note => 250_000,
    }
}

pub struct ProxyClient {
    base: String,
    token: String,
    client: reqwest::blocking::Client,
}

impl ProxyClient {
    pub fn new(base: &str, token: &str) -> Result<Self> {
        Ok(Self {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            client: reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(45))
                .build()?,
        })
    }

    /// Con el mismo ID token que usa el store de Firestore: una sola sesión,
    /// una sola renovación (la hace `auth::id_token` al abrir el backend).
    fn request(&self, note_id: &str, payload: &Json) -> Result<Receipt> {
        let url = format!("{}/v1/notes/{note_id}/body", self.base);
        let response = self
            .client
            .post(&url)
            .bearer_auth(&self.token)
            .json(payload)
            .send()?;
        let status = response.status();
        let text = response.text().unwrap_or_default();
        let parsed: Json = if text.trim().is_empty() {
            Json::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Json::Null)
        };

        if status.is_success() {
            return Ok(serde_json::from_value(parsed).unwrap_or_default());
        }

        let rejection: Rejection = serde_json::from_value(parsed).unwrap_or_default();
        match status.as_u16() {
            // El muro: no se escribe nada. El archivo local queda pendiente.
            402 => Err(AppError::Quota(QuotaWall {
                state: rejection
                    .state
                    .or(rejection.error)
                    .unwrap_or_else(|| "no-funds".to_string()),
                renews_at: rejection
                    .renews_at
                    .or_else(|| rejection.allowance.and_then(|allowance| allowance.renews_at)),
            })),
            // La nota cambió después de leerla: gana la nube, se guarda la copia.
            409 => Err(AppError::Conflict {
                version: rejection.version,
            }),
            401 => Err(AppError::Auth(i18n::t("proxy.sessionRejected"))),
            403 => Err(AppError::Forbidden),
            404 => Err(AppError::NotFound(i18n::tf(
                "backend.noteNotFound",
                &[("id", note_id)],
            ))),
            _ => Err(AppError::Proxy(format!(
                "{} (HTTP {status})",
                rejection
                    .error
                    .unwrap_or_else(|| i18n::t("proxy.unexpectedResponse"))
            ))),
        }
    }
}

impl ProxyClient {
    /// Upload an already-sealed `fmd1` body envelope for an encrypted note.
    /// The caller must retain `ciphertext` across retries so `opId` stays stable.
    pub fn put_encrypted_body(
        &self,
        note: &NoteMeta,
        ciphertext: &str,
        version: i64,
        encrypted_meta: Option<&str>,
    ) -> Result<Receipt> {
        let mut body = json!({
            "markdown": ciphertext,
            "version": version,
            "expectedVersion": note.version,
            "maxChars": 600_000,
            "tags": [],
        });
        if let Some(meta) = encrypted_meta {
            body["encryptedMeta"] = json!(meta);
        }
        let payload = json!({
            "opId": op_id_for_ciphertext(&note.id, version, ciphertext),
            "body": body,
        });
        self.request(&note.id, &payload)
    }
}

impl BodyWriter for ProxyClient {
    fn put_body(&self, note: &NoteMeta, markdown: &str, version: i64) -> Result<Receipt> {
        if note.encrypted {
            return Err(AppError::Usage(
                "Refusing plaintext put_body for encrypted note".into(),
            ));
        }
        // Los tags denormalizados se recalculan al subir, igual que en el CLI y
        // que en el push directo de antes: la app web filtra por ese campo.
        let tags: Vec<String> = match note.kind {
            NoteKind::Canvas => Vec::new(),
            NoteKind::Note => crate::tags::extract_tags(markdown),
        };
        let payload = json!({
            "opId": op_id(&note.id, version, markdown),
            "body": {
                "markdown": markdown,
                "version": version,
                // Precondición: el proxy rechaza con 409 si la nota ya cambió.
                "expectedVersion": note.version,
                "maxChars": max_chars(note.kind),
                "tags": tags,
            },
        });
        self.request(&note.id, &payload)
    }

    fn put_encrypted_body(
        &self,
        note: &NoteMeta,
        ciphertext: &str,
        version: i64,
        encrypted_meta: Option<&str>,
    ) -> Result<Receipt> {
        let mut body = json!({
            "markdown": ciphertext,
            "version": version,
            "expectedVersion": note.version,
            "maxChars": 600_000,
            "tags": [],
        });
        if let Some(meta) = encrypted_meta {
            body["encryptedMeta"] = json!(meta);
        }
        let payload = json!({
            "opId": op_id_for_ciphertext(&note.id, version, ciphertext),
            "body": body,
        });
        self.request(&note.id, &payload)
    }
}

/// Igual que `push_body`, pero para notas encriptadas: verifica `expected_etag`
/// contra el plaintext actual, manda únicamente el envelope `fmd1` al proxy y
/// devuelve el nuevo etag calculado sobre el plaintext recién escrito.
pub fn push_encrypted_body(
    writer: &dyn BodyWriter,
    note: &NoteMeta,
    current_plain: &NoteBody,
    new_plain: &str,
    ciphertext: &str,
    encrypted_meta: Option<&str>,
    expected_etag: Option<&str>,
) -> Result<NoteWrite> {
    let actual = etag_of(&current_plain.markdown, note.version);
    if let Some(expected) = expected_etag {
        if expected != actual {
            return Err(AppError::Etag(actual));
        }
    }

    let version = note.version + 1;
    writer.put_encrypted_body(note, ciphertext, version, encrypted_meta)?;
    Ok(NoteWrite {
        id: note.id.clone(),
        etag: etag_of(new_plain, version),
    })
}

/// Deja el cuerpo escrito en la nube sin pisar una edición remota.
///
/// Primero compara el etag que tenía el archivo al bajarse con el del cuerpo
/// actual (`docs/proxy.md` §2): si no coincide, devuelve `Etag` y el push guarda
/// la copia de conflicto. El `expectedVersion` del proxy cubre la carrera entre
/// esa lectura y el envío.
pub fn push_body(
    writer: &dyn BodyWriter,
    note: &NoteMeta,
    current: &NoteBody,
    markdown: &str,
    expected_etag: Option<&str>,
) -> Result<NoteWrite> {
    if note.encrypted {
        return Err(AppError::Usage(
            "Refusing plaintext push_body for encrypted note".into(),
        ));
    }
    let actual = etag_of(&current.markdown, note.version);
    if let Some(expected) = expected_etag {
        if expected != actual {
            return Err(AppError::Etag(actual));
        }
    }

    let version = note.version + 1;
    writer.put_body(note, markdown, version)?;
    Ok(NoteWrite {
        id: note.id.clone(),
        etag: etag_of(markdown, version),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc::{channel, Receiver};

    /// Servidor HTTP de un solo request: alcanza para verificar el contrato del
    /// push (ruta, headers, payload) sin red externa ni dependencias nuevas.
    struct OneShot {
        base: String,
        request: Receiver<String>,
    }

    impl OneShot {
        fn start(status: u16, body: &'static str) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let (tx, request) = channel();
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    head.push_str(&line);
                    if line == "\r\n" {
                        break;
                    }
                }
                let length = head
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                let mut payload = vec![0u8; length];
                let _ = reader.read_exact(&mut payload);
                let _ = tx.send(format!("{head}{}", String::from_utf8_lossy(&payload)));

                let response = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            });
            Self {
                base: format!("http://127.0.0.1:{port}"),
                request,
            }
        }

        fn request(self) -> String {
            self.request.recv().unwrap()
        }
    }

    fn note() -> NoteMeta {
        NoteMeta {
            id: "n1".into(),
            title: "Ideas".into(),
            folder_id: Some("f1".into()),
            kind: NoteKind::Note,
            version: 4,
            update_time: None,
            encrypted: false,
            encrypted_key: None,
            encrypted_meta: None,
            locked: false,
        }
    }

    fn body() -> NoteBody {
        NoteBody {
            markdown: "remoto\n".into(),
            version: 4,
        }
    }

    #[derive(Default)]
    struct RecordingWriter {
        calls: RefCell<Vec<(String, i64, i64)>>,
        result: RefCell<Option<QuotaWall>>,
    }

    impl BodyWriter for RecordingWriter {
        fn put_body(&self, note: &NoteMeta, markdown: &str, version: i64) -> Result<Receipt> {
            self.calls
                .borrow_mut()
                .push((markdown.to_string(), version, note.version));
            if let Some(wall) = self.result.borrow().clone() {
                return Err(AppError::Quota(wall));
            }
            Ok(Receipt::default())
        }
    }

    #[test]
    fn push_body_manda_la_version_siguiente_y_la_precondicion() {
        let writer = RecordingWriter::default();
        let markdown = "editado\n";
        let expected = etag_of("remoto\n", 4);
        let written = push_body(&writer, &note(), &body(), markdown, Some(&expected)).unwrap();

        assert_eq!(written.etag, etag_of(markdown, 5));
        let calls = writer.calls.borrow();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, markdown);
        assert_eq!(calls[0].1, 5, "el proxy escribe la versión siguiente");
        assert_eq!(calls[0].2, 4, "la precondición es la versión leída");
    }

    #[test]
    fn push_body_con_etag_viejo_no_escribe_nada() {
        let writer = RecordingWriter::default();
        let error = push_body(&writer, &note(), &body(), "local\n", Some("3-viejo")).unwrap_err();

        assert!(error.is_etag(), "{error:?}");
        assert!(writer.calls.borrow().is_empty(), "no se gasta una operación");
    }

    #[test]
    fn push_body_rechaza_nota_cifrada_sin_escribir() {
        let writer = RecordingWriter::default();
        let mut encrypted = note();
        encrypted.encrypted = true;
        let expected = etag_of("remoto\n", 4);
        let error =
            push_body(&writer, &encrypted, &body(), "plaintext\n", Some(&expected)).unwrap_err();

        assert!(matches!(error, AppError::Usage(_)), "{error:?}");
        assert!(writer.calls.borrow().is_empty());
    }

    #[test]
    fn push_body_propaga_el_muro_de_cuota() {
        let writer = RecordingWriter::default();
        *writer.result.borrow_mut() = Some(QuotaWall {
            state: "pay-exhausted".into(),
            renews_at: Some("2026-11-24T00:00:00.000Z".into()),
        });
        let expected = etag_of("remoto\n", 4);
        let error = push_body(&writer, &note(), &body(), "local\n", Some(&expected)).unwrap_err();

        match error {
            AppError::Quota(wall) => assert_eq!(wall.state, "pay-exhausted"),
            other => panic!("esperaba cuota, llegó {other:?}"),
        }
    }

    #[test]
    fn el_op_id_es_estable_por_contenido() {
        assert_eq!(op_id("n1", 5, "hola"), op_id("n1", 5, "hola"));
        assert_ne!(op_id("n1", 5, "hola"), op_id("n1", 5, "hola\n"));
        assert_ne!(op_id("n1", 5, "hola"), op_id("n1", 6, "hola"));
        assert_ne!(op_id("n1", 5, "hola"), op_id("n2", 5, "hola"));
        // El proxy exige `[A-Za-z0-9_-]{8,64}`.
        assert_eq!(op_id("n1", 5, "hola").len(), 32);
    }

    #[test]
    fn el_cliente_manda_bearer_y_recibe_el_recibo() {
        let server = OneShot::start(
            200,
            r#"{"ok":true,"id":"abc","kind":"body","idempotent":false,"chargeUsd":0,"balanceUsd":5,"state":"free","subscribed":false,"allowance":{"renewsAt":"2026-11-24T00:00:00.000Z"}}"#,
        );
        let client = ProxyClient::new(&server.base, "id-token").unwrap();
        let receipt = client.put_body(&note(), "editado\n", 5).unwrap();
        assert_eq!(receipt.id, "abc");
        assert_eq!(receipt.state, "free");
        assert_eq!(receipt.balance_usd, 5.0);

        let request = server.request();
        assert!(request.starts_with("POST /v1/notes/n1/body HTTP/1.1"), "{request}");
        assert!(request.to_ascii_lowercase().contains("authorization: bearer id-token"), "{request}");
        assert!(request.contains(r#""expectedVersion":4"#), "{request}");
        assert!(request.contains(r#""version":5"#), "{request}");
        assert!(request.contains(r#""opId":""#), "{request}");
        assert!(request.contains(r#""maxChars":250000"#), "{request}");
    }

    #[test]
    fn el_push_mantiene_los_tags_denormalizados() {
        let server = OneShot::start(200, r#"{"ok":true,"id":"abc","state":"free"}"#);
        let client = ProxyClient::new(&server.base, "token").unwrap();
        client.put_body(&note(), "# Ideas #producto #otro/mas\n", 5).unwrap();
        let request = server.request();
        assert!(request.contains(r#""tags":["otro/mas","producto"]"#), "{request}");
    }

    #[test]
    fn un_canvas_pide_el_techo_alto() {
        let server = OneShot::start(200, r#"{"ok":true,"id":"abc","state":"free"}"#);
        let client = ProxyClient::new(&server.base, "token").unwrap();
        let mut canvas = note();
        canvas.kind = NoteKind::Canvas;
        client.put_body(&canvas, "{}", 5).unwrap();
        assert!(server.request().contains(r#""maxChars":600000"#));
    }

    #[test]
    fn el_402_se_convierte_en_un_muro_con_renovacion() {
        let server = OneShot::start(
            402,
            r#"{"ok":false,"error":"no-funds","state":"pay-exhausted","allowance":{"renewsAt":"2026-11-24T00:00:00.000Z"}}"#,
        );
        let client = ProxyClient::new(&server.base, "token").unwrap();
        let error = client.put_body(&note(), "editado\n", 5).unwrap_err();
        match error {
            AppError::Quota(wall) => {
                assert_eq!(wall.state, "pay-exhausted");
                assert_eq!(wall.renews_at.as_deref(), Some("2026-11-24T00:00:00.000Z"));
            }
            other => panic!("esperaba cuota, llegó {other:?}"),
        }
    }

    #[test]
    fn el_409_es_un_conflicto_y_no_un_error_de_red() {
        let server = OneShot::start(409, r#"{"error":"version-conflict","version":7}"#);
        let client = ProxyClient::new(&server.base, "token").unwrap();
        let error = client.put_body(&note(), "editado\n", 5).unwrap_err();
        assert!(error.is_etag(), "{error:?}");
        match error {
            AppError::Conflict { version } => assert_eq!(version, Some(7)),
            other => panic!("esperaba conflicto, llegó {other:?}"),
        }
    }

    #[test]
    fn el_403_dice_que_no_hay_permiso() {
        let server = OneShot::start(403, r#"{"error":"forbidden"}"#);
        let client = ProxyClient::new(&server.base, "token").unwrap();
        let error = client.put_body(&note(), "editado\n", 5).unwrap_err();
        assert_eq!(error.code(), "E_FORBIDDEN");
    }

    #[test]
    fn el_404_es_una_nota_que_ya_no_esta() {
        let server = OneShot::start(404, r#"{"error":"note-not-found"}"#);
        let client = ProxyClient::new(&server.base, "token").unwrap();
        let error = client.put_body(&note(), "editado\n", 5).unwrap_err();
        assert_eq!(error.code(), "E_NOT_FOUND");
    }

    #[test]
    fn encrypted_op_id_derives_from_ciphertext_and_is_stable_for_retries() {
        let ct1 = "AQABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let ct2 = "AQABBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let id1 = op_id_for_ciphertext("n1", 5, ct1);
        let id1_retry = op_id_for_ciphertext("n1", 5, ct1);
        let id2 = op_id_for_ciphertext("n1", 5, ct2);
        let plain_id = op_id("n1", 5, ct1);

        assert_eq!(id1, id1_retry);
        assert_ne!(id1, id2);
        assert_ne!(id1, plain_id);

        let server = OneShot::start(200, r#"{"id":"ok","idempotent":false}"#);
        let client = ProxyClient::new(&server.base, "token").unwrap();
        client
            .put_encrypted_body(&note(), ct1, 5, Some("AQACCCCC"))
            .unwrap();
        let req = server.request();
        let body: Json = serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["opId"], json!(id1));
        assert_eq!(body["body"]["markdown"], json!(ct1));
        assert_eq!(body["body"]["encryptedMeta"], json!("AQACCCCC"));
        assert_eq!(body["body"]["tags"], json!([]));
        assert_eq!(body["body"]["maxChars"], json!(600_000));
    }
}
