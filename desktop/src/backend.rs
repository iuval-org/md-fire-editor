//! El contrato entre el motor de sincronización y la nube, y su implementación
//! real: lecturas por Firestore REST y escrituras de cuerpo por el proxy prepago
//! (`crate::proxy`).
//!
//! El motor sólo conoce este trait, así que los tests corren contra un backend en
//! memoria: nada de red, mismo comportamiento.

use std::collections::BTreeMap;

use crate::auth;
use crate::error::{AppError, Result};
use crate::firestore::{Document, Query, RestStore, Transform, Value, Write};
use crate::fmd1;
use crate::grants::{self, KeyStore, NoteMetaPayload};
use crate::i18n;
use crate::model::{etag_of, Folder, NoteBody, NoteKind, NoteMeta, NoteWrite};
use crate::proxy::{self, BodyWriter, ProxyClient};
use crate::tags::extract_tags;

#[derive(Debug, Clone)]
pub struct AttachmentInfo {
    pub hash: String,
    pub name: String,
    pub content_type: String,
    pub bytes: usize,
}

pub trait Backend {
    fn uid(&self) -> &str;
    fn folders(&self) -> Result<Vec<Folder>>;
    fn notes(&self) -> Result<Vec<NoteMeta>>;
    fn note(&self, id: &str) -> Result<Option<NoteMeta>>;
    fn read_body(&self, note: &NoteMeta) -> Result<NoteBody>;
    /// Reemplaza el cuerpo completo. `expected_etag` es el que tenía el archivo
    /// cuando se trajo: si la nube cambió, falla con `AppError::Etag`.
    fn replace_body(
        &self,
        note: &NoteMeta,
        markdown: &str,
        expected_etag: Option<&str>,
    ) -> Result<NoteWrite>;
    fn create_note(
        &self,
        folder: &Folder,
        title: &str,
        body: &str,
        kind: NoteKind,
    ) -> Result<NoteWrite>;
    /// Lists binary attachments linked to a note (via proxy when configured).
    fn list_attachments(&self, _note_id: &str) -> Result<Vec<AttachmentInfo>> {
        Ok(Vec::new())
    }
    /// Downloads raw bytes for an attachment linked to `note_id`.
    fn download_attachment(&self, _note_id: &str, _hash: &str) -> Result<Option<Vec<u8>>> {
        Ok(None)
    }
    /// Uploads raw attachment bytes linked to `note_id`, returning its metadata.
    fn upload_attachment(
        &self,
        _note_id: &str,
        _name: &str,
        _content_type: &str,
        _bytes: &[u8],
    ) -> Result<Option<AttachmentInfo>> {
        Ok(None)
    }
}

/// Límites y validación de cuerpos, iguales a `core.mjs`.
pub fn validate_body(kind: NoteKind, markdown: &str) -> Result<()> {
    // El proxy mide el cuerpo en unidades UTF-16 (`markdown.length` en JS), no
    // en caracteres: un emoji cuenta 2. Medir distinto acá haría que la nota
    // pase el chequeo local y la nube la rechace recién con un `400`.
    let length = markdown.encode_utf16().count();
    match kind {
        NoteKind::Canvas => {
            let parsed: serde_json::Value = serde_json::from_str(markdown)
                .map_err(|_| AppError::Usage(i18n::t("backend.canvasInvalidJson")))?;
            let object = parsed
                .as_object()
                .ok_or_else(|| AppError::Usage(i18n::t("backend.canvasNotObject")))?;
            if let Some(nodes) = object.get("nodes") {
                if !nodes.is_array() {
                    return Err(AppError::Usage(i18n::t("backend.canvasNodesArray")));
                }
            }
            if let Some(edges) = object.get("edges") {
                if !edges.is_array() {
                    return Err(AppError::Usage(i18n::t("backend.canvasEdgesArray")));
                }
            }
            if length > 600_000 {
                return Err(AppError::Usage(i18n::t("backend.canvasTooLarge")));
            }
        }
        NoteKind::Note => {
            if length > 250_000 {
                return Err(AppError::Usage(i18n::t("backend.noteTooLarge")));
            }
        }
    }
    Ok(())
}

