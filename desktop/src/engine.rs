//! El hilo de sincronización. Corre aparte de la UI para que un ciclo lento no
//! congele la ventana, y expone su estado por un `Mutex<Status>` que la UI lee.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::Serialize;

use crate::auth;
use crate::backend::FirestoreBackend;
use crate::error::{QuotaWall, Result};
use crate::i18n;
use crate::proxy;
use crate::sse::{backoff_delay, stream_sync_events, StreamOutcome};
use crate::sync::{cycle, pull_note, SyncReport};

#[derive(Debug, Clone, Default, Serialize)]
pub struct Status {
    pub running: bool,
    pub auto: bool,
    pub interval_secs: u64,
    pub vault: Option<String>,
    pub logged_in: bool,
    pub uid: Option<String>,
    /// La sesión es una cuenta del sitio (login con Google), no un agente anónimo.
    pub account: bool,
    pub email: Option<String>,
    pub syncing: bool,
    pub last_sync: Option<u64>,
    pub last_error: Option<String>,
    /// La nube dejó de aceptar escrituras (cuota, saldo o tope de 100 MB). No
    /// es un error: los archivos quedan pendientes y se suben solos cuando el
    /// muro se levante. La bandeja y la ventana lo muestran tal cual.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<QuotaWall>,
    /// Archivos con cambios locales esperando subir.
    pub pending: usize,
    /// `true` mientras el canal SSE (`GET /v1/sync/events`) está conectado.
    pub realtime: bool,
    pub last_report: Option<SyncReport>,
}

enum Command {
    Sync,
    NoteChanged(String),
    Realtime(bool),
    SetAuto(bool),
    SetInterval(u64),
    SetVault(Option<PathBuf>),
    Stop,
}

pub struct Engine {
    tx: Sender<Command>,
    status: Arc<Mutex<Status>>,
    handle: Option<thread::JoinHandle<()>>,
}

impl Engine {
    pub fn start(vault: Option<PathBuf>, auto: bool, interval_secs: u64) -> Self {
        let (tx, rx) = channel();
        let status = Arc::new(Mutex::new(Status {
            running: true,
            auto,
            interval_secs,
            vault: vault.as_ref().map(|path| path.display().to_string()),
            ..Default::default()
        }));
        refresh_identity(&status);

        let worker_status = Arc::clone(&status);
        let worker_tx = tx.clone();
        let handle = thread::Builder::new()
            .name("firemd-sync".into())
            .spawn(move || worker(rx, worker_tx, worker_status, vault, auto, interval_secs))
            .ok();

        Self { tx, status, handle }
    }

    pub fn status(&self) -> Status {
        self.status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn refresh_identity(&self) {
        refresh_identity(&self.status);
    }

    pub fn sync_now(&self) -> Result<()> {
        self.send(Command::Sync)
    }

    pub fn set_auto(&self, auto: bool) -> Result<()> {
        self.send(Command::SetAuto(auto))
    }

    pub fn set_interval(&self, seconds: u64) -> Result<()> {
        self.send(Command::SetInterval(seconds))
    }

    pub fn set_vault(&self, vault: Option<PathBuf>) -> Result<()> {
        self.send(Command::SetVault(vault))
    }

    pub fn stop(&mut self) {
        let _ = self.tx.send(Command::Stop);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }

    fn send(&self, command: Command) -> Result<()> {
        self.tx
            .send(command)
            .map_err(|_| crate::error::AppError::Usage(i18n::t("engine.notRunning")))
    }
}

fn update(status: &Arc<Mutex<Status>>, change: impl FnOnce(&mut Status)) {
    let mut guard = status
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    change(&mut guard);
}

fn refresh_identity(status: &Arc<Mutex<Status>>) {
    let credentials = auth::load_credentials();
    update(status, |current| {
        current.logged_in = credentials
            .as_ref()
            .is_some_and(|credentials| credentials.has_refresh_token());
        current.uid = credentials
            .as_ref()
            .map(|credentials| credentials.uid.clone())
            .filter(|uid| !uid.is_empty());
        current.account = credentials
            .as_ref()
            .is_some_and(|credentials| credentials.is_account());
        current.email = credentials
            .as_ref()
            .and_then(|credentials| credentials.email.clone())
            .filter(|email| !email.is_empty());
    });
}

fn spawn_sse_listener(tx: Sender<Command>, stop: Arc<AtomicBool>) -> Option<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("firemd-sse".into())
        .spawn(move || {
            let mut attempt: u32 = 0;
            while !stop.load(Ordering::Relaxed) {
                let token = match auth::id_token(false) {
                    Ok((token, _)) => token,
                    Err(_) => {
                        let _ = tx.send(Command::Realtime(false));
                        attempt = attempt.saturating_add(1);
                        sleep_until_stopped(&stop, backoff_delay(attempt));
                        continue;
                    }
                };
                let _ = tx.send(Command::Realtime(true));
                let outcome = stream_sync_events(&proxy::base_url(), &token, &stop, |event| {
                    let _ = tx.send(Command::NoteChanged(event.id));
                });
                match outcome {
                    StreamOutcome::Disconnected => {
                        attempt = 0;
                    }
                    StreamOutcome::Fallback { .. } => {
                        let _ = tx.send(Command::Realtime(false));
                        attempt = attempt.saturating_add(1);
                    }
                }
                if !stop.load(Ordering::Relaxed) {
                    sleep_until_stopped(&stop, backoff_delay(attempt));
                }
            }
            let _ = tx.send(Command::Realtime(false));
        })
        .ok()
}

