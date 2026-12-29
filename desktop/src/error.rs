//! Un solo tipo de error para todo el motor: los mensajes se muestran tal cual
//! en la UI, así que salen del catálogo (`i18n.rs`) y son accionables.

use serde::{Deserialize, Serialize};
use crate::i18n;

/// La nube dejó de aceptar escrituras: cuota diaria agotada, saldo en cero o el
/// stock de 100 MB cruzado (`docs/proxy.md` §2). La escritura no ocurrió, así que
/// el archivo local queda pendiente en el manifiesto y el ciclo siguiente lo
/// reintenta cuando el muro se levante (se renueva la cuota o se recarga).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaWall {
    /// `free-exhausted` | `pay-exhausted` | `storage-over` | otro estado del proxy.
    pub state: String,
    /// Instante en que vuelve la cuota (`00:00 UTC`), si el proxy lo mandó.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renews_at: Option<String>,
}

impl QuotaWall {
    pub fn is_storage(&self) -> bool {
        self.state == "storage-over"
    }

    /// Texto corto y accionable para la bandeja y la ventana.
    pub fn message(&self) -> String {
        match self.state.as_str() {
            "storage-over" => i18n::t("error.quota.storageOver"),
            "free-exhausted" => i18n::t("error.quota.freeExhausted"),
            "pay-exhausted" => i18n::t("error.quota.payExhausted"),
            _ => i18n::t("error.quota.default"),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("auth: {0}")]
    Auth(String),
    #[error("firestore: {0}")]
    Firestore(String),
    /// El etag local no coincide con el remoto: nunca se pisa la nube a ciegas.
    #[error("{}", i18n::tf("error.etag", &[("etag", .0)]))]
    Etag(String),
    /// El proxy rechazó la escritura porque la nota cambió entre la lectura y
    /// el envío (409). Se resuelve igual que un etag viejo: copia de conflicto.
    #[error("{}", i18n::t("error.conflict"))]
    Conflict { version: Option<i64> },
    #[error("{}", i18n::tf("error.notFound", &[("target", .0)]))]
    NotFound(String),
    #[error("{}", i18n::t("error.notLoggedIn"))]
    NotLoggedIn,
    #[error("{}", i18n::t("error.forbidden"))]
    Forbidden,
    #[error("{0}")]
    Locked(String),
    #[error("{0}")]
    Usage(String),
    #[error("proxy: {0}")]
    Proxy(String),
    #[error("{}", .0.message())]
    Quota(QuotaWall),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("http: {0}")]
    Http(#[from] reqwest::Error),
}

pub type Result<T> = std::result::Result<T, AppError>;

impl AppError {
    /// Código estable para que la UI distinga conflictos de fallos reales.
    pub fn code(&self) -> &'static str {
        match self {
            AppError::Etag(_) | AppError::Conflict { .. } => "E_ETAG",
            AppError::NotLoggedIn => "E_AUTH",
            AppError::Auth(_) => "E_AUTH",
            AppError::NotFound(_) => "E_NOT_FOUND",
            AppError::Forbidden => "E_FORBIDDEN",
            AppError::Locked(_) => "E_LOCKED",
            AppError::Usage(_) => "E_USAGE",
            AppError::Quota(_) => "E_QUOTA",
            _ => "E_OTHER",
        }
    }

    /// Un conflicto de edición no es un bug: el push guarda la copia local.
    pub fn is_etag(&self) -> bool {
        matches!(self, AppError::Etag(_) | AppError::Conflict { .. })
    }

    /// El muro de cuota se muestra como estado, no como error del motor.
    pub fn quota(&self) -> Option<&QuotaWall> {
        match self {
            AppError::Quota(wall) => Some(wall),
            _ => None,
        }
    }
}

/// Error serializable para cruzar el puente de Tauri.
impl serde::Serialize for AppError {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("AppError", 2)?;
        state.serialize_field("code", self.code())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}