/// Título para una nota nueva: el primer `# encabezado` o el nombre del archivo.
pub fn title_from_markdown(markdown: &str, fallback: &str) -> String {
    for line in markdown.lines() {
        if let Some(heading) = line.strip_prefix("# ") {
            let heading = heading.trim();
            if !heading.is_empty() {
                return heading.to_string();
            }
        }
    }
    fallback.to_string()
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub struct FirestoreBackend {
    store: RestStore,
    /// El cuerpo se escribe por el proxy prepago: es el único camino que sigue
    /// funcionando con `config/proxy.enforced` y el único que se mide.
    writer: Box<dyn BodyWriter + Send>,
    /// Base del proxy para adjuntos binarios: `None` los deja deshabilitados.
    proxy_url: Option<String>,
    http: reqwest::blocking::Client,
    keys: KeyStore,
}

impl FirestoreBackend {
    /// Abre el store con la identidad del agente (renueva el token si hace falta).
    pub fn open() -> Result<Self> {
        let (token, creds) = auth::id_token(false)?;
        let project = std::env::var("FIREMD_PROJECT")
            .ok()
            .filter(|value| !value.is_empty())
            .or_else(|| Some(creds.project_id.clone()).filter(|value| !value.is_empty()))
            .unwrap_or_else(|| auth::DEFAULT_PROJECT.to_string());
        if creds.uid.is_empty() {
            return Err(AppError::Usage(i18n::t("backend.missingAgentIdentity")));
        }
        let store = RestStore::new(&project, &token, &creds.uid)?;
        Self::from_store(store)
    }

    pub fn from_store(store: RestStore) -> Result<Self> {
        // Mismo ID token que Firestore: una sola sesión y una sola renovación.
        let writer = ProxyClient::new(&proxy::base_url(), &store.token)?;
        // Los adjuntos usan la misma base que el push: una sola definición de
        // la URL del proxy (`FIREMD_PROXY_URL` o el rewrite del sitio).
        let http = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(45))
            .build()?;
        Ok(Self {
            store,
            writer: Box::new(writer),
            proxy_url: Some(proxy::base_url()),
            http,
            keys: KeyStore::load(),
        })
    }

    /// Reemplaza el almacén de claves de cifrado (útil en tests).
    pub fn with_keys(mut self, keys: KeyStore) -> Self {
        self.keys = keys;
        self
    }

    fn note_key(&self, note: &NoteMeta) -> Result<[u8; 32]> {
        if note.locked {
            return Err(AppError::Locked(i18n::t("error.locked")));
        }
        let folder_id = note
            .folder_id
            .as_deref()
            .ok_or_else(|| AppError::Locked(i18n::t("error.locked")))?;
        let encrypted_key = note
            .encrypted_key
            .as_deref()
            .ok_or_else(|| AppError::Locked(i18n::t("error.locked")))?;
        let folder_encrypted_key = self
            .store
            .get("folders", folder_id)?
            .and_then(|doc| non_empty_field(&doc, "encryptedKey"));
        self.keys
            .note_key(folder_id, folder_encrypted_key.as_deref(), &note.id, encrypted_key)
    }

    /// Apunta los adjuntos a otra base (los tests usan un servidor local);
    /// `None` deshabilita la sincronización binaria.
    pub fn with_proxy_url(mut self, proxy_url: Option<String>) -> Self {
        self.proxy_url = proxy_url
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());
        self
    }
}

fn is_encrypted_doc(doc: &Document) -> bool {
    matches!(
        doc.fields.get("encryption"),
        Some(Value::Map(map)) if matches!(map.get("v"), Some(Value::Int(1)))
    )
}

fn non_empty_field(doc: &Document, field: &str) -> Option<String> {
    doc.fields
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.is_empty())
}

fn encryption_map() -> Value {
    let mut map = BTreeMap::new();
    map.insert("v".to_string(), Value::Int(1));
    Value::Map(map)
}

