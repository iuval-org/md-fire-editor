//! Suscriptor SSE para el canal realtime del escritorio (`GET /v1/sync/events`).
//!
//! Mantiene una conexión persistente autenticada con el ID token. Al recibir
//! `event: note`, avisa al motor para bajar esa nota de inmediato. Si el canal
//! no está disponible (`404`, `402`, `503`, `401`) o falla la red, el motor cae
//! al polling de 15 s (gratis, D9) sin romper la sincronización.

use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;

/// Payload de `event: note` emitido por `GET /v1/sync/events`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SyncNoteEvent {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub version: i64,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: Option<String>,
}

/// Resultado de un intento de conexión al canal SSE.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamOutcome {
    /// El servidor cerró la conexión o se pidió detener el stream.
    Disconnected,
    /// El canal no está disponible (404/402/503/401) o la red falló: caer a polling.
    Fallback {
        status: Option<u16>,
        reason: String,
    },
}

/// Parser incremental de Server-Sent Events.
///
/// Solo emite eventos `note`; los comentarios (`: ping` heartbeat) y `retry:`
/// se procesan sin generar entregas.
#[derive(Debug, Default)]
pub struct SseParser {
    event: Option<String>,
    data: Vec<String>,
    pub retry_ms: Option<u64>,
}

impl SseParser {
    pub fn push_line(&mut self, raw_line: &str) -> Option<SyncNoteEvent> {
        let line = raw_line.trim_end_matches(['\r', '\n']);

        if line.is_empty() {
            return self.flush();
        }
        if line.starts_with(':') {
            return None;
        }
        if let Some(value) = line.strip_prefix("event:") {
            self.event = Some(value.trim().to_string());
            return None;
        }
        if let Some(value) = line.strip_prefix("data:") {
            let chunk = value.strip_prefix(' ').unwrap_or(value);
            self.data.push(chunk.to_string());
            return None;
        }
        if let Some(value) = line.strip_prefix("retry:") {
            if let Ok(ms) = value.trim().parse::<u64>() {
                self.retry_ms = Some(ms);
            }
            return None;
        }
        None
    }

    fn flush(&mut self) -> Option<SyncNoteEvent> {
        let event_name = self.event.take();
        if self.data.is_empty() {
            return None;
        }
        let payload = self.data.join("\n");
        self.data.clear();

        if event_name.as_deref() != Some("note") {
            return None;
        }
        serde_json::from_str::<SyncNoteEvent>(&payload)
            .ok()
            .filter(|event| !event.id.is_empty())
    }
}

/// Backoff exponencial acotado para reconectar el canal SSE: 1s, 2s, 4s... máx 30s.
pub fn backoff_delay(attempt: u32) -> Duration {
    let shift = attempt.min(5);
    let secs = (1u64 << shift).min(30);
    Duration::from_secs(secs)
}

/// Abre `GET {base_url}/v1/sync/events` y entrega cada `SyncNoteEvent` a `on_event`.
pub fn stream_sync_events<F>(
    base_url: &str,
    token: &str,
    stop: &AtomicBool,
    mut on_event: F,
) -> StreamOutcome
where
    F: FnMut(SyncNoteEvent),
{
    let client = match reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return StreamOutcome::Fallback {
                status: None,
                reason: error.to_string(),
            };
        }
    };

    let url = format!("{}/v1/sync/events", base_url.trim_end_matches('/'));
    let response = match client
        .get(&url)
        .bearer_auth(token)
        .header("Accept", "text/event-stream")
        .send()
    {
        Ok(response) => response,
        Err(error) => {
            return StreamOutcome::Fallback {
                status: None,
                reason: error.to_string(),
            };
        }
    };

    let status = response.status();
    if !status.is_success() {
        return StreamOutcome::Fallback {
            status: Some(status.as_u16()),
            reason: format!("HTTP {}", status.as_u16()),
        };
    }

    let mut parser = SseParser::default();
    let mut reader = BufReader::new(response);
    let mut line = String::new();

    while !stop.load(Ordering::Relaxed) {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => return StreamOutcome::Disconnected,
            Ok(_) => {
                if let Some(event) = parser.push_line(&line) {
                    on_event(event);
                }
            }
            Err(error) => {
                return StreamOutcome::Fallback {
                    status: None,
                    reason: error.to_string(),
                };
            }
        }
    }

    StreamOutcome::Disconnected
}

