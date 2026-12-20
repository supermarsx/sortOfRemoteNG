use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr, TcpListener},
    sync::{mpsc, Mutex, Weak},
    thread,
    time::Duration,
};

use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use tokio::sync::oneshot;

use crate::service::McpService;

const MAX_BODY_BYTES: usize = 256 * 1024;
const BODY_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct ListenerState {
    owner: Weak<Mutex<McpService>>,
    address: SocketAddr,
}

pub(crate) struct Listener {
    pub(crate) address: SocketAddr,
    shutdown: oneshot::Sender<()>,
    worker: thread::JoinHandle<()>,
}

impl Listener {
    pub(crate) fn start(
        address: SocketAddr,
        owner: Weak<Mutex<McpService>>,
    ) -> Result<Self, String> {
        let socket = TcpListener::bind(address)
            .map_err(|error| format!("Could not bind MCP loopback listener: {error}"))?;
        socket
            .set_nonblocking(true)
            .map_err(|_| "Could not configure the MCP listener.".to_owned())?;
        let address = socket
            .local_addr()
            .map_err(|_| "MCP address unavailable.")?;
        let (shutdown, stop) = oneshot::channel();
        let (ready, started) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("mcp-loopback".into())
            .spawn(move || {
                let result = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build();
                let Ok(runtime) = result else { return };
                runtime.block_on(async move {
                    let Ok(socket) = tokio::net::TcpListener::from_std(socket) else {
                        return;
                    };
                    let router = Router::new()
                        .route("/mcp", any(dispatch))
                        .route("/health", any(dispatch))
                        .with_state(ListenerState {
                            owner: owner.clone(),
                            address,
                        });
                    if ready.send(()).is_err() {
                        return;
                    }
                    tokio::select! {
                        _ = stop => {},
                        _ = axum::serve(socket, router) => {},
                        _ = async {
                            let mut interval = tokio::time::interval(Duration::from_secs(1));
                            loop {
                                interval.tick().await;
                                let Some(owner) = owner.upgrade() else { break };
                                if let Ok(mut service) = owner.try_lock() {
                                    service.expire_desktop_shares();
                                    service.cleanup_sessions(false);
                                };
                            }
                        } => {},
                    }
                });
            })
            .map_err(|_| "Could not start the MCP listener thread.".to_owned())?;
        started
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "The MCP listener did not start.".to_owned())?;
        Ok(Self {
            address,
            shutdown,
            worker,
        })
    }

    pub(crate) fn is_running(&self) -> bool {
        !self.worker.is_finished()
    }

    pub(crate) fn stop(self) {
        let _ = self.shutdown.send(());
        let _ = self.worker.join();
    }
}

fn local_authority(value: &str, address: SocketAddr) -> bool {
    let Ok(authority) = value.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    let host = authority
        .host()
        .trim_start_matches('[')
        .trim_end_matches(']');
    (host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>() == Ok(address.ip()))
        && authority.port_u16().unwrap_or(80) == address.port()
}

// Only successful, single JSON-RPC channel calls can opt into inline completion.
// Keep the original ticket on timeout. A waiter never resubmits an action.
fn inline_ticket(body: &str, response: &str) -> Option<(Duration, String, serde_json::Value)> {
    let request: serde_json::Value = serde_json::from_str(body).ok()?;
    if request["method"] != "tools/call" {
        return None;
    }
    let ms = request["params"]["arguments"]["waitMs"].as_u64()?;
    if !(1..=20000).contains(&ms) {
        return None;
    }
    let rpc: serde_json::Value = serde_json::from_str(response).ok()?;
    let payload: serde_json::Value =
        serde_json::from_str(rpc["result"]["content"][0]["text"].as_str()?).ok()?;
    if payload["next"]["tool"] != "get_request_status" {
        return None;
    }
    Some((
        Duration::from_millis(ms),
        payload["requestId"].as_str()?.to_owned(),
        rpc,
    ))
}

async fn dispatch(State(state): State<ListenerState>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let mut headers = HashMap::new();
    for (name, value) in &parts.headers {
        let Ok(value) = value.to_str() else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        if headers
            .insert(name.as_str().to_owned(), value.to_owned())
            .is_some()
        {
            return StatusCode::BAD_REQUEST.into_response();
        }
    }
    if !headers
        .get("host")
        .is_some_and(|host| local_authority(host, state.address))
        || parts
            .uri
            .authority()
            .is_some_and(|authority| !local_authority(authority.as_str(), state.address))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let text = if parts.method == Method::POST {
        if parts.uri.path() != "/mcp" {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        if !headers.get("content-type").is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
        }) {
            return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
        }
        match tokio::time::timeout(BODY_DEADLINE, to_bytes(body, MAX_BODY_BYTES)).await {
            Ok(Ok(bytes)) => match String::from_utf8(bytes.to_vec()) {
                Ok(text) => Some(text),
                Err(_) => return StatusCode::BAD_REQUEST.into_response(),
            },
            Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
        }
    } else {
        None
    };
    let Some(owner) = state.owner.upgrade() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let session = headers.get("mcp-session-id").cloned().unwrap_or_default();
    let ((mut response_text, status, headers), mut changes, inline_allowed) = {
        let Ok(mut service) = owner.try_lock() else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let response = service.handle_request(
            parts.method.as_str(),
            text.as_deref(),
            headers,
            Some(parts.uri.path()),
        );
        (
            response,
            service.channel_change.subscribe(),
            service.can_collect_inline(),
        )
    };
    if let Some((duration, ticket, mut rpc)) = text
        .as_deref()
        .filter(|s| inline_allowed && status == 200 && s.contains("waitMs"))
        .and_then(|body| inline_ticket(body, &response_text))
    {
        // Never hold the desktop mutex across an await. Other clients and
        // desktop review callbacks must remain free to complete requests.
        let result = tokio::time::timeout(duration, async {
            while changes.changed().await.is_ok() {
                if let Ok(mut service) = owner.try_lock() {
                    if let Some(value) = service.collect_completed(&ticket, &session) {
                        return Some(value);
                    }
                } else {
                    return None;
                }
            }
            None
        })
        .await;
        if let Ok(Some(value)) = result {
            rpc["result"] = value;
            response_text = rpc.to_string();
        }
    }
    let mut response = Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store");
    for (key, value) in headers {
        response = response.header(key, value);
    }
    response
        .body(Body::from(response_text))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