fn document_to_folder(doc: &Document, keys: &KeyStore) -> Folder {
    let mut acl = BTreeMap::new();
    for key in ["memberIds", "roles", "access"] {
        if let Some(value) = doc.fields.get(key) {
            acl.insert(key.to_string(), value.clone());
        }
    }
    let id = doc.name.rsplit('/').next().unwrap_or_default().to_string();
    let encrypted = is_encrypted_doc(doc);
    let encrypted_key = non_empty_field(doc, "encryptedKey");
    let encrypted_name = non_empty_field(doc, "encryptedName");
    let mut name = doc.string("name");
    let mut locked = false;
    if encrypted {
        match (
            keys.folder_key(&id, encrypted_key.as_deref()),
            encrypted_name.as_deref(),
        ) {
            (Some(fk), Some(enc_name)) => match grants::open_folder_name(&fk, &id, enc_name) {
                Ok(plain) => name = plain,
                Err(_) => locked = true,
            },
            _ => locked = true,
        }
    }
    Folder {
        id,
        name,
        parent_id: non_empty_field(doc, "parentId"),
        acl,
        encrypted,
        encrypted_key,
        encrypted_name,
        locked,
    }
}

fn document_to_note(
    doc: &Document,
    keys: &KeyStore,
    folder_keys: &BTreeMap<String, Option<String>>,
) -> NoteMeta {
    let id = doc.name.rsplit('/').next().unwrap_or_default().to_string();
    let folder_id = non_empty_field(doc, "folderId");
    let encrypted = is_encrypted_doc(doc);
    let encrypted_key = non_empty_field(doc, "encryptedKey");
    let encrypted_meta = non_empty_field(doc, "encryptedMeta");
    let mut title = doc.string("title");
    let mut locked = false;
    if encrypted {
        let unlocked = match (
            folder_id.as_deref(),
            encrypted_key.as_deref(),
            encrypted_meta.as_deref(),
        ) {
            (Some(fid), Some(enc_key), Some(enc_meta)) => {
                let folder_ek = folder_keys.get(fid).and_then(|v| v.as_deref());
                keys.note_key(fid, folder_ek, &id, enc_key)
                    .and_then(|ck| grants::open_note_meta(&ck, &id, enc_meta))
                    .ok()
            }
            _ => None,
        };
        if let Some(meta) = unlocked {
            title = meta.title;
        } else {
            title = String::new();
            locked = true;
        }
    }
    NoteMeta {
        id,
        title,
        folder_id,
        kind: NoteKind::from_stored(&doc.string("kind")),
        version: doc.int("version"),
        update_time: doc.update_time.clone(),
        encrypted,
        encrypted_key,
        encrypted_meta,
        locked,
    }
}

/// En la papelera de la app: para el escritorio la nota ya no está, igual que una
/// borrada. El archivo local se queda; si se edita, el push lo avisa.
fn in_trash(doc: &Document) -> bool {
    !matches!(doc.fields.get("deletedAt"), None | Some(Value::Null))
}

/// Notas por ciclo, sin contar la papelera.
const NOTES_CAP: usize = 200;
/// Hasta dónde se busca si la papelera ocupa las primeras páginas.
const MAX_NOTES_SCAN: u32 = 3200;

impl Backend for FirestoreBackend {
    fn uid(&self) -> &str {
        &self.store.uid
    }

    fn folders(&self) -> Result<Vec<Folder>> {
        let docs = self.store.query(
            &Query::new("folders")
                .member_of(self.uid())
                .select(&[
                    "name",
                    "parentId",
                    "memberIds",
                    "roles",
                    "access",
                    "encryption",
                    "encryptedKey",
                    "encryptedName",
                ])
                .limit(300),
        )?;
        Ok(docs
            .iter()
            .map(|doc| document_to_folder(doc, &self.keys))
            .collect())
    }

    fn notes(&self) -> Result<Vec<NoteMeta>> {
        let folder_keys: BTreeMap<String, Option<String>> = self
            .folders()
            .unwrap_or_default()
            .into_iter()
            .map(|folder| (folder.id, folder.encrypted_key))
            .collect();
        // Firestore no filtra por un campo ausente, así que la papelera se saca
        // acá. El tope va sobre lo que queda: aplicado a la consulta, 200 notas
        // recién tiradas esconderían a todas las demás.
        let mut scan = NOTES_CAP as u32;
        loop {
            let docs = self.store.query(
                &Query::new("notes")
                    .member_of(self.uid())
                    .order_by("updatedAt", "DESCENDING")
                    .select(&[
                        "title",
                        "updatedAt",
                        "folderId",
                        "version",
                        "kind",
                        "deletedAt",
                        "encryption",
                        "encryptedKey",
                        "encryptedMeta",
                    ])
                    .limit(scan),
            )?;
            let exhausted = docs.len() < scan as usize;
            let live: Vec<NoteMeta> = docs
                .iter()
                .filter(|doc| !in_trash(doc))
                .take(NOTES_CAP)
                .map(|doc| document_to_note(doc, &self.keys, &folder_keys))
                .collect();
            if exhausted || live.len() == NOTES_CAP || scan >= MAX_NOTES_SCAN {
                return Ok(live);
            }
            scan *= 2;
        }
    }