/// Bucle de reconexión con backoff inyectable (facilita tests sin red).
pub fn run_sync_stream<Connect, OnStatus, Sleep>(
    stop: Arc<AtomicBool>,
    mut connect: Connect,
    mut on_realtime: OnStatus,
    mut sleep: Sleep,
) where
    Connect: FnMut(&AtomicBool) -> StreamOutcome,
    OnStatus: FnMut(bool),
    Sleep: FnMut(Duration),
{
    let mut attempt: u32 = 0;
    while !stop.load(Ordering::Relaxed) {
        match connect(&stop) {
            StreamOutcome::Disconnected => {
                attempt = 0;
                on_realtime(true);
            }
            StreamOutcome::Fallback { .. } => {
                on_realtime(false);
                attempt = attempt.saturating_add(1);
            }
        }
        if stop.load(Ordering::Relaxed) {
            break;
        }
        sleep(backoff_delay(attempt));
    }
    on_realtime(false);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::Write;
    use std::net::TcpListener;
    use std::rc::Rc;

    #[test]
    fn parser_emite_nota_e_ignora_heartbeats_y_retry() {
        let mut parser = SseParser::default();
        assert_eq!(parser.push_line("retry: 3000\n"), None);
        assert_eq!(parser.retry_ms, Some(3000));
        assert_eq!(parser.push_line(": ping\n"), None);
        assert_eq!(parser.push_line("\n"), None);

        assert_eq!(parser.push_line("event: note\n"), None);
        assert_eq!(
            parser.push_line(
                r#"data: {"id":"n1","title":"Hola","version":3,"updatedAt":"2026-12-29T10:00:00.000Z"}"#
            ),
            None
        );
        let event = parser.push_line("\n").expect("debe emitir el evento note");
        assert_eq!(event.id, "n1");
        assert_eq!(event.title, "Hola");
        assert_eq!(event.version, 3);
        assert_eq!(
            event.updated_at.as_deref(),
            Some("2026-12-29T10:00:00.000Z")
        );
    }

    #[test]
    fn parser_ignora_otros_eventos() {
        let mut parser = SseParser::default();
        assert_eq!(parser.push_line("event: ping\n"), None);
        assert_eq!(parser.push_line(r#"data: {"id":"n1"}"#), None);
        assert_eq!(parser.push_line("\n"), None);
    }

    #[test]
    fn backoff_crece_y_tiene_techo() {
        assert_eq!(backoff_delay(0), Duration::from_secs(1));
        assert_eq!(backoff_delay(1), Duration::from_secs(2));
        assert_eq!(backoff_delay(2), Duration::from_secs(4));
        assert_eq!(backoff_delay(5), Duration::from_secs(30));
        assert_eq!(backoff_delay(20), Duration::from_secs(30));
    }

    fn spawn_sse_server(response: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
            }
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        });
        format!("http://127.0.0.1:{port}")
    }

    #[test]
    fn evento_remoto_dispara_callback_y_cierra_limpio() {
        let base = spawn_sse_server(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n\
             retry: 2500\n\n\
             : ping\n\n\
             event: note\n\
             data: {\"id\":\"n42\",\"title\":\"Remota\",\"version\":5,\"updatedAt\":\"2026-12-29T10:00:00Z\"}\n\n",
        );
        let stop = AtomicBool::new(false);
        let mut received = Vec::new();
        let outcome = stream_sync_events(&base, "id-token", &stop, |event| {
            received.push(event);
        });
        assert_eq!(outcome, StreamOutcome::Disconnected);
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].id, "n42");
        assert_eq!(received[0].version, 5);
    }

    #[test]
    fn canal_404_y_402_caen_a_polling() {
        for (status, body) in [
            (404u16, r#"{"error":"not-found"}"#),
            (402u16, r#"{"error":"no-funds"}"#),
        ] {
            let response = format!(
                "HTTP/1.1 {status} ERR\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                }
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            });
            let stop = AtomicBool::new(false);
            let outcome =
                stream_sync_events(&format!("http://127.0.0.1:{port}"), "token", &stop, |_| {});
            assert_eq!(
                outcome,
                StreamOutcome::Fallback {
                    status: Some(status),
                    reason: format!("HTTP {status}"),
                }
            );
        }
    }

    #[test]
    fn reconexion_hace_backoff_y_reporta_fallback() {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_inner = Arc::clone(&stop);
        let calls = Rc::new(RefCell::new(0usize));
        let calls_inner = Rc::clone(&calls);
        let states = Rc::new(RefCell::new(Vec::new()));
        let states_inner = Rc::clone(&states);
        let sleeps = Rc::new(RefCell::new(Vec::new()));
        let sleeps_inner = Rc::clone(&sleeps);

        run_sync_stream(
            stop,
            move |_| {
                let mut count = calls_inner.borrow_mut();
                *count += 1;
                match *count {
                    1 => StreamOutcome::Fallback {
                        status: Some(404),
                        reason: "HTTP 404".into(),
                    },
                    2 => StreamOutcome::Fallback {
                        status: None,
                        reason: "network down".into(),
                    },
                    _ => {
                        stop_inner.store(true, Ordering::Relaxed);
                        StreamOutcome::Disconnected
                    }
                }
            },
            move |active| states_inner.borrow_mut().push(active),
            move |duration| sleeps_inner.borrow_mut().push(duration),
        );

        assert_eq!(*calls.borrow(), 3);
        assert_eq!(
            *sleeps.borrow(),
            vec![Duration::from_secs(2), Duration::from_secs(4)]
        );
        assert_eq!(*states.borrow(), vec![false, false, true, false]);
    }
}
