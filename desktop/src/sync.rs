//! Motor de sincronización de dos vías sobre una carpeta local.
//!
//! Reglas de oro, heredadas de `agent/vault.mjs`:
//!   - la nube manda: cada push lleva el etag que tenía el archivo al bajarlo,
//!     así un archivo viejo nunca pisa una edición remota;
//!   - si el push choca, el trabajo local se guarda en un `.conflicto-…` al lado
//!     del original en vez de perderse;
//!   - el pull no toca archivos con cambios locales sin subir.
//!
//! La diferencia con el CLI es el orden: acá un ciclo hace pull y después push,
//! para que la app pueda sincronizar sola cada pocos segundos. Las escrituras
//! del push pasan por el proxy prepago (`crate::proxy`): con
//! `config/proxy.enforced` Firestore ya no las acepta, y así la operación se
//! mide (cuota y saldo) en vez de ser gratis e ilimitada.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::backend::{title_from_markdown, Backend};
use crate::error::{QuotaWall, Result};
use crate::i18n;
use crate::model::{etag_of, NoteKind};
use crate::vault::{
    bytes_sha256_hex, conflict_path, content_hash, deduped_attachment_path, file_mtime_ms,
    from_slash, is_conflict_copy, list_attachments, list_markdown, mime_for_attachment,
    read_manifest, safe_attachment_name, safe_name, stamp_now, write_manifest,
    AttachmentManifestEntry, Manifest, ManifestEntry,
};