    fn note(&self, id: &str) -> Result<Option<NoteMeta>> {
        let Some(doc) = self.store.get("notes", id)? else {
            return Ok(None);
        };
        if in_trash(&doc) {
            return Ok(None);
        }
        let mut folder_keys = BTreeMap::new();
        if is_encrypted_doc(&doc) {
            if let Some(fid) = non_empty_field(&doc, "folderId") {
                let ek = self
                    .store
                    .get("folders", &fid)?
                    .and_then(|fdoc| non_empty_field(&fdoc, "encryptedKey"));
                folder_keys.insert(fid, ek);
            }
        }
        Ok(Some(document_to_note(&doc, &self.keys, &folder_keys)))
    }

    fn read_body(&self, note: &NoteMeta) -> Result<NoteBody> {
        let raw = if let Some(body) = self.store.get(&format!("notes/{}/body", note.id), "main")? {
            body.string("markdown")
        } else {
            // Notas viejas: el cuerpo todavía vive en el documento de la nota.
            match self.store.get("notes", &note.id)? {
                Some(doc) => doc.string("markdown"),
                None => {
                    return Err(AppError::NotFound(i18n::tf(
                        "backend.noteNotFound",
                        &[("id", &note.id)],
                    )));
                }
            }
        };
        if note.encrypted {
            let ck = self.note_key(note)?;
            let markdown = grants::open_note_body(&ck, &note.id, &raw)?;
            return Ok(NoteBody {
                markdown,
                version: note.version,
            });
        }
        Ok(NoteBody {
            markdown: raw,
            version: note.version,
        })
    }

    fn replace_body(
        &self,
        note: &NoteMeta,
        markdown: &str,
        expected_etag: Option<&str>,
    ) -> Result<NoteWrite> {
        validate_body(note.kind, markdown)?;

        if note.encrypted {
            let ck = self.note_key(note)?;
            let current = self.read_body(note)?;
            let ciphertext = grants::seal_note_body(&ck, &note.id, markdown)?;
            return proxy::push_encrypted_body(
                self.writer.as_ref(),
                note,
                &current,
                markdown,
                &ciphertext,
                None,
                expected_etag,
            );
        }

        // La lectura sigue siendo directa: las lecturas nunca se cobran (D9) y
        // es la que da el etag con el que se detecta una edición remota.
        let current = self.read_body(note)?;
        proxy::push_body(
            self.writer.as_ref(),
            note,
            &current,
            markdown,
            expected_etag,
        )
    }