fn sleep_until_stopped(stop: &AtomicBool, duration: Duration) {
    let step = Duration::from_millis(250);
    let mut remaining = duration;
    while !remaining.is_zero() && !stop.load(Ordering::Relaxed) {
        let wait = remaining.min(step);
        thread::sleep(wait);
        remaining = remaining.saturating_sub(wait);
    }
}

fn worker(
    rx: Receiver<Command>,
    tx: Sender<Command>,
    status: Arc<Mutex<Status>>,
    mut vault: Option<PathBuf>,
    mut auto: bool,
    mut interval: u64,
) {
    let mut sse_stop: Option<Arc<AtomicBool>> = None;
    let mut sse_handle: Option<thread::JoinHandle<()>> = None;

    let sync_sse = |enabled: bool,
                    sse_stop: &mut Option<Arc<AtomicBool>>,
                    sse_handle: &mut Option<thread::JoinHandle<()>>| {
        if enabled && sse_handle.is_none() {
            let stop = Arc::new(AtomicBool::new(false));
            *sse_handle = spawn_sse_listener(tx.clone(), Arc::clone(&stop));
            *sse_stop = Some(stop);
        } else if !enabled {
            if let Some(stop) = sse_stop.take() {
                stop.store(true, Ordering::Relaxed);
            }
            if let Some(handle) = sse_handle.take() {
                let _ = handle.join();
            }
        }
    };

    sync_sse(auto && vault.is_some(), &mut sse_stop, &mut sse_handle);

    loop {
        let command = if auto && vault.is_some() {
            match rx.recv_timeout(Duration::from_secs(interval.max(2))) {
                Ok(command) => Some(command),
                Err(RecvTimeoutError::Timeout) => Some(Command::Sync),
                Err(RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(command) => Some(command),
                Err(_) => break,
            }
        };

        match command {
            None | Some(Command::Stop) => break,
            Some(Command::Sync) => run_sync(&status, vault.as_deref()),
            Some(Command::NoteChanged(note_id)) => run_pull_note(&status, vault.as_deref(), &note_id),
            Some(Command::Realtime(active)) => {
                update(&status, |current| current.realtime = active);
            }
            Some(Command::SetAuto(enabled)) => {
                auto = enabled;
                update(&status, |current| current.auto = enabled);
                sync_sse(auto && vault.is_some(), &mut sse_stop, &mut sse_handle);
            }
            Some(Command::SetInterval(seconds)) => {
                interval = seconds.max(2);
                update(&status, |current| current.interval_secs = interval);
            }
            Some(Command::SetVault(directory)) => {
                let shown = directory.as_ref().map(|path| path.display().to_string());
                vault = directory;
                update(&status, |current| current.vault = shown);
                sync_sse(auto && vault.is_some(), &mut sse_stop, &mut sse_handle);
            }
        }
    }

    sync_sse(false, &mut sse_stop, &mut sse_handle);

    update(&status, |current| {
        current.running = false;
        current.syncing = false;
        current.realtime = false;
    });
}

fn run_pull_note(status: &Arc<Mutex<Status>>, vault: Option<&Path>, note_id: &str) {
    let Some(directory) = vault else {
        return;
    };
    if let Ok(backend) = FirestoreBackend::open() {
        if let Err(error) = pull_note(&backend, directory, note_id) {
            update(status, |current| {
                current.last_error = Some(error.to_string());
            });
        } else {
            update(status, |current| {
                current.last_sync = Some(now_ms());
            });
        }
    }
}

fn run_sync(status: &Arc<Mutex<Status>>, vault: Option<&Path>) {
    let Some(directory) = vault else {
        update(status, |current| {
            current.last_error = Some(i18n::t("engine.chooseFolder"));
        });
        return;
    };

    update(status, |current| {
        current.syncing = true;
        current.last_error = None;
    });

    let result = FirestoreBackend::open().and_then(|backend| cycle(&backend, directory));

    match result {
        Ok(report) => {
            let paused = report.push.paused.clone();
            let pending = report.push.pending;
            update(status, |current| {
                current.last_report = Some(report);
                current.last_sync = Some(now_ms());
                current.last_error = None;
                current.paused = paused;
                current.pending = pending;
            });
        }
        Err(error) => update(status, |current| {
            current.last_error = Some(error.to_string());
        }),
    }

    refresh_identity(status);
    update(status, |current| current.syncing = false);
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