/// 10 MB por adjunto, igual que `server/src/attachments.mjs`.
const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize)]
pub struct PullReport {
    pub written: usize,
    pub skipped_local: usize,
    pub folders: usize,
    pub dir: String,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Conflict {
    pub file: String,
    pub conflict: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct PushReport {
    pub updated: usize,
    pub created: Vec<String>,
    pub unchanged: usize,
    pub conflicts: Vec<Conflict>,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
    /// La nube dejó de aceptar escrituras: cuota agotada, sin saldo o tope de
    /// almacenamiento. No es un error: los archivos quedan pendientes y se
    /// suben solos cuando el muro se levante.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<QuotaWall>,
    /// Archivos con cambios locales que quedaron esperando en el manifiesto.
    pub pending: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct SyncReport {
    pub pull: PullReport,
    pub push: PushReport,
    pub finished_at: u64,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn collect_referenced_keys(markdown: &str) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    let add_candidates = |raw: &str, out: &mut BTreeSet<String>| {
        let cleaned = raw
            .trim()
            .trim_start_matches("./")
            .replace('\\', "/");
        if cleaned.is_empty() {
            return;
        }
        // A URL names a place on the web, never a vault file: no basename match.
        if cleaned.contains("://") || cleaned.starts_with("//") {
            return;
        }
        if let Some(base) = cleaned.rsplit('/').next() {
            if base != cleaned {
                out.insert(base.to_string());
            }
        }
        out.insert(cleaned);
    };

    // Obsidian embeds: ![[target]] or ![[target|alias]]
    let mut rest = markdown;
    while let Some(start) = rest.find("![[") {
        let after = &rest[start + 3..];
        let Some(end) = after.find("]]") else {
            break;
        };
        let inner = &after[..end];
        let target = inner.split('|').next().unwrap_or(inner);
        add_candidates(target, &mut keys);
        rest = &after[end + 2..];
    }

    // Markdown images/links: ![alt](target) or [label](target)
    let mut cursor = markdown;
    while let Some(open_bracket) = cursor.find('[') {
        let after_bracket = &cursor[open_bracket + 1..];
        let Some(close) = after_bracket.find("](") else {
            cursor = after_bracket;
            continue;
        };
        let after_paren = &after_bracket[close + 2..];
        let Some(end_paren) = after_paren.find(')') else {
            break;
        };
        let target = &after_paren[..end_paren];
        add_candidates(target, &mut keys);
        cursor = &after_paren[end_paren + 1..];
    }

    keys
}

/// Baja una sola nota disparada por un evento SSE (`GET /v1/sync/events`).
/// Respeta la misma regla que `pull`: no pisa archivos con cambios locales sin
/// subir. Devuelve `Ok(true)` si escribió el archivo en disco.
pub fn pull_note(backend: &dyn Backend, dir: &Path, note_id: &str) -> Result<bool> {
    let Some(note) = backend.note(note_id)? else {
        return Ok(false);
    };
    if note.locked {
        return Ok(false);
    }
    fs::create_dir_all(dir)?;

    let folders = backend.folders()?;
    let folder_paths: BTreeMap<String, String> = folders
        .iter()
        .map(|folder| (folder.id.clone(), folder.path(&folders)))
        .collect();
    let folder_path = note
        .folder_id
        .as_ref()
        .and_then(|id| folder_paths.get(id))
        .map(|path| path.trim_matches('/').to_string())
        .unwrap_or_default();
    let title = safe_name(note.title.trim(), "sin-titulo");
    let file = format!("{title}{}", note.kind.extension());
    let path = if folder_path.is_empty() {
        file
    } else {
        format!("{folder_path}/{file}")
    };

    let mut manifest = read_manifest(dir);
    let full = dir.join(from_slash(&path));

    if let Some(entry) = manifest.get(&path) {
        if let Ok(local) = fs::read_to_string(&full) {
            let changed = match &entry.sha {
                Some(sha) => *sha != content_hash(&local),
                None => file_mtime_ms(&full).unwrap_or(0.0) > entry.mtime.unwrap_or(0.0) + 1.0,
            };
            if changed {
                return Ok(false);
            }
        }
    }

    let body = backend.read_body(&note)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&full, &body.markdown)?;
    let mtime = file_mtime_ms(&full);
    let entry = ManifestEntry::new(
        note.id.clone(),
        Some(etag_of(&body.markdown, body.version)),
        &path,
        mtime,
    )
    .with_sha(Some(content_hash(&body.markdown)));
    manifest.insert(&path, entry);
    write_manifest(dir, &manifest)?;
    Ok(true)
}

/// Nube → disco. No toca archivos con cambios locales sin subir.
pub fn pull(backend: &dyn Backend, dir: &Path, prune: bool) -> Result<PullReport> {
    fs::create_dir_all(dir)?;

    let folders = backend.folders()?;
    let folder_paths: BTreeMap<String, String> = folders
        .iter()
        .map(|folder| (folder.id.clone(), folder.path(&folders)))
        .collect();

    let mut notes = backend.notes()?;
    // Orden estable: si dos notas comparten nombre, el mismo gana siempre.
    notes.sort_by(|left, right| left.id.cmp(&right.id));

    let manifest = read_manifest(dir);
    let mut next = Manifest::default();
    let mut claimed: BTreeSet<String> = BTreeSet::new();
    let mut report = PullReport {
        dir: dir.display().to_string(),
        folders: folders.len(),
        ..Default::default()
    };

    for note in &notes {
        if note.locked {
            // Antes de reclamar el camino: sin título en claro, todas las cifradas
            // caerían en el mismo nombre y taparían a una nota legible.
            report
                .warnings
                .push(i18n::tf("sync.encryptedSkipped", &[("id", &note.id)]));
            for (path, entry) in &manifest.files {
                if entry.id == note.id && !next.files.contains_key(path) {
                    next.insert(path, entry.clone());
                }
            }
            continue;
        }
        let folder_path = note
            .folder_id
            .as_ref()
            .and_then(|id| folder_paths.get(id))
            .map(|path| path.trim_matches('/').to_string())
            .unwrap_or_default();
        let title = safe_name(note.title.trim(), "sin-titulo");
        let file = format!("{title}{}", note.kind.extension());
        let path = if folder_path.is_empty() {
            file
        } else {
            format!("{folder_path}/{file}")
        };

        if !claimed.insert(path.clone()) {
            report
                .warnings
                .push(i18n::tf("sync.duplicateTitle", &[("path", &path)]));
            continue;
        }

        let full = dir.join(from_slash(&path));
        let previous = manifest.get(&path).cloned();

        if let Some(entry) = &previous {
            if let Ok(local) = fs::read_to_string(&full) {
                let changed = match &entry.sha {
                    Some(sha) => *sha != content_hash(&local),
                    None => file_mtime_ms(&full).unwrap_or(0.0) > entry.mtime.unwrap_or(0.0) + 1.0,
                };
                if changed {
                    // Hay trabajo local sin subir: el push se encarga.
                    report.skipped_local += 1;
                    next.insert(&path, entry.clone());
                    continue;
                }
            }
        }

        let body = match backend.read_body(note) {
            Ok(body) => body,
            Err(error) if error.code() == "E_LOCKED" => {
                report
                    .warnings
                    .push(i18n::tf("sync.encryptedSkipped", &[("id", &note.id)]));
                continue;
            }
            Err(error) => return Err(error),
        };
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&full, &body.markdown)?;
        let mtime = file_mtime_ms(&full);
        let entry = ManifestEntry::new(
            note.id.clone(),
            Some(etag_of(&body.markdown, body.version)),
            &path,
            mtime,
        )
        .with_sha(Some(content_hash(&body.markdown)));
        next.insert(&path, entry);
        report.written += 1;
    }

    // Entradas de notas que no aparecieron en el listado (por ejemplo, de otra
    // sesión): se conservan salvo que se pida limpiar.
    for (path, entry) in &manifest.files {
        if next.files.contains_key(path) || claimed.contains(path) || prune {
            continue;
        }
        next.insert(path, entry.clone());
    }

    // Sincronización de adjuntos binarios (imágenes, PDFs) desde la nube.
    let mut claimed_attachments: BTreeMap<String, String> = BTreeMap::new();
    let mut unlisted: BTreeSet<String> = BTreeSet::new();
    let mut kept_local: BTreeSet<String> = BTreeSet::new();
    for note in &notes {
        if note.encrypted {
            // Attachments are stored in plaintext on the proxy: do not sync
            // plaintext blobs for encrypted notes, and keep already-known entries.
            unlisted.insert(note.id.clone());
            continue;
        }
        let mut atts = match backend.list_attachments(&note.id) {
            Ok(atts) => atts,
            Err(error) => {
                report.errors.push(format!("{}: {error}", note.id));
                unlisted.insert(note.id.clone());
                continue;
            }
        };
        atts.sort_by(|left, right| left.name.cmp(&right.name).then_with(|| left.hash.cmp(&right.hash)));
        for att in atts {
            let base = safe_attachment_name(&att.name, &att.hash);
            let rel = deduped_attachment_path(&base, &att.hash, &mut claimed_attachments);
            let full = dir.join(from_slash(&rel));

            // Si otra nota de este mismo ciclo ya descargó este mismo hash, sólo
            // agregamos la referencia en el manifiesto.
            if let Some(existing) = next.attachments.get_mut(&rel) {
                if existing.hash == att.hash {
                    if !existing.note_ids.contains(&note.id) {
                        existing.note_ids.push(note.id.clone());
                        existing.note_ids.sort();
                    }
                    continue;
                }
            }

            // Lo que hay en disco manda sobre la descarga: sólo se escribe si el
            // archivo no existe o si es, byte a byte, el que se bajó la última vez.
            let prev = manifest.attachments.get(&rel);
            let local_sha = match fs::read(&full) {
                Ok(bytes) => Some((bytes_sha256_hex(&bytes), bytes.len())),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => {
                    // Está y no se puede leer: no hay forma de saber qué se pisaría.
                    report.errors.push(format!("{rel}: {error}"));
                    if let Some(prev) = prev {
                        next.attachments.insert(rel, prev.clone());
                    }
                    continue;
                }
            };
            if let Some((sha, len)) = local_sha {
                if sha == att.hash {
                    let mut entry = match prev {
                        Some(prev) if prev.hash == att.hash => prev.clone(),
                        // El mismo contenido sin entrada: se adopta sin bajarlo.
                        _ => AttachmentManifestEntry {
                            note_id: note.id.clone(),
                            note_ids: Vec::new(),
                            hash: att.hash.clone(),
                            path: rel.clone(),
                            bytes: len,
                            mtime: file_mtime_ms(&full),
                        },
                    };
                    if !entry.note_ids.contains(&note.id) {
                        entry.note_ids.push(note.id.clone());
                        entry.note_ids.sort();
                    }
                    next.attachments.insert(rel, entry);
                    continue;
                }
                if prev.map(|prev| prev.hash != sha).unwrap_or(true) {
                    // Hay bytes locales sin subir: no pisar el archivo. La entrada
                    // anterior queda como estaba, así el push todavía ve el cambio.
                    if kept_local.insert(rel.clone()) {
                        report.skipped_local += 1;
                        if prev.map(|prev| prev.hash != att.hash).unwrap_or(true) {
                            report.warnings.push(i18n::tf(
                                "sync.attachmentLocalChanges",
                                &[("path", &rel)],
                            ));
                        }
                    }
                    if let Some(prev) = prev {
                        next.attachments.insert(rel, prev.clone());
                    }
                    continue;
                }
            }

            let bytes = match backend.download_attachment(&note.id, &att.hash) {
                Ok(Some(bytes)) => bytes,
                Ok(None) => {
                    report
                        .errors
                        .push(i18n::tf("sync.attachmentNotFound", &[("path", &rel)]));
                    if let Some(prev) = prev {
                        next.attachments.insert(rel, prev.clone());
                    }
                    continue;
                }
                Err(error) => {
                    report.errors.push(format!("{rel}: {error}"));
                    if let Some(prev) = prev {
                        next.attachments.insert(rel, prev.clone());
                    }
                    continue;
                }
            };
            if let Some(parent) = full.parent() {
                if let Err(error) = fs::create_dir_all(parent) {
                    report.errors.push(format!("{rel}: {error}"));
                    continue;
                }
            }
            if let Err(error) = fs::write(&full, &bytes) {
                report.errors.push(format!("{rel}: {error}"));
                continue;
            }
            next.attachments.insert(
                rel.clone(),
                AttachmentManifestEntry {
                    note_id: note.id.clone(),
                    note_ids: vec![note.id.clone()],
                    hash: att.hash,
                    path: rel,
                    bytes: bytes.len(),
                    mtime: file_mtime_ms(&full),
                },
            );
        }
    }

    // Una nota que no se pudo listar no dice nada de sus adjuntos: olvidarlos
    // convertiría cada archivo intacto en un «cambio local» en el próximo pull.
    for (rel, entry) in &manifest.attachments {
        let known = unlisted.contains(&entry.note_id)
            || entry.note_ids.iter().any(|id| unlisted.contains(id));
        if known && !next.attachments.contains_key(rel) {
            next.attachments.insert(rel.clone(), entry.clone());
        }
    }

    write_manifest(dir, &next)?;
    Ok(report)
}

/// Disco → nube. Sólo sube archivos que el agente ya puede ver.
///
/// Las escrituras van por el proxy: un `402` no es un fallo, es el muro de
/// cuota. Cuando aparece, el archivo local **no se toca**, la entrada queda
/// marcada `pending` en `.firemd/manifest.json` y el ciclo deja de intentar
/// otras escrituras (todas fallarían igual).
pub fn push(backend: &dyn Backend, dir: &Path) -> Result<PushReport> {
    let folders = backend.folders()?;
    let mut manifest = read_manifest(dir);
    let mut report = PushReport::default();

    for path in list_markdown(dir)? {
        let name = path.rsplit('/').next().unwrap_or(&path).to_string();
        if is_conflict_copy(&name) {
            // Una copia de conflicto espera decisión humana: no se sube sola.
            report.skipped.push(path);
            continue;
        }

        let full = dir.join(from_slash(&path));
        let content = match fs::read_to_string(&full) {
            Ok(content) => content,
            Err(error) => {
                report.errors.push(format!("{path}: {error}"));
                continue;
            }
        };
        let kind = if name.to_lowercase().ends_with(".canvas") {
            NoteKind::Canvas
        } else {
            NoteKind::Note
        };
        let mtime = file_mtime_ms(&full);

        match manifest.get(&path).cloned() {
            None => {
                let segments: Vec<&str> = path.split('/').collect();
                if segments.len() < 2 {
                    report
                        .errors
                        .push(i18n::tf("sync.rootCreateBlocked", &[("path", &path)]));
                    continue;
                }
                // El camino relativo completo, no sólo el primer segmento: si no,
                // una nota nueva en `Proyectos/Novela/` podría caer en `Proyectos`.
                let folder_path = segments[..segments.len() - 1].join("/");
                let Some(folder) = folders
                    .iter()
                    .find(|folder| folder.path(&folders) == folder_path)
                    .or_else(|| folders.iter().find(|folder| folder.name == folder_path))
                else {
                    report.errors.push(i18n::tf(
                        "sync.folderNotFound",
                        &[("path", &path), ("folder", &folder_path)],
                    ));
                    continue;
                };
                let stem = name
                    .rsplit_once('.')
                    .map(|(stem, _)| stem)
                    .unwrap_or(&name)
                    .to_string();
                if folder.locked {
                    report.errors.push(i18n::tf(
                        "sync.encryptedFolderLocked",
                        &[("path", &path), ("folder", &folder_path)],
                    ));
                    continue;
                }
                let title = match kind {
                    NoteKind::Canvas => stem,
                    NoteKind::Note => title_from_markdown(&content, &stem),
                };
                match backend.create_note(folder, &title, &content, kind) {
                    Ok(written) => {
                        let entry =
                            ManifestEntry::new(written.id, Some(written.etag), &path, mtime)
                                .with_sha(Some(content_hash(&content)));
                        manifest.insert(&path, entry);
                        report.created.push(path);
                    }
                    Err(error) => report.errors.push(format!("{path}: {error}")),
                }
            }
            Some(entry) => {
                let unchanged = match &entry.sha {
                    Some(sha) => *sha == content_hash(&content),
                    None => mtime.unwrap_or(0.0) <= entry.mtime.unwrap_or(0.0),
                };
                if unchanged {
                    report.unchanged += 1;
                    continue;
                }

                // Ya sabemos que la nube no acepta escrituras: no se gasta una
                // operación (ni una espera de red) para el resto de los archivos.
                if let Some(wall) = &report.paused {
                    manifest.insert(&path, mark_pending(&entry, wall));
                    report.pending += 1;
                    continue;
                }

                let note = match backend.note(&entry.id)? {
                    Some(note) => note,
                    None => {
                        report
                            .errors
                            .push(i18n::tf("sync.noteDeleted", &[("path", &path)]));
                        continue;
                    }
                };
                if note.locked {
                    report
                        .errors
                        .push(i18n::tf("sync.encryptedLocked", &[("path", &path)]));
                    continue;
                }
                match backend.replace_body(&note, &content, entry.etag.as_deref()) {
                    Ok(written) => {
                        // Entrada nueva: se limpia cualquier marca de pendiente.
                        let next = ManifestEntry::new(written.id, Some(written.etag), &path, mtime)
                            .with_sha(Some(content_hash(&content)));
                        manifest.insert(&path, next);
                        report.updated += 1;
                    }
                    Err(error) if error.is_etag() => {
                        // Nunca se descarta el trabajo local en silencio: se guarda
                        // al lado y el original vuelve a la versión de la nube, así
                        // el próximo ciclo no vuelve a chocar.
                        let conflict = conflict_path(&path, &stamp_now());
                        fs::write(dir.join(from_slash(&conflict)), &content)?;
                        if let Ok(Some(fresh)) = backend.note(&entry.id) {
                            if let Ok(remote) = backend.read_body(&fresh) {
                                fs::write(&full, &remote.markdown)?;
                                manifest.insert(
                                    &path,
                                    ManifestEntry::new(
                                        fresh.id.clone(),
                                        Some(etag_of(&remote.markdown, remote.version)),
                                        &path,
                                        file_mtime_ms(&full),
                                    )
                                    .with_sha(Some(content_hash(&remote.markdown))),
                                );
                            }
                        }
                        report.conflicts.push(Conflict {
                            file: path.clone(),
                            conflict,
                        });
                    }
                    Err(error) => match error.quota().cloned() {
                        Some(wall) => {
                            // El archivo se queda como está y la entrada conserva
                            // el etag/sha de la nube: es la marca de pendiente.
                            manifest.insert(&path, mark_pending(&entry, &wall));
                            report.pending += 1;
                            report.paused = Some(wall);
                        }
                        None => report.errors.push(format!("{path}: {error}")),
                    },
                }
            }
        }
    }

    // Adjuntos binarios locales → nube: vincula cada adjunto a todas las notas
    // del manifiesto cuyo markdown lo referencia, excluyendo notas encriptadas
    // (el endpoint de adjuntos guarda blobs en texto plano). Falla cerrado por
    // nota usando `backend.note(&entry.id)` para no depender del tope de
    // `backend.notes()` ni permitir subidas si la consulta falla.
    if !manifest.files.is_empty() {
        let mut note_refs: Vec<(String, BTreeSet<String>)> = Vec::new();
        for (rel_note, entry) in &manifest.files {
            let Ok(content) = fs::read_to_string(dir.join(from_slash(rel_note))) else {
                continue;
            };
            let keys = collect_referenced_keys(&content);
            if keys.is_empty() {
                continue;
            }
            match backend.note(&entry.id) {
                Ok(Some(note)) if !note.encrypted => {
                    note_refs.push((entry.id.clone(), keys));
                }
                Ok(Some(_)) | Ok(None) | Err(_) => {
                    // Fail closed: skip attachment upload if the note is encrypted,
                    // missing remotely, or its encryption state cannot be verified.
                }
            }
        }

        for rel in list_attachments(dir)? {
            let full = dir.join(from_slash(&rel));
            let normalized = rel.replace('\\', "/");
            let name = normalized.rsplit('/').next().unwrap_or(&normalized);
            let target_ids: BTreeSet<String> = note_refs
                .iter()
                .filter(|(_, keys)| keys.contains(&normalized) || keys.contains(name))
                .map(|(id, _)| id.clone())
                .collect();
            // Read only what a note links: this loop runs every interval and a
            // vault of photos must not be read whole for files nobody uses.
            if target_ids.is_empty() {
                continue;
            }
            let bytes = match fs::read(&full) {
                Ok(bytes) => bytes,
                Err(error) => {
                    report.errors.push(format!("{rel}: {error}"));
                    continue;
                }
            };
            // Sólo se avisa de los que alguna nota usa: el ciclo corre cada pocos
            // segundos y un PDF suelto en la carpeta no es un error.
            if bytes.is_empty() || bytes.len() > MAX_ATTACHMENT_BYTES {
                report.errors.push(if bytes.is_empty() {
                    i18n::tf("sync.attachmentEmpty", &[("path", &rel)])
                } else {
                    i18n::tf("sync.attachmentTooLarge", &[("path", &rel)])
                });
                continue;
            }
            let target_vec: Vec<String> = target_ids.into_iter().collect();

            let sha = {
                use sha2::{Digest, Sha256};
                Sha256::digest(&bytes)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            };
            let already_synced = manifest
                .attachments
                .get(&rel)
                .map(|entry| {
                    let prev_ids = if !entry.note_ids.is_empty() {
                        let mut sorted = entry.note_ids.clone();
                        sorted.sort();
                        sorted
                    } else {
                        vec![entry.note_id.clone()]
                    };
                    entry.hash == sha && prev_ids == target_vec
                })
                .unwrap_or(false);
            if already_synced {
                continue;
            }

            let mime = mime_for_attachment(name);
            let mut linked_ids: Vec<String> = Vec::new();
            let mut last_hash = sha;
            for note_id in &target_vec {
                match backend.upload_attachment(note_id, name, mime, &bytes) {
                    Ok(Some(uploaded)) => {
                        last_hash = uploaded.hash;
                        linked_ids.push(note_id.clone());
                    }
                    Ok(None) => {}
                    Err(error) => report.errors.push(format!("{rel} ({note_id}): {error}")),
                }
            }
            if let Some(first_id) = linked_ids.first() {
                manifest.attachments.insert(
                    rel.clone(),
                    AttachmentManifestEntry {
                        note_id: first_id.clone(),
                        note_ids: linked_ids,
                        hash: last_hash,
                        path: rel,
                        bytes: bytes.len(),
                        mtime: file_mtime_ms(&full),
                    },
                );
            }
        }
    }

    write_manifest(dir, &manifest)?;
    Ok(report)
}

/// Marca un archivo como pendiente sin dejar de reconocer lo que ya está en la
/// nube: se conservan `id`, `etag` y `sha` (los campos que el CLI también lee)
/// y se agregan dos campos informativos. El próximo push exitoso escribe una
/// entrada nueva y la marca desaparece.
fn mark_pending(entry: &ManifestEntry, wall: &QuotaWall) -> ManifestEntry {
    let mut next = entry.clone();
    next.extra
        .insert("pending".into(), serde_json::Value::Bool(true));
    next.extra.insert(
        "pendingReason".into(),
        serde_json::Value::String(wall.state.clone()),
    );
    next
}

/// Un ciclo completo: bajar cambios, subir los locales.
pub fn cycle(backend: &dyn Backend, dir: &Path) -> Result<SyncReport> {
    let pull_report = pull(backend, dir, false)?;
    let push_report = push(backend, dir)?;
    Ok(SyncReport {
        pull: pull_report,
        push: push_report,
        finished_at: now_ms(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::{AppError, QuotaWall};
    use crate::firestore::Value;
    use crate::model::{Folder, NoteMeta};
    use std::cell::RefCell;
    use std::path::PathBuf;

    struct FakeBackend {
        uid: String,
        folders: Vec<Folder>,
        notes: RefCell<BTreeMap<String, (NoteMeta, String)>>,
        next_id: RefCell<usize>,
        /// (folder_id, título, kind) de cada nota creada por el push.
        created: RefCell<Vec<(String, String, String)>>,
        /// (note_id, hash) -> (name, content_type, bytes)
        attachments: RefCell<BTreeMap<(String, String), (String, String, Vec<u8>)>>,
        /// Fuerza un error en `download_attachment` para probar `PullReport.errors`.
        fail_download: RefCell<bool>,
        /// Muro de cuota activo: `replace_body` devuelve el 402 del proxy.
        wall: RefCell<Option<QuotaWall>>,
        /// El proxy responde 409 aunque el etag local sea el último.
        conflict409: RefCell<bool>,
        /// Cuántas escrituras de cuerpo se intentaron.
        writes: RefCell<usize>,
    }

    impl FakeBackend {
        fn new() -> Self {
            Self {
                uid: "agente".into(),
                folders: Vec::new(),
                notes: RefCell::new(BTreeMap::new()),
                next_id: RefCell::new(1),
                created: RefCell::new(Vec::new()),
                attachments: RefCell::new(BTreeMap::new()),
                fail_download: RefCell::new(false),
                wall: RefCell::new(None),
                conflict409: RefCell::new(false),
                writes: RefCell::new(0),
            }
        }

        fn add_folder(&mut self, id: &str, name: &str, parent_id: Option<&str>) {
            let mut acl = BTreeMap::new();
            acl.insert(
                "memberIds".to_string(),
                Value::Array(vec![Value::Str("agente".into())]),
            );
            self.folders.push(Folder {
                id: id.into(),
                name: name.into(),
                parent_id: parent_id.map(str::to_string),
                acl,
                encrypted: false,
                encrypted_key: None,
                encrypted_name: None,
                locked: false,
            });
        }

        fn add_note(&mut self, folder_id: Option<&str>, title: &str, body: &str) -> String {
            let id = format!("note{:02}", self.next_id.borrow());
            *self.next_id.borrow_mut() += 1;
            self.notes.borrow_mut().insert(
                id.clone(),
                (
                    NoteMeta {
                        id: id.clone(),
                        title: title.into(),
                        folder_id: folder_id.map(str::to_string),
                        kind: NoteKind::Note,
                        version: 1,
                        update_time: Some("2026-01-01T00:00:00Z".into()),
                        encrypted: false,
                        encrypted_key: None,
                        encrypted_meta: None,
                        locked: false,
                    },
                    body.into(),
                ),
            );
            id
        }

        fn body(&self, id: &str) -> String {
            self.notes.borrow().get(id).unwrap().1.clone()
        }

        /// Como en la nube: una nota cifrada no tiene título en claro.
        fn encrypt(&self, id: &str) {
            let mut notes = self.notes.borrow_mut();
            let (meta, stored) = notes.get_mut(id).unwrap();
            meta.encrypted = true;
            meta.locked = true;
            meta.title = String::new();
            *stored = "AQAC-ciphertext".into();
        }

        /// Simula que alguien editó la nota en la web.
        fn edit_remotely(&self, id: &str, body: &str) {
            let mut notes = self.notes.borrow_mut();
            let (meta, stored) = notes.get_mut(id).unwrap();
            meta.version += 1;
            *stored = body.to_string();
        }
    }

    impl Backend for FakeBackend {
        fn uid(&self) -> &str {
            &self.uid
        }

        fn folders(&self) -> Result<Vec<Folder>> {
            Ok(self.folders.clone())
        }

        fn notes(&self) -> Result<Vec<NoteMeta>> {
            Ok(self
                .notes
                .borrow()
                .values()
                .map(|(note, _)| note.clone())
                .collect())
        }

        fn note(&self, id: &str) -> Result<Option<NoteMeta>> {
            Ok(self.notes.borrow().get(id).map(|(note, _)| note.clone()))
        }

        fn read_body(&self, note: &NoteMeta) -> Result<crate::model::NoteBody> {
            if note.encrypted {
                return Err(AppError::Usage("encrypted".into()));
            }
            let notes = self.notes.borrow();
            let (_, body) = notes
                .get(&note.id)
                .ok_or_else(|| AppError::NotFound(format!("la nota {}", note.id)))?;
            Ok(crate::model::NoteBody {
                markdown: body.clone(),
                version: note.version,
            })
        }

        fn replace_body(
            &self,
            note: &NoteMeta,
            markdown: &str,
            expected_etag: Option<&str>,
        ) -> Result<crate::model::NoteWrite> {
            *self.writes.borrow_mut() += 1;
            if let Some(wall) = self.wall.borrow().clone() {
                return Err(AppError::Quota(wall));
            }
            if *self.conflict409.borrow() {
                return Err(AppError::Conflict { version: Some(9) });
            }
            let mut notes = self.notes.borrow_mut();
            let (meta, body) = notes
                .get_mut(&note.id)
                .ok_or_else(|| AppError::NotFound(format!("la nota {}", note.id)))?;
            let actual = etag_of(body, meta.version);
            if let Some(expected) = expected_etag {
                if expected != actual {
                    return Err(AppError::Etag(actual));
                }
            }
            meta.version += 1;
            *body = markdown.to_string();
            Ok(crate::model::NoteWrite {
                id: note.id.clone(),
                etag: etag_of(markdown, meta.version),
            })
        }

        fn create_note(
            &self,
            folder: &Folder,
            title: &str,
            body: &str,
            kind: NoteKind,
        ) -> Result<crate::model::NoteWrite> {
            let id = format!("note{:02}", self.next_id.borrow());
            *self.next_id.borrow_mut() += 1;
            self.notes.borrow_mut().insert(
                id.clone(),
                (
                    NoteMeta {
                        id: id.clone(),
                        title: title.into(),
                        folder_id: Some(folder.id.clone()),
                        kind,
                        version: 1,
                        update_time: Some("2026-01-01T00:00:00Z".into()),
                        encrypted: false,
                        encrypted_key: None,
                        encrypted_meta: None,
                        locked: false,
                    },
                    body.into(),
                ),
            );
            self.created.borrow_mut().push((
                folder.id.clone(),
                title.to_string(),
                kind.as_str().to_string(),
            ));
            Ok(crate::model::NoteWrite {
                id,
                etag: etag_of(body, 1),
            })
        }

        fn list_attachments(
            &self,
            note_id: &str,
        ) -> Result<Vec<crate::backend::AttachmentInfo>> {
            Ok(self
                .attachments
                .borrow()
                .iter()
                .filter(|((nid, _), _)| nid == note_id)
                .map(|((_, hash), (name, content_type, bytes))| crate::backend::AttachmentInfo {
                    hash: hash.clone(),
                    name: name.clone(),
                    content_type: content_type.clone(),
                    bytes: bytes.len(),
                })
                .collect())
        }

        fn download_attachment(&self, note_id: &str, hash: &str) -> Result<Option<Vec<u8>>> {
            if *self.fail_download.borrow() {
                return Err(AppError::Proxy("download boom".into()));
            }
            Ok(self
                .attachments
                .borrow()
                .get(&(note_id.to_string(), hash.to_string()))
                .map(|(_, _, bytes)| bytes.clone()))
        }

        fn upload_attachment(
            &self,
            note_id: &str,
            name: &str,
            content_type: &str,
            bytes: &[u8],
        ) -> Result<Option<crate::backend::AttachmentInfo>> {
            use sha2::{Digest, Sha256};
            let hash = Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            self.attachments.borrow_mut().insert(
                (note_id.to_string(), hash.clone()),
                (name.to_string(), content_type.to_string(), bytes.to_vec()),
            );
            Ok(Some(crate::backend::AttachmentInfo {
                hash,
                name: name.to_string(),
                content_type: content_type.to_string(),
                bytes: bytes.len(),
            }))
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "firemd-sync-{}-{}-{}",
            std::process::id(),
            tag,
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn pull_escribe_los_archivos_y_el_manifiesto() {
        let dir = temp_dir("pull");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "# Ideas\n\n- uno #producto\n");

        let report = pull(&backend, &dir, false).unwrap();

        assert_eq!(report.written, 1);
        assert_eq!(report.folders, 1);
        assert_eq!(
            read(&dir.join("Trabajo/Ideas.md")),
            "# Ideas\n\n- uno #producto\n"
        );

        let manifest = read_manifest(&dir);
        let entry = manifest.get("Trabajo/Ideas.md").unwrap();
        assert_eq!(entry.id, id);
        assert_eq!(entry.etag.as_deref(), Some("1-0ed29f4be911"));
        assert!(entry.sha.is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_salta_notas_cifradas_y_sigue() {
        let dir = temp_dir("pull-encrypted");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let secret = backend.add_note(Some("f1"), "", "");
        backend.encrypt(&secret);
        backend
            .upload_attachment(&secret, "foto.png", "image/png", b"sellado")
            .unwrap();
        // Sin título: cae en el mismo nombre que tendría la nota cifrada.
        backend.add_note(Some("f1"), "", "en claro\n");

        let report = pull(&backend, &dir, false).unwrap();

        assert_eq!(report.written, 1);
        assert_eq!(report.warnings.len(), 1);
        assert!(report.warnings[0].contains(&secret));
        assert_eq!(read(&dir.join("Trabajo/sin-titulo.md")), "en claro\n");
        let manifest = read_manifest(&dir);
        assert_eq!(manifest.files.len(), 1);
        assert!(manifest.attachments.is_empty());
        assert!(!pull_note(&backend, &dir, &secret).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_conserva_la_entrada_de_una_nota_que_paso_a_cifrada() {
        let dir = temp_dir("pull-became-encrypted");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "antes\n");
        backend
            .upload_attachment(&id, "foto.png", "image/png", b"bytes")
            .unwrap();
        pull(&backend, &dir, false).unwrap();
        backend.encrypt(&id);

        for prune in [false, true] {
            pull(&backend, &dir, prune).unwrap();
            let manifest = read_manifest(&dir);
            assert_eq!(manifest.get("Trabajo/Ideas.md").unwrap().id, id);
            assert_eq!(manifest.attachments.len(), 1);
            assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "antes\n");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_no_pisa_cambios_locales() {
        let dir = temp_dir("pull-local");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Ideas", "remoto\n");

        pull(&backend, &dir, false).unwrap();
        fs::write(dir.join("Trabajo/Ideas.md"), "local\n").unwrap();

        let report = pull(&backend, &dir, false).unwrap();
        assert_eq!(report.written, 0);
        assert_eq!(report.skipped_local, 1);
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "local\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_sube_la_edicion_local_y_actualiza_el_etag() {
        let dir = temp_dir("push");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "remoto\n");
        pull(&backend, &dir, false).unwrap();

        fs::write(dir.join("Trabajo/Ideas.md"), "editado\n").unwrap();
        let report = push(&backend, &dir).unwrap();

        assert_eq!(report.updated, 1);
        assert!(report.conflicts.is_empty());
        let manifest = read_manifest(&dir);
        let entry = manifest.get("Trabajo/Ideas.md").unwrap();
        assert_eq!(entry.id, id);
        assert_eq!(entry.sha.as_deref(), Some(&content_hash("editado\n")[..]));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_sin_cambios_no_hace_nada() {
        let dir = temp_dir("push-unchanged");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Ideas", "igual\n");
        pull(&backend, &dir, false).unwrap();

        let report = push(&backend, &dir).unwrap();
        assert_eq!(report.unchanged, 1);
        assert_eq!(report.updated, 0);
        assert_eq!(report.created.len(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_con_etag_viejo_crea_un_archivo_de_conflicto() {
        let dir = temp_dir("conflict");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "remoto\n");
        pull(&backend, &dir, false).unwrap();

        // Alguien editó en la web después del pull: el etag guardado quedó viejo.
        backend.edit_remotely(&id, "remoto v2\n");

        fs::write(dir.join("Trabajo/Ideas.md"), "local\n").unwrap();
        let report = push(&backend, &dir).unwrap();

        assert_eq!(report.updated, 0);
        assert_eq!(report.conflicts.len(), 1);
        let conflict = &report.conflicts[0];
        assert!(conflict.conflict.starts_with("Trabajo/Ideas.conflicto-"));
        assert_eq!(read(&dir.join(&conflict.conflict)), "local\n");
        // El original vuelve a la versión de la nube y la nube no se tocó.
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "remoto v2\n");
        assert_eq!(backend.body(&id), "remoto v2\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_crea_la_nota_nueva_dentro_de_la_carpeta() {
        let dir = temp_dir("create");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        pull(&backend, &dir, false).unwrap();

        fs::create_dir_all(dir.join("Trabajo")).unwrap();
        fs::write(dir.join("Trabajo/Nueva.md"), "# Título nuevo\n\ncuerpo\n").unwrap();
        let report = push(&backend, &dir).unwrap();

        assert_eq!(report.created, vec!["Trabajo/Nueva.md".to_string()]);
        let manifest = read_manifest(&dir);
        assert_eq!(manifest.get("Trabajo/Nueva.md").unwrap().id, "note01");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_crea_la_nota_en_la_carpeta_anidada_correcta() {
        let dir = temp_dir("nested-create");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Proyectos", None);
        backend.add_folder("f2", "Novela", Some("f1"));
        pull(&backend, &dir, false).unwrap();

        fs::create_dir_all(dir.join("Proyectos/Novela")).unwrap();
        fs::write(dir.join("Proyectos/Novela/Cap 2.md"), "# Cap 2\n").unwrap();
        let report = push(&backend, &dir).unwrap();

        assert_eq!(
            report.created,
            vec!["Proyectos/Novela/Cap 2.md".to_string()]
        );
        let created = backend.created.borrow();
        assert_eq!(
            created[0].0, "f2",
            "tiene que caer en Novela, no en Proyectos"
        );
        assert_eq!(created[0].1, "Cap 2");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_no_crea_notas_sueltas_en_la_raiz() {
        let dir = temp_dir("create-root");
        let backend = FakeBackend::new();
        fs::write(dir.join("Suelta.md"), "texto\n").unwrap();

        let report = push(&backend, &dir).unwrap();
        assert!(report.created.is_empty());
        assert_eq!(report.errors.len(), 1);
        assert!(report.errors[0].contains("create the note from the app"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_no_sube_las_copias_de_conflicto() {
        let dir = temp_dir("skip-conflict");
        let backend = FakeBackend::new();
        fs::create_dir_all(dir.join("Trabajo")).unwrap();
        fs::write(
            dir.join("Trabajo/Nota.conflicto-202601151430.md"),
            "local\n",
        )
        .unwrap();

        let report = push(&backend, &dir).unwrap();
        assert!(report.created.is_empty());
        assert_eq!(report.skipped.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn un_ciclo_baja_y_sube() {
        let dir = temp_dir("cycle");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Ideas", "remoto\n");

        let report = cycle(&backend, &dir).unwrap();
        assert_eq!(report.pull.written, 1);
        assert_eq!(report.push.unchanged, 1);
        assert!(report.finished_at > 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn las_carpetas_anidadas_arman_el_camino() {
        let dir = temp_dir("nested");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Proyectos", None);
        backend.add_folder("f2", "Novela", Some("f1"));
        backend.add_note(Some("f2"), "Cap 1", "texto\n");

        pull(&backend, &dir, false).unwrap();
        assert!(dir.join("Proyectos/Novela/Cap 1.md").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dos_notas_con_el_mismo_nombre_avisan() {
        let dir = temp_dir("dupe");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Igual", "uno\n");
        backend.add_note(Some("f1"), "Igual", "dos\n");

        let report = pull(&backend, &dir, false).unwrap();
        assert_eq!(report.written, 1);
        assert_eq!(report.warnings.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_descarga_adjuntos_del_backend() {
        let dir = temp_dir("pull-att");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "![foto](attachments/foto.png)\n");
        let png = vec![0x89, 0x50, 0x4e, 0x47, 1, 2, 3];
        backend
            .upload_attachment(&id, "foto.png", "image/png", &png)
            .unwrap();

        pull(&backend, &dir, false).unwrap();
        let saved = fs::read(dir.join("attachments/foto.png")).unwrap();
        assert_eq!(saved, png);
        let manifest = read_manifest(&dir);
        assert!(manifest.attachments.contains_key("attachments/foto.png"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_con_402_deja_el_archivo_y_la_entrada_pendiente_y_retoma_despues() {
        let dir = temp_dir("quota");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "remoto\n");
        pull(&backend, &dir, false).unwrap();
        fs::write(dir.join("Trabajo/Ideas.md"), "local\n").unwrap();

        // Sin saldo: el proxy rechaza con 402 y no se escribe nada.
        *backend.wall.borrow_mut() = Some(QuotaWall {
            state: "pay-exhausted".into(),
            renews_at: Some("2026-11-24T00:00:00.000Z".into()),
        });
        let report = push(&backend, &dir).unwrap();

        assert_eq!(report.updated, 0);
        assert_eq!(report.pending, 1);
        let wall = report.paused.as_ref().expect("el ciclo queda pausado");
        assert_eq!(wall.state, "pay-exhausted");
        assert_eq!(wall.renews_at.as_deref(), Some("2026-11-24T00:00:00.000Z"));
        assert!(report.errors.is_empty(), "el muro no es un error: {:?}", report.errors);
        // El archivo local no se toca y la nube tampoco.
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "local\n");
        assert_eq!(backend.body(&id), "remoto\n");

        // La entrada conserva lo que ya está en la nube y queda marcada pendiente.
        let manifest = read_manifest(&dir);
        let entry = manifest.get("Trabajo/Ideas.md").unwrap();
        assert_eq!(entry.etag.as_deref(), Some(&etag_of("remoto\n", 1)[..]));
        assert_eq!(entry.sha.as_deref(), Some(&content_hash("remoto\n")[..]));
        assert_eq!(
            entry.extra.get("pending").and_then(|value| value.as_bool()),
            Some(true)
        );
        assert_eq!(
            entry
                .extra
                .get("pendingReason")
                .and_then(|value| value.as_str()),
            Some("pay-exhausted")
        );

        // Se recarga: el mismo archivo, sin tocarlo, se sube solo.
        *backend.wall.borrow_mut() = None;
        let report = push(&backend, &dir).unwrap();
        assert_eq!(report.updated, 1);
        assert_eq!(report.pending, 0);
        assert!(report.paused.is_none());
        assert_eq!(backend.body(&id), "local\n");

        let manifest = read_manifest(&dir);
        let entry = manifest.get("Trabajo/Ideas.md").unwrap();
        assert_eq!(entry.sha.as_deref(), Some(&content_hash("local\n")[..]));
        assert!(!entry.extra.contains_key("pending"), "{entry:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_vincula_adjunto_a_todas_las_notas_que_lo_referencian() {
        let dir = temp_dir("push-att-refs");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let n1 = backend.add_note(Some("f1"), "Nota 1", "![[foto.png]]\n");
        let n2 = backend.add_note(Some("f1"), "Nota 2", "![img](attachments/foto.png)\n");
        let n3 = backend.add_note(Some("f1"), "Nota 3", "sin adjuntos\n");

        pull(&backend, &dir, false).unwrap();
        fs::create_dir_all(dir.join("attachments")).unwrap();
        let png = vec![0x89, 0x50, 0x4e, 0x47, 9, 8, 7];
        fs::write(dir.join("attachments/foto.png"), &png).unwrap();

        push(&backend, &dir).unwrap();

        let manifest = read_manifest(&dir);
        let entry = manifest.attachments.get("attachments/foto.png").unwrap();
        assert_eq!(entry.note_ids, vec![n1.clone(), n2.clone()]);
        assert_eq!(backend.list_attachments(&n1).unwrap().len(), 1);
        assert_eq!(backend.list_attachments(&n2).unwrap().len(), 1);
        assert_eq!(backend.list_attachments(&n3).unwrap().len(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_deduplica_adjuntos_con_mismo_nombre_y_distinto_hash() {
        let dir = temp_dir("pull-att-collide");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let n1 = backend.add_note(Some("f1"), "Nota 1", "![img](image.png)\n");
        let n2 = backend.add_note(Some("f1"), "Nota 2", "![img](image.png)\n");

        let b1 = b"AAAA-note1-image".to_vec();
        let b2 = b"BBBB-note2-image".to_vec();
        let h1 = bytes_sha256_hex(&b1);
        let h2 = bytes_sha256_hex(&b2);
        backend
            .attachments
            .borrow_mut()
            .insert((n1, h1.clone()), ("image.png".into(), "image/png".into(), b1.clone()));
        backend
            .attachments
            .borrow_mut()
            .insert((n2, h2.clone()), ("image.png".into(), "image/png".into(), b2.clone()));

        let report = pull(&backend, &dir, false).unwrap();
        assert!(report.errors.is_empty(), "{:?}", report.errors);

        let manifest = read_manifest(&dir);
        let deduped = format!("attachments/image-{}.png", &h2[..8]);
        assert!(manifest.attachments.contains_key("attachments/image.png"));
        assert!(manifest.attachments.contains_key(&deduped));
        assert_eq!(fs::read(dir.join("attachments/image.png")).unwrap(), b1);
        assert_eq!(fs::read(dir.join(&deduped)).unwrap(), b2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_no_pisa_adjunto_modificado_localmente_y_reporta_errores() {
        let dir = temp_dir("pull-att-guard-errors");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let n1 = backend.add_note(Some("f1"), "Nota 1", "![img](foto.png)\n");
        let n2 = backend.add_note(Some("f1"), "Nota 2", "![img](otro.png)\n");

        let remote_v1 = b"remote-v1".to_vec();
        let h1 = bytes_sha256_hex(&remote_v1);
        backend
            .attachments
            .borrow_mut()
            .insert((n1.clone(), h1.clone()), ("foto.png".into(), "image/png".into(), remote_v1));

        pull(&backend, &dir, false).unwrap();

        // Modificación local sin subir.
        let local_edit = b"local-modified-bytes".to_vec();
        fs::write(dir.join("attachments/foto.png"), &local_edit).unwrap();

        // La nube actualiza el adjunto y además agregamos un fallo de descarga.
        let remote_v2 = b"remote-v2".to_vec();
        let h2 = bytes_sha256_hex(&remote_v2);
        backend
            .attachments
            .borrow_mut()
            .insert((n2, h2), ("otro.png".into(), "image/png".into(), remote_v2));
        *backend.fail_download.borrow_mut() = true;

        let report = pull(&backend, &dir, false).unwrap();
        assert_eq!(report.skipped_local, 1, "debe respetar el adjunto editado localmente");
        assert_eq!(fs::read(dir.join("attachments/foto.png")).unwrap(), local_edit);
        assert!(
            !report.errors.is_empty(),
            "los errores de descarga deben quedar en PullReport.errors"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_no_pisa_un_adjunto_local_que_no_esta_en_el_manifiesto() {
        let dir = temp_dir("pull-att-no-prev");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Nota", "![img](foto.png)\n");
        let remote = b"remote-bytes".to_vec();
        let hash = bytes_sha256_hex(&remote);
        backend.attachments.borrow_mut().insert(
            (id.clone(), hash.clone()),
            ("foto.png".into(), "image/png".into(), remote.clone()),
        );

        let full = dir.join("attachments/foto.png");
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(&full, b"local-not-pushed").unwrap();

        let report = pull(&backend, &dir, false).unwrap();
        assert_eq!(fs::read(&full).unwrap(), b"local-not-pushed");
        assert_eq!(report.skipped_local, 1);
        assert!(report.warnings.iter().any(|w| w.contains("attachments/foto.png")));
        assert!(!read_manifest(&dir).attachments.contains_key("attachments/foto.png"));

        // El push lo sube como otro contenido: el de la nube sigue estando.
        push(&backend, &dir).unwrap();
        assert_eq!(backend.list_attachments(&id).unwrap().len(), 2);

        // El mismo contenido sin entrada se adopta en vez de avisar.
        let other = temp_dir("pull-att-adopt");
        let same = other.join("attachments/foto.png");
        fs::create_dir_all(same.parent().unwrap()).unwrap();
        fs::write(&same, &remote).unwrap();
        backend.attachments.borrow_mut().retain(|(_, h), _| *h == hash);
        *backend.fail_download.borrow_mut() = true;
        let report = pull(&backend, &other, false).unwrap();
        assert!(report.errors.is_empty() && report.warnings.is_empty());
        assert_eq!(read_manifest(&other).attachments["attachments/foto.png"].hash, hash);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn push_avisa_de_un_adjunto_de_mas_de_10_mb() {
        let dir = temp_dir("push-att-large");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Nota", "![img](grande.png)\n");
        pull(&backend, &dir, false).unwrap();
        fs::create_dir_all(dir.join("attachments")).unwrap();
        fs::write(dir.join("attachments/grande.png"), vec![1u8; MAX_ATTACHMENT_BYTES + 1]).unwrap();
        fs::write(dir.join("attachments/suelto.pdf"), vec![1u8; MAX_ATTACHMENT_BYTES + 1]).unwrap();

        let report = push(&backend, &dir).unwrap();
        assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
        assert!(report.errors[0].contains("grande.png"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_no_intenta_otras_escrituras_despues_del_402() {
        let dir = temp_dir("quota-batch");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "A", "remoto A\n");
        backend.add_note(Some("f1"), "B", "remoto B\n");
        pull(&backend, &dir, false).unwrap();
        fs::write(dir.join("Trabajo/A.md"), "local A\n").unwrap();
        fs::write(dir.join("Trabajo/B.md"), "local B\n").unwrap();

        *backend.wall.borrow_mut() = Some(QuotaWall {
            state: "free-exhausted".into(),
            renews_at: None,
        });
        let report = push(&backend, &dir).unwrap();

        assert_eq!(report.pending, 2, "los dos archivos quedan pendientes");
        assert_eq!(*backend.writes.borrow(), 1, "sólo se gasta un intento");
        let manifest = read_manifest(&dir);
        for path in ["Trabajo/A.md", "Trabajo/B.md"] {
            let entry = manifest.get(path).unwrap();
            assert_eq!(
                entry.extra.get("pending").and_then(|value| value.as_bool()),
                Some(true),
                "{path}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_no_pisa_un_archivo_pendiente_y_conserva_la_marca() {
        let dir = temp_dir("quota-pull");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Ideas", "remoto\n");
        pull(&backend, &dir, false).unwrap();
        fs::write(dir.join("Trabajo/Ideas.md"), "local\n").unwrap();
        *backend.wall.borrow_mut() = Some(QuotaWall {
            state: "pay-exhausted".into(),
            renews_at: None,
        });
        push(&backend, &dir).unwrap();

        // Un ciclo completo con el muro puesto: el pull respeta el trabajo local.
        let report = cycle(&backend, &dir).unwrap();
        assert_eq!(report.pull.skipped_local, 1);
        assert_eq!(report.push.pending, 1);
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "local\n");
        let manifest = read_manifest(&dir);
        assert!(manifest
            .get("Trabajo/Ideas.md")
            .unwrap()
            .extra
            .contains_key("pending"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_con_409_del_proxy_conserva_el_trabajo_local() {
        let dir = temp_dir("proxy-conflict");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "remoto\n");
        pull(&backend, &dir, false).unwrap();

        fs::write(dir.join("Trabajo/Ideas.md"), "local\n").unwrap();
        *backend.conflict409.borrow_mut() = true;
        let report = push(&backend, &dir).unwrap();

        assert_eq!(report.updated, 0);
        assert_eq!(report.conflicts.len(), 1);
        let conflict = &report.conflicts[0];
        assert_eq!(read(&dir.join(&conflict.conflict)), "local\n");
        // La nube no se tocó y el original vuelve a lo remoto.
        assert_eq!(backend.body(&id), "remoto\n");
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "remoto\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_note_baja_un_cambio_remoto_inmediato_y_respeta_cambios_locales() {
        let dir = temp_dir("pull-note");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Ideas", "v1\n");
        pull(&backend, &dir, false).unwrap();

        // Cambio remoto en la nube → pull_note lo trae sin esperar al ciclo completo.
        backend.edit_remotely(&id, "v2 remoto\n");
        assert!(pull_note(&backend, &dir, &id).unwrap());
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "v2 remoto\n");

        // Con cambio local sin subir → pull_note no lo pisa.
        fs::write(dir.join("Trabajo/Ideas.md"), "local sin subir\n").unwrap();
        backend.edit_remotely(&id, "v3 remoto\n");
        assert!(!pull_note(&backend, &dir, &id).unwrap());
        assert_eq!(read(&dir.join("Trabajo/Ideas.md")), "local sin subir\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn encrypted_note_without_grant_is_skipped_with_warning_and_sync_continues() {
        let dir = temp_dir("enc-locked-skip");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        backend.add_note(Some("f1"), "Publica", "hola\n");
        let locked_id = backend.add_note(Some("f1"), "", "ciphertext");
        {
            let mut notes = backend.notes.borrow_mut();
            let (meta, _) = notes.get_mut(&locked_id).unwrap();
            meta.encrypted = true;
            meta.locked = true;
        }

        let report = pull(&backend, &dir, false).unwrap();
        assert_eq!(report.written, 1);
        assert!(dir.join("Trabajo/Publica.md").exists());
        assert_eq!(report.warnings.len(), 1);
        assert!(
            report.warnings[0].contains(&locked_id),
            "expected warning mentioning {locked_id}, got {:?}",
            report.warnings
        );
        assert!(report.errors.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn encrypted_note_with_grant_pulls_edits_and_pushes_ciphertext() {
        use crate::fmd1;
        use crate::grants::{self, KeyStore, NoteMetaPayload, UMK_GRANT_SLOT};

        struct EncryptedFakeBackend {
            folder: Folder,
            note_id: String,
            keys: KeyStore,
            encrypted_key: String,
            encrypted_meta: String,
            ciphertext: RefCell<String>,
            version: RefCell<i64>,
        }

        impl EncryptedFakeBackend {
            fn meta(&self) -> NoteMeta {
                let fk = self
                    .keys
                    .folder_key(&self.folder.id, self.folder.encrypted_key.as_deref())
                    .unwrap();
                let ck = grants::open_note_key(&fk, &self.note_id, &self.encrypted_key).unwrap();
                let payload =
                    grants::open_note_meta(&ck, &self.note_id, &self.encrypted_meta).unwrap();
                NoteMeta {
                    id: self.note_id.clone(),
                    title: payload.title,
                    folder_id: Some(self.folder.id.clone()),
                    kind: NoteKind::Note,
                    version: *self.version.borrow(),
                    update_time: None,
                    encrypted: true,
                    encrypted_key: Some(self.encrypted_key.clone()),
                    encrypted_meta: Some(self.encrypted_meta.clone()),
                    locked: false,
                }
            }
        }

        impl Backend for EncryptedFakeBackend {
            fn uid(&self) -> &str {
                "user1"
            }
            fn folders(&self) -> Result<Vec<Folder>> {
                Ok(vec![self.folder.clone()])
            }
            fn notes(&self) -> Result<Vec<NoteMeta>> {
                Ok(vec![self.meta()])
            }
            fn note(&self, id: &str) -> Result<Option<NoteMeta>> {
                Ok((id == self.note_id).then(|| self.meta()))
            }
            fn read_body(&self, note: &NoteMeta) -> Result<crate::model::NoteBody> {
                let fk = self
                    .keys
                    .folder_key(&self.folder.id, self.folder.encrypted_key.as_deref())
                    .unwrap();
                let ck = grants::open_note_key(&fk, &note.id, &self.encrypted_key).unwrap();
                let plain = grants::open_note_body(&ck, &note.id, &self.ciphertext.borrow())?;
                Ok(crate::model::NoteBody {
                    markdown: plain,
                    version: *self.version.borrow(),
                })
            }
            fn replace_body(
                &self,
                note: &NoteMeta,
                markdown: &str,
                expected_etag: Option<&str>,
            ) -> Result<crate::model::NoteWrite> {
                let current = self.read_body(note)?;
                if let Some(expected) = expected_etag {
                    let actual = etag_of(&current.markdown, note.version);
                    if expected != actual {
                        return Err(AppError::Etag(actual));
                    }
                }
                let fk = self
                    .keys
                    .folder_key(&self.folder.id, self.folder.encrypted_key.as_deref())
                    .unwrap();
                let ck = grants::open_note_key(&fk, &note.id, &self.encrypted_key).unwrap();
                let sealed = grants::seal_note_body(&ck, &note.id, markdown)?;
                *self.ciphertext.borrow_mut() = sealed;
                *self.version.borrow_mut() += 1;
                Ok(crate::model::NoteWrite {
                    id: note.id.clone(),
                    etag: etag_of(markdown, *self.version.borrow()),
                })
            }
            fn create_note(
                &self,
                _folder: &Folder,
                _title: &str,
                _body: &str,
                _kind: NoteKind,
            ) -> Result<crate::model::NoteWrite> {
                unreachable!()
            }
        }

        let umk = fmd1::random_key().unwrap();
        let fk = fmd1::random_key().unwrap();
        let ck = fmd1::random_key().unwrap();
        let enc_fk = grants::wrap_folder_key(&umk, "f-enc", &fk).unwrap();
        let enc_name = grants::seal_folder_name(&fk, "f-enc", "Secret").unwrap();
        let enc_ck = grants::wrap_note_key(&fk, "f-enc", "n-enc", &ck).unwrap();
        let enc_meta = grants::seal_note_meta(
            &ck,
            "n-enc",
            &NoteMetaPayload {
                title: "Diary".into(),
                tags: vec![],
            },
        )
        .unwrap();
        let enc_body = grants::seal_note_body(&ck, "n-enc", "initial secret\n").unwrap();

        let backend = EncryptedFakeBackend {
            folder: Folder {
                id: "f-enc".into(),
                name: grants::open_folder_name(&fk, "f-enc", &enc_name).unwrap(),
                parent_id: None,
                acl: BTreeMap::new(),
                encrypted: true,
                encrypted_key: Some(enc_fk),
                encrypted_name: Some(enc_name),
                locked: false,
            },
            note_id: "n-enc".into(),
            keys: KeyStore::default().with_grant(UMK_GRANT_SLOT, umk),
            encrypted_key: enc_ck,
            encrypted_meta: enc_meta,
            ciphertext: RefCell::new(enc_body),
            version: RefCell::new(1),
        };

        let dir = temp_dir("enc-roundtrip");
        let pull_report = pull(&backend, &dir, false).unwrap();
        assert_eq!(pull_report.written, 1);
        assert_eq!(read(&dir.join("Secret/Diary.md")), "initial secret\n");

        fs::write(dir.join("Secret/Diary.md"), "updated secret plaintext\n").unwrap();
        let push_report = push(&backend, &dir).unwrap();
        assert_eq!(push_report.updated, 1);
        assert!(push_report.errors.is_empty());

        let stored_on_server = backend.ciphertext.borrow().clone();
        assert!(grants::is_fmd1_string(&stored_on_server));
        assert!(!stored_on_server.contains("updated secret plaintext"));
        assert_eq!(
            grants::open_note_body(&ck, "n-enc", &stored_on_server).unwrap(),
            "updated secret plaintext\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_does_not_upload_plaintext_attachment_for_encrypted_note() {
        let dir = temp_dir("enc-attachment-skip");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Convertida", "![pic](secret.png)\n");
        pull(&backend, &dir, false).unwrap();

        // Write a local attachment referenced by the note file.
        fs::write(dir.join("secret.png"), b"PNG-SECRET-BYTES").unwrap();

        // Note becomes encrypted remotely while local file still exists.
        {
            let mut notes = backend.notes.borrow_mut();
            let (meta, _) = notes.get_mut(&id).unwrap();
            meta.encrypted = true;
            meta.locked = true;
        }

        let _report = push(&backend, &dir).unwrap();
        assert!(
            backend.attachments.borrow().is_empty(),
            "must never upload plaintext attachment referenced by an encrypted note"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_skips_attachment_when_note_lookup_fails() {
        struct FailingLookupBackend<'a> {
            inner: &'a FakeBackend,
            missing: bool,
        }
        impl Backend for FailingLookupBackend<'_> {
            fn uid(&self) -> &str {
                self.inner.uid()
            }
            fn folders(&self) -> Result<Vec<Folder>> {
                self.inner.folders()
            }
            fn notes(&self) -> Result<Vec<NoteMeta>> {
                Err(AppError::Proxy("boom".into()))
            }
            fn note(&self, _id: &str) -> Result<Option<NoteMeta>> {
                if self.missing {
                    Ok(None)
                } else {
                    Err(AppError::Proxy("boom".into()))
                }
            }
            fn read_body(&self, note: &NoteMeta) -> Result<crate::model::NoteBody> {
                self.inner.read_body(note)
            }
            fn replace_body(
                &self,
                note: &NoteMeta,
                markdown: &str,
                expected_etag: Option<&str>,
            ) -> Result<crate::model::NoteWrite> {
                self.inner.replace_body(note, markdown, expected_etag)
            }
            fn create_note(
                &self,
                folder: &Folder,
                title: &str,
                body: &str,
                kind: NoteKind,
            ) -> Result<crate::model::NoteWrite> {
                self.inner.create_note(folder, title, body, kind)
            }
            fn upload_attachment(
                &self,
                note_id: &str,
                name: &str,
                content_type: &str,
                bytes: &[u8],
            ) -> Result<Option<crate::backend::AttachmentInfo>> {
                self.inner
                    .upload_attachment(note_id, name, content_type, bytes)
            }
        }

        let dir = temp_dir("enc-attachment-fail-closed");
        let mut backend = FakeBackend::new();
        backend.add_folder("f1", "Trabajo", None);
        let id = backend.add_note(Some("f1"), "Convertida", "![pic](secret.png)\n");
        pull(&backend, &dir, false).unwrap();

        fs::write(dir.join("secret.png"), b"PNG-SECRET-BYTES").unwrap();
        {
            let mut notes = backend.notes.borrow_mut();
            let (meta, _) = notes.get_mut(&id).unwrap();
            meta.encrypted = true;
            meta.locked = true;
        }

        let failing_err = FailingLookupBackend {
            inner: &backend,
            missing: false,
        };
        let _report = push(&failing_err, &dir).unwrap();
        assert!(
            backend.attachments.borrow().is_empty(),
            "must fail closed and skip upload when note lookup returns Err"
        );

        let failing_none = FailingLookupBackend {
            inner: &backend,
            missing: true,
        };
        let _report = push(&failing_none, &dir).unwrap();
        assert!(
            backend.attachments.borrow().is_empty(),
            "must fail closed and skip upload when note lookup returns Ok(None)"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