    fn create_note(
        &self,
        folder: &Folder,
        title: &str,
        body: &str,
        kind: NoteKind,
    ) -> Result<NoteWrite> {
        validate_body(kind, body)?;

        let id = self.store.new_id();
        let mut fields: BTreeMap<String, Value> = BTreeMap::new();
        fields.insert("ownerId".into(), Value::Str(self.uid().to_string()));
        fields.insert("folderId".into(), Value::Str(folder.id.clone()));
        fields.insert("aclSource".into(), Value::Str("folder".into()));
        // La nota espeja el ACL de la carpeta: las reglas lo verifican.
        for key in ["memberIds", "roles", "access"] {
            if let Some(value) = folder.acl.get(key) {
                fields.insert(key.to_string(), value.clone());
            }
        }
        if kind == NoteKind::Canvas {
            fields.insert("kind".into(), Value::Str("canvas".into()));
        }
        fields.insert("version".into(), Value::Int(1));

        let tags = match kind {
            NoteKind::Canvas => Vec::new(),
            NoteKind::Note => extract_tags(body),
        };
        let stored_body = if folder.encrypted {
            let fk = self
                .keys
                .folder_key(&folder.id, folder.encrypted_key.as_deref())
                .ok_or_else(|| AppError::Locked(i18n::t("error.locked")))?;
            let ck = fmd1::random_key().map_err(|e| AppError::Locked(e.to_string()))?;
            let encrypted_key = grants::wrap_note_key(&fk, &folder.id, &id, &ck)?;
            let meta = NoteMetaPayload {
                title: title.chars().take(300).collect(),
                tags,
            };
            let encrypted_meta = grants::seal_note_meta(&ck, &id, &meta)?;
            let sealed_body = grants::seal_note_body(&ck, &id, body)?;
            fields.insert("title".into(), Value::Str(String::new()));
            fields.insert("tags".into(), Value::Array(Vec::new()));
            fields.insert("encryption".into(), encryption_map());
            fields.insert("encryptedKey".into(), Value::Str(encrypted_key));
            fields.insert("encryptedMeta".into(), Value::Str(encrypted_meta));
            fields.insert("markdownBytes".into(), Value::Int(sealed_body.len() as i64));
            sealed_body
        } else {
            let bytes = body.chars().count() as i64;
            fields.insert(
                "title".into(),
                Value::Str(title.chars().take(300).collect::<String>()),
            );
            fields.insert("markdownBytes".into(), Value::Int(bytes));
            fields.insert(
                "tags".into(),
                Value::Array(tags.into_iter().map(Value::Str).collect()),
            );
            body.to_string()
        };
        let stored_bytes = stored_body.chars().count() as i64;

        let writes = vec![
            Write::new("notes", &id)
                .fields(fields)
                .transform("createdAt", Transform::ServerTimestamp)
                .transform("updatedAt", Transform::ServerTimestamp)
                .create_only(),
            Write::new(format!("notes/{id}/body"), "main")
                .set("markdown", Value::Str(stored_body))
                .set("bytes", Value::Int(stored_bytes))
                .set("version", Value::Int(1))
                .transform("updatedAt", Transform::ServerTimestamp)
                .create_only(),
        ];
        self.store.commit(&writes)?;

        Ok(NoteWrite {
            id,
            etag: etag_of(body, 1),
        })
    }

