//! El contrato entre el motor de sincronización y la nube, y su implementación
//! real: lecturas por Firestore REST y escrituras de cuerpo por el proxy prepago
//! (`crate::proxy`).
//!
//! El motor sólo conoce este trait, así que los tests corren contra un backend en
//! memoria: nada de red, mismo comportamiento.

use std::collections::BTreeMap;

use crate::auth;
use crate::error::{AppError, Result};
use crate::i18n;
use crate::firestore::{Document, Query, RestStore, Transform, Value, Write};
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
        })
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

fn document_to_folder(doc: &Document) -> Folder {
    let mut acl = BTreeMap::new();
    for key in ["memberIds", "roles", "access"] {
        if let Some(value) = doc.fields.get(key) {
            acl.insert(key.to_string(), value.clone());
        }
    }
    Folder {
        id: doc.name.rsplit('/').next().unwrap_or_default().to_string(),
        name: doc.string("name"),
        parent_id: doc
            .fields
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|value| !value.is_empty()),
        acl,
    }
}

fn is_encrypted_doc(doc: &Document) -> bool {
    matches!(
        doc.fields.get("encryption"),
        Some(Value::Map(map)) if matches!(map.get("v"), Some(Value::Int(1)))
    )
}

fn document_to_note(doc: &Document) -> NoteMeta {
    NoteMeta {
        id: doc.name.rsplit('/').next().unwrap_or_default().to_string(),
        title: doc.string("title"),
        folder_id: doc
            .fields
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|value| !value.is_empty()),
        kind: NoteKind::from_stored(&doc.string("kind")),
        version: doc.int("version"),
        update_time: doc.update_time.clone(),
        encrypted: is_encrypted_doc(doc),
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
                .select(&["name", "parentId", "memberIds", "roles", "access"])
                .limit(300),
        )?;
        Ok(docs.iter().map(document_to_folder).collect())
    }

    fn notes(&self) -> Result<Vec<NoteMeta>> {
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
                    ])
                    .limit(scan),
            )?;
            let exhausted = docs.len() < scan as usize;
            let live: Vec<NoteMeta> = docs
                .iter()
                .filter(|doc| !in_trash(doc))
                .take(NOTES_CAP)
                .map(document_to_note)
                .collect();
            if exhausted || live.len() == NOTES_CAP || scan >= MAX_NOTES_SCAN {
                return Ok(live);
            }
            scan *= 2;
        }
    }

    fn note(&self, id: &str) -> Result<Option<NoteMeta>> {
        Ok(self
            .store
            .get("notes", id)?
            .as_ref()
            .filter(|doc| !in_trash(doc))
            .map(document_to_note))
    }

    fn read_body(&self, note: &NoteMeta) -> Result<NoteBody> {
        if note.encrypted {
            return Err(AppError::Usage(
                "Encrypted notes cannot be opened by desktop yet".into(),
            ));
        }
        if let Some(body) = self.store.get(&format!("notes/{}/body", note.id), "main")? {
            return Ok(NoteBody {
                markdown: body.string("markdown"),
                version: note.version,
            });
        }
        // Notas viejas: el cuerpo todavía vive en el documento de la nota.
        match self.store.get("notes", &note.id)? {
            Some(doc) => Ok(NoteBody {
                markdown: doc.string("markdown"),
                version: note.version,
            }),
            None => Err(AppError::NotFound(i18n::tf(
                "backend.noteNotFound",
                &[("id", &note.id)],
            ))),
        }
    }

    fn replace_body(
        &self,
        note: &NoteMeta,
        markdown: &str,
        expected_etag: Option<&str>,
    ) -> Result<NoteWrite> {
        if note.encrypted {
            return Err(AppError::Usage(
                "Encrypted notes cannot be overwritten with plaintext".into(),
            ));
        }
        validate_body(note.kind, markdown)?;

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
        let bytes = body.chars().count() as i64;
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
        fields.insert(
            "title".into(),
            Value::Str(title.chars().take(300).collect::<String>()),
        );
        if kind == NoteKind::Canvas {
            fields.insert("kind".into(), Value::Str("canvas".into()));
        }
        fields.insert("markdownBytes".into(), Value::Int(bytes));
        fields.insert(
            "tags".into(),
            Value::Array(match kind {
                NoteKind::Canvas => Vec::new(),
                NoteKind::Note => extract_tags(body).into_iter().map(Value::Str).collect(),
            }),
        );
        fields.insert("version".into(), Value::Int(1));

        let writes = vec![
            Write::new("notes", &id)
                .fields(fields)
                .transform("createdAt", Transform::ServerTimestamp)
                .transform("updatedAt", Transform::ServerTimestamp)
                .create_only(),
            Write::new(format!("notes/{id}/body"), "main")
                .set("markdown", Value::Str(body.to_string()))
                .set("bytes", Value::Int(bytes))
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