    fn list_attachments(&self, note_id: &str) -> Result<Vec<AttachmentInfo>> {
        let Some(proxy_url) = self.proxy_url.as_deref() else {
            return Ok(Vec::new());
        };
        let url = format!(
            "{proxy_url}/v1/notes/{}/attachments",
            percent_encode(note_id)
        );
        let response = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.store.token))
            .send()?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(Vec::new());
        }
        if !response.status().is_success() {
            return Err(AppError::Firestore(format!(
                "list attachments HTTP {}",
                response.status()
            )));
        }
        let body: serde_json::Value = response.json()?;
        let items = body
            .get("attachments")
            .and_then(serde_json::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        Some(AttachmentInfo {
                            hash: item.get("hash")?.as_str()?.to_string(),
                            name: item
                                .get("name")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("attachment")
                                .to_string(),
                            content_type: item
                                .get("contentType")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("application/octet-stream")
                                .to_string(),
                            bytes: item
                                .get("bytes")
                                .and_then(serde_json::Value::as_u64)
                                .unwrap_or(0) as usize,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(items)
    }

    fn download_attachment(&self, note_id: &str, hash: &str) -> Result<Option<Vec<u8>>> {
        let Some(proxy_url) = self.proxy_url.as_deref() else {
            return Ok(None);
        };
        let url = format!(
            "{proxy_url}/v1/notes/{}/attachments/{}",
            percent_encode(note_id),
            percent_encode(hash)
        );
        let response = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.store.token))
            .send()?;
        // `404`: el adjunto no está en la nube. `503`: el despliegue no tiene
        // storage de blobs (`attachments-not-configured`). En los dos casos el
        // adjunto simplemente no está disponible, no es un error del ciclo.
        if matches!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::SERVICE_UNAVAILABLE
        ) {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(AppError::Firestore(format!(
                "download attachment HTTP {}",
                response.status()
            )));
        }
        Ok(Some(response.bytes()?.to_vec()))
    }

    fn upload_attachment(
        &self,
        note_id: &str,
        name: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Option<AttachmentInfo>> {
        let Some(proxy_url) = self.proxy_url.as_deref() else {
            return Ok(None);
        };
        let url = format!(
            "{proxy_url}/v1/notes/{}/attachments",
            percent_encode(note_id)
        );
        let response = self
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {}", self.store.token))
            .header("Content-Type", content_type)
            .header("X-Attachment-Name", percent_encode(name))
            .body(bytes.to_vec())
            .send()?;
        // Sin storage de blobs en el despliegue no hay nada que subir: el
        // adjunto queda local en vez de aparecer como error en cada push.
        if response.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            return Ok(None);
        }
        if !response.status().is_success() {
            let status = response.status();
            let detail = response.text().unwrap_or_default();
            return Err(AppError::Firestore(format!(
                "upload attachment HTTP {status}: {detail}"
            )));
        }
        let body: serde_json::Value = response.json()?;
        let Some(hash) = body.get("hash").and_then(serde_json::Value::as_str) else {
            return Err(AppError::Firestore(
                "upload attachment response missing hash".into(),
            ));
        };
        Ok(Some(AttachmentInfo {
            hash: hash.to_string(),
            name: body
                .get("name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(name)
                .to_string(),
            content_type: body
                .get("contentType")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(content_type)
                .to_string(),
            bytes: body
                .get("bytes")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(bytes.len() as u64) as usize,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::Receipt;
    use std::io::{BufRead, BufReader, Write as _};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// Firestore local: responde cada GET con el documento cuya ruta coincide.
    fn serve_docs(docs: Vec<(&'static str, serde_json::Value)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                    line.clear();
                }
                let path = first.split_whitespace().nth(1).unwrap_or_default();
                let found = docs
                    .iter()
                    .find(|(name, _)| path.ends_with(&format!("/documents/{name}")));
                let (status, body) = match found {
                    Some((name, fields)) => (
                        200,
                        serde_json::json!({ "name": name, "fields": fields }).to_string(),
                    ),
                    None => (404, "{}".to_string()),
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        base
    }

    /// `(cuerpo, versión, encryptedMeta)` de cada escritura cifrada.
    type EncryptedCalls = Arc<Mutex<Vec<(String, i64, Option<String>)>>>;

    struct EncryptedOnlyWriter(EncryptedCalls);

    impl BodyWriter for EncryptedOnlyWriter {
        fn put_body(&self, _: &NoteMeta, _: &str, _: i64) -> Result<Receipt> {
            panic!("an encrypted note must never reach the plaintext writer");
        }

        fn put_encrypted_body(
            &self,
            _note: &NoteMeta,
            ciphertext: &str,
            version: i64,
            encrypted_meta: Option<&str>,
        ) -> Result<Receipt> {
            self.0.lock().unwrap().push((
                ciphertext.to_string(),
                version,
                encrypted_meta.map(str::to_string),
            ));
            Ok(Receipt::default())
        }
    }

    /// Backend real con una nota cifrada (`n1`, versión 4, cuerpo "remote\n").
    fn encrypted_backend(granted: bool) -> (FirestoreBackend, EncryptedCalls, [u8; 32]) {
        let fk = fmd1::random_key().unwrap();
        let ck = fmd1::random_key().unwrap();
        let meta = NoteMetaPayload {
            title: "Secret".into(),
            tags: Vec::new(),
        };
        let encryption = serde_json::json!({"mapValue":{"fields":{"v":{"integerValue":"1"}}}});
        let base = serve_docs(vec![
            ("folders/f1", serde_json::json!({ "encryption": encryption })),
            (
                "notes/n1",
                serde_json::json!({
                    "folderId": {"stringValue": "f1"},
                    "version": {"integerValue": "4"},
                    "encryption": encryption,
                    "encryptedKey": {"stringValue": grants::wrap_note_key(&fk, "f1", "n1", &ck).unwrap()},
                    "encryptedMeta": {"stringValue": grants::seal_note_meta(&ck, "n1", &meta).unwrap()},
                }),
            ),
            (
                "notes/n1/body/main",
                serde_json::json!({
                    "markdown": {"stringValue": grants::seal_note_body(&ck, "n1", "remote\n").unwrap()},
                }),
            ),
        ]);
        let calls = EncryptedCalls::default();
        let keys = if granted {
            KeyStore::default().with_grant(grants::folder_grant_slot("f1"), fk)
        } else {
            KeyStore::default()
        };
        let store = RestStore::new("p", "token", "u1").unwrap().with_base(&base);
        let mut backend = FirestoreBackend::from_store(store).unwrap().with_keys(keys);
        backend.writer = Box::new(EncryptedOnlyWriter(calls.clone()));
        (backend, calls, ck)
    }

    #[test]
    fn replace_body_seals_encrypted_note_and_pushes_ciphertext() {
        let (backend, calls, ck) = encrypted_backend(true);
        let note = backend.note("n1").unwrap().unwrap();
        assert!(note.encrypted && !note.locked);

        let expected = etag_of("remote\n", 4);
        let written = backend
            .replace_body(&note, "edited secret\n", Some(&expected))
            .unwrap();

        assert_eq!(written.etag, etag_of("edited secret\n", 5));
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        let (ciphertext, version, encrypted_meta) = &calls[0];
        assert!(grants::is_fmd1_string(ciphertext));
        assert_eq!(
            grants::open_note_body(&ck, "n1", ciphertext).unwrap(),
            "edited secret\n"
        );
        assert_eq!(*version, 5);
        assert_eq!(*encrypted_meta, None);
    }

    #[test]
    fn replace_body_on_encrypted_note_with_stale_etag_writes_nothing() {
        let (backend, calls, _) = encrypted_backend(true);
        let note = backend.note("n1").unwrap().unwrap();
        let error = backend
            .replace_body(&note, "edited\n", Some("3-stale"))
            .unwrap_err();
        assert!(error.is_etag(), "{error:?}");
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn replace_body_on_encrypted_note_without_grant_writes_nothing() {
        let (backend, calls, _) = encrypted_backend(false);
        let note = backend.note("n1").unwrap().unwrap();
        assert!(note.locked);
        let error = backend.replace_body(&note, "edited\n", None).unwrap_err();
        assert!(matches!(error, AppError::Locked(_)), "{error:?}");
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn el_titulo_sale_del_primer_encabezado() {
        assert_eq!(title_from_markdown("# Hola\n\ncuerpo", "archivo"), "Hola");
        assert_eq!(title_from_markdown("sin encabezado", "archivo"), "archivo");
        assert_eq!(title_from_markdown("# \n", "archivo"), "archivo");
    }

    #[test]
    fn la_papelera_se_reconoce_por_deleted_at() {
        let doc = |fields: &str| -> Document {
            serde_json::from_str(&format!("{{\"name\":\"notes/a\",\"fields\":{fields}}}")).unwrap()
        };
        assert!(in_trash(&doc(
            r#"{"deletedAt":{"timestampValue":"2026-12-22T06:00:00Z"}}"#
        )));
        assert!(!in_trash(&doc(r#"{"deletedAt":{"nullValue":null}}"#)));
        assert!(!in_trash(&doc("{}")));
    }

    #[test]
    fn un_canvas_tiene_que_ser_json_valido() {
        assert!(validate_body(NoteKind::Canvas, "{}").is_ok());
        assert!(validate_body(NoteKind::Canvas, "{\"nodes\":[]}").is_ok());
        assert!(validate_body(NoteKind::Canvas, "no es json").is_err());
        assert!(validate_body(NoteKind::Canvas, "[]").is_err());
        assert!(validate_body(NoteKind::Canvas, "{\"nodes\":{}}").is_err());
        assert!(validate_body(NoteKind::Note, "texto").is_ok());
    }

    #[test]
    fn una_nota_gigante_se_rechaza() {
        let big = "a".repeat(250_001);
        assert!(validate_body(NoteKind::Note, &big).is_err());
    }

    #[test]
    fn el_techo_se_mide_como_el_proxy() {
        // 125.001 emojis son 125.001 caracteres pero 250.002 unidades UTF-16,
        // que es lo que mira `markdown.length` en el proxy.
        let big = "😀".repeat(125_001);
        assert!(big.chars().count() < 250_000);
        assert!(validate_body(NoteKind::Note, &big).is_err());
    }
}
