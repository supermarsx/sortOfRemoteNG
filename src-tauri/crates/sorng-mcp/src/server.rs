//! # MCP HTTP Server
//!
//! Request dispatcher shared by the MCP loopback listener and protocol tests.
//!
//! ## Endpoints
//!
//! | Method  | Path    | Description                                  |
//! |---------|---------|----------------------------------------------|
//! | POST    | `/mcp`  | JSON-RPC request/response                    |
//! | DELETE  | `/mcp`  | Session termination                          |
//! | GET     | `/health` | Health check endpoint                      |
//! | OPTIONS | `*`     | CORS preflight                               |
//!
//! Stateful clients reuse the assigned session ID for approval retries and
//! send DELETE when finished. Stateless protocol requests use no session slots.

use crate::auth::{AuthManager, AuthResult};
use crate::capabilities::{build_initialize_result, is_prompt_enabled, negotiate_version};
use crate::logging::McpLogBuffer;
use crate::modern;
use crate::protocol::{self, MethodCategory};
use crate::session::SessionManager;
use crate::transport::{HttpMethod, McpHttpRequest, McpHttpResponse, TransportConfig};
use crate::types::*;

use log::{debug, info, warn};
use serde_json::{json, Value};
use std::collections::HashMap;

/// Serialize a JSON-RPC response or error to a serde_json::Value.
fn rpc_json(v: impl serde::Serialize) -> Value {
    serde_json::to_value(v).unwrap_or_default()
}

/// Result of processing a single MCP request.
pub struct RequestOutcome {
    /// The primary HTTP response to send back.
    pub response: McpHttpResponse,
    /// Notifications queued for SSE broadcast (resource changes, logs, etc.).
    pub notifications: Vec<Value>,
    /// Whether a new session was created (attach Mcp-Session-Id header).
    pub new_session_id: Option<String>,
    /// Events to record.
    pub events: Vec<McpEvent>,
}

/// Process an inbound HTTP request and return the appropriate response.
///
/// This is a pure routing function — it does not manage networking or I/O.
/// The actual TCP server / HTTP framework calls into this.
pub fn handle_request(
    req: &McpHttpRequest,
    config: &McpServerConfig,
    sessions: &mut SessionManager,
    auth: &mut AuthManager,
    _log_buffer: &mut McpLogBuffer,
) -> RequestOutcome {
    handle_request_with_desktop(req, config, sessions, auth, None, None, None)
}

pub(crate) fn handle_request_with_desktop(
    req: &McpHttpRequest,
    config: &McpServerConfig,
    sessions: &mut SessionManager,
    auth: &mut AuthManager,
    mut desktop_reviews: Option<&mut crate::cef_requests::DesktopReviews>,
    rdp_status: Option<&crate::service::RdpStatusProvider>,
    mut desktop_shares: Option<&mut crate::desktop_shares::DesktopShares>,
) -> RequestOutcome {
    let notifications = Vec::new();
    let mut events = Vec::new();
    let transport_config = TransportConfig::from(config);
    let mut origins = req
        .headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("origin"))
        .map(|(_, value)| value.as_str());
    let origin = origins.next();
    if origins.next().is_some() || !crate::transport::validate_origin(origin, &transport_config) {
        return RequestOutcome {
            response: McpHttpResponse::forbidden(),
            notifications,
            new_session_id: None,
            events,
        };
    }

    // ── OPTIONS (CORS preflight) ─────────────────────────────────
    if req.method == HttpMethod::Options {
        return RequestOutcome {
            response: crate::transport::handle_options(&transport_config, origin),
            notifications,
            new_session_id: None,
            events,
        };
    }

    // ── GET /health ──────────────────────────────────────────────
    if req.method == HttpMethod::Get && req.path.as_deref() == Some("/health") {
        return RequestOutcome {
            response: crate::transport::handle_health().with_cors(&transport_config, origin),
            notifications,
            new_session_id: None,
            events,
        };
    }

    // ── Authentication ───────────────────────────────────────────
    if config.require_auth {
        match auth.validate(&req.headers) {
            AuthResult::Ok => {}
            AuthResult::Denied(reason) => {
                warn!("MCP auth denied: {}", reason);
                events.push(McpEvent {
                    id: uuid::Uuid::new_v4().to_string(),
                    event_type: McpEventType::AuthFailed,
                    timestamp: chrono::Utc::now(),
                    session_id: None,
                    details: json!({ "reason": reason }),
                });
                return RequestOutcome {
                    response: McpHttpResponse::unauthorized().with_cors(&transport_config, origin),
                    notifications,
                    new_session_id: None,
                    events,
                };
            }
            AuthResult::Locked => {
                return RequestOutcome {
                    response: McpHttpResponse::too_many_requests()
                        .with_cors(&transport_config, origin),
                    notifications,
                    new_session_id: None,
                    events,
                };
            }
        }
    }

    // ── DELETE /mcp (session termination) ────────────────────────
    for session_id in sessions.cleanup_expired() {
        if let Some(reviews) = desktop_reviews.as_deref_mut() {
            reviews.end_session(&session_id);
        }
        events.push(McpEvent {
            id: uuid::Uuid::new_v4().to_string(),
            event_type: McpEventType::SessionEnded,
            timestamp: chrono::Utc::now(),
            session_id: Some(session_id),
            details: json!({ "reason": "expired" }),
        });
    }
    if req.method == HttpMethod::Delete {
        let response = match req.headers.get("mcp-session-id") {
            Some(sid) if sessions.remove_session(sid).is_some() => {
                if let Some(reviews) = desktop_reviews.as_deref_mut() {
                    reviews.end_session(sid);
                }
                info!("MCP session terminated");
                events.push(McpEvent {
                    id: uuid::Uuid::new_v4().to_string(),
                    event_type: McpEventType::SessionEnded,
                    timestamp: chrono::Utc::now(),
                    session_id: Some(sid.clone()),
                    details: json!({}),
                });
                McpHttpResponse::accepted()
            }
            Some(_) => McpHttpResponse::not_found(),
            None => McpHttpResponse::method_not_allowed(),
        };
        return RequestOutcome {
            response: response.with_cors(&transport_config, origin),
            notifications,
            new_session_id: None,
            events,
        };
    }

    // ── POST /mcp (JSON-RPC) ────────────────────────────────────
    if req.method != HttpMethod::Post {
        return RequestOutcome {
            response: McpHttpResponse::method_not_allowed(),
            notifications,
            new_session_id: None,
            events,
        };
    }

    let body = match &req.body {
        Some(b) => b.clone(),
        None => {
            return RequestOutcome {
                response: McpHttpResponse::bad_request("Missing request body"),
                notifications,
                new_session_id: None,
                events,
            };
        }
    };

    // Parse JSON-RPC message(s)
    let is_batch = body.trim_start().starts_with('[');
    let messages = match protocol::parse_message(&body) {
        Ok(msgs) if !msgs.is_empty() && msgs.len() <= 32 => msgs,
        Ok(_) => {
            return RequestOutcome {
                response: McpHttpResponse::bad_request("Invalid MCP batch size"),
                notifications,
                new_session_id: None,
                events,
            }
        }
        Err(e) => {
            return RequestOutcome {
                response: McpHttpResponse::json(
                    400,
                    &rpc_json(protocol::build_error(Value::Null, e.code, &e.message, None)),
                ),
                notifications,
                new_session_id: None,
                events,
            };
        }
    };

    let modern = modern::requested(req, &messages);
    if let Some(response) = modern.then(|| modern::rejection(req, &messages)).flatten() {
        return RequestOutcome {
            response: response.with_cors(&transport_config, origin),
            notifications,
            new_session_id: None,
            events,
        };
    }

    // Resolve legacy session from header
    let session_id = req.headers.get("mcp-session-id").cloned();
    if session_id
        .as_deref()
        .is_some_and(|id| sessions.get_session(id).is_none())
    {
        return RequestOutcome {
            response: McpHttpResponse::not_found().with_cors(&transport_config, origin),
            notifications,
            new_session_id: None,
            events,
        };
    }

    // Process each message
    let mut responses: Vec<Value> = Vec::new();
    let mut created_session: Option<String> = None;

    for msg in &messages {
        if msg.jsonrpc != "2.0"
            || msg.method.is_empty()
            || msg
                .id
                .as_ref()
                .is_some_and(|id| !id.is_string() && !id.is_number())
            || msg
                .params
                .as_ref()
                .is_some_and(|params| !params.is_object() && !params.is_array())
            || (is_batch && msg.method == "initialize")
        {
            responses.push(rpc_json(protocol::build_error(
                Value::Null,
                error_codes::INVALID_REQUEST,
                "Invalid JSON-RPC request.",
                None,
            )));
            continue;
        }
        if protocol::is_notification(msg) {
            // Notifications have no response
            let method = msg.method.as_str();
            debug!("MCP notification: {}", method);

            match protocol::classify_method(method) {
                MethodCategory::Initialized => {
                    // Mark session as initialized
                    if let Some(sid) = session_id.as_ref().or(created_session.as_ref()) {
                        sessions.mark_initialized(sid);
                    }
                }
                MethodCategory::Cancelled => {
                    // Cancel a pending request — no-op in synchronous mode
                    debug!("Cancel notification received");
                }
                _ => {
                    debug!("Unknown notification: {}", method);
                }
            }
            continue;
        }

        let id = msg.id.clone().unwrap_or(Value::Null);
        let method = msg.method.as_str();
        let category = protocol::classify_method(method);

        let mut response: Value = match category {
            MethodCategory::Unknown(_) if modern && method == "server/discover" => {
                rpc_json(protocol::build_response(id, modern::discover(config)))
            }
            MethodCategory::Initialize if modern => rpc_json(protocol::build_error(
                id,
                error_codes::METHOD_NOT_FOUND,
                "Use server/discover with this protocol version.",
                None,
            )),
            MethodCategory::Initialize if session_id.is_some() => rpc_json(protocol::build_error(
                id,
                error_codes::INVALID_REQUEST,
                "Reuse the existing MCP session or close it with DELETE /mcp before initializing again.",
                None,
            )),
            MethodCategory::Initialize => {
                // Parse client info from params
                let (client_info, capabilities, protocol_version) =
                    if let Some(params) = &msg.params {
                        if let Ok(init_params) =
                            serde_json::from_value::<InitializeParams>(params.clone())
                        {
                            (
                                Some(init_params.client_info),
                                init_params.capabilities,
                                init_params.protocol_version,
                            )
                        } else {
                            (
                                None,
                                ClientCapabilities::default(),
                                MCP_PROTOCOL_VERSION.to_string(),
                            )
                        }
                    } else {
                        (
                            None,
                            ClientCapabilities::default(),
                            MCP_PROTOCOL_VERSION.to_string(),
                        )
                    };

                let negotiated = negotiate_version(&protocol_version);
                match sessions.create_session(client_info, capabilities, negotiated.clone()) {
                    Ok(sid) => {
                        created_session = Some(sid.clone());

                        info!("MCP session initialized");
                        events.push(McpEvent {
                            id: uuid::Uuid::new_v4().to_string(),
                            event_type: McpEventType::SessionStarted,
                            timestamp: chrono::Utc::now(),
                            session_id: Some(sid.clone()),
                            details: json!({ "session_id": sid }),
                        });

                        let mut result = build_initialize_result(config);
                        result.protocol_version = negotiated;
                        rpc_json(protocol::build_response(
                            id,
                            serde_json::to_value(result).unwrap_or_default(),
                        ))
                    }
                    Err(e) => rpc_json(protocol::build_error(
                        id,
                        error_codes::INTERNAL_ERROR,
                        &format!("{e}. Reuse your existing session or close it with DELETE /mcp."),
                        None,
                    )),
                }
            }

            MethodCategory::Ping => rpc_json(protocol::build_response(id, json!({}))),

            MethodCategory::ToolsList
            | MethodCategory::ToolsCall
            | MethodCategory::ResourcesList
            | MethodCategory::ResourcesRead
            | MethodCategory::ResourcesTemplatesList => crate::catalog::dispatch(
                config,
                method,
                &id,
                msg.params.as_ref(),
                session_id.as_deref(),
                crate::catalog::DesktopServices {
                    reviews: desktop_reviews.as_deref_mut(),
                    rdp_status,
                    shares: desktop_shares.as_deref_mut(),
                },
            )
            .expect("implemented catalog method"),

            MethodCategory::PromptsList => {
                let filtered: Vec<_> = crate::prompts::enabled_prompts(config).collect();
                rpc_json(protocol::build_response(id, json!({ "prompts": filtered })))
            }

            MethodCategory::PromptsGet => {
                if let Some(params) = &msg.params {
                    let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    let args: HashMap<String, String> = params
                        .get("arguments")
                        .and_then(|a| serde_json::from_value(a.clone()).ok())
                        .unwrap_or_default();

                    let messages = is_prompt_enabled(config, name)
                        .then(|| crate::prompts::generate_prompt_messages(name, &args))
                        .flatten();
                    let denied = if messages.is_some() && !config.skip_permission_prompts &&
                        config.prompts_requiring_approval.iter().any(|n| n == name) {
                        crate::catalog::access_error(&id, name, true, params, session_id.as_deref(), desktop_reviews.as_deref_mut())
                    } else { None };
                    match (messages, denied) {
                        (_, Some(error)) => error,
                        (Some(messages), None) => {
                            let description =
                                crate::prompts::get_prompt(name).and_then(|p| p.description);
                            rpc_json(protocol::build_response(
                                id,
                                json!({
                                    "description": description,
                                    "messages": messages
                                }),
                            ))
                        }
                        (None, None) => rpc_json(protocol::build_error(
                            id,
                            error_codes::INVALID_PARAMS,
                            &format!("Unknown prompt or missing required arguments: {}", name),
                            None,
                        )),
                    }
                } else {
                    rpc_json(protocol::build_error(
                        id,
                        error_codes::INVALID_PARAMS,
                        "Missing params",
                        None,
                    ))
                }
            }

            MethodCategory::Unknown(ref method_name) => rpc_json(protocol::build_error(
                id,
                error_codes::METHOD_NOT_FOUND,
                &format!("Method not found: {}", method_name),
                None,
            )),

            _ => rpc_json(protocol::build_error(
                id,
                error_codes::METHOD_NOT_FOUND,
                "Method not supported",
                None,
            )),
        };

        let event_type = match category {
            MethodCategory::ToolsCall => Some(McpEventType::ToolCalled),
            MethodCategory::ResourcesRead => Some(McpEventType::ResourceRead),
            MethodCategory::PromptsGet => Some(McpEventType::PromptUsed),
            _ => None,
        };
        if let Some(event_type) = event_type.filter(|_| response.get("result").is_some()) {
            events.push(McpEvent {
                id: uuid::Uuid::new_v4().to_string(),
                event_type,
                timestamp: chrono::Utc::now(),
                session_id: session_id.clone(),
                details: json!({
                    "method": method,
                    "name": msg.params.as_ref().and_then(|params| params.get(
                        if method == "resources/read" { "uri" } else { "name" }
                    )),
                    "success": response["result"]["isError"] != true
                }),
            });
        }
        if modern {
            modern::stamp(&mut response, method);
        }
        responses.push(response);

        // Touch session to update last_active
        if let Some(sid) = session_id
            .as_ref()
            .filter(|_| category != MethodCategory::Initialize)
        {
            sessions.touch_session(sid);
        }
    }

    // Count failed calls even when the HTTP transport succeeded. Pending
    // permission tickets are expected control flow. Never log client arguments.
    for response in &responses {
        if response["error"].is_object() && !response["error"]["data"]["requestId"].is_string() {
            events.push(McpEvent {
                id: uuid::Uuid::new_v4().to_string(),
                event_type: McpEventType::Error,
                timestamp: chrono::Utc::now(),
                session_id: session_id.clone(),
                details: json!({"code": response["error"]["code"]}),
            });
        }
    }

    // Build final response
    let http_response = if responses.is_empty() {
        McpHttpResponse::accepted()
    } else if !is_batch {
        McpHttpResponse::json(200, &responses[0])
    } else {
        McpHttpResponse::json(200, &Value::Array(responses))
    };

    // Apply CORS and session headers
    let mut response = http_response.with_cors(&transport_config, origin);
    if let Some(ref sid) = created_session {
        response = response.with_session_id(sid);
    }

    RequestOutcome {
        response,
        notifications,
        new_session_id: created_session,
        events,
    }
}

/// Check if the server should accept requests (enabled + running check).
pub fn is_server_ready(config: &McpServerConfig) -> bool {
    config.enabled
}

/// Build the listen address string from config.
pub fn listen_address(config: &McpServerConfig) -> String {
    format!("{}:{}", config.host, config.port)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> McpServerConfig {
        McpServerConfig {
            enabled: true,
            require_auth: false,
            ..McpServerConfig::default()
        }
    }

    fn make_post(body: &str) -> McpHttpRequest {
        McpHttpRequest {
            method: HttpMethod::Post,
            body: Some(body.to_string()),
            headers: HashMap::new(),
            path: Some("/mcp".to_string()),
        }
    }

    #[test]
    fn test_handle_options() {
        let req = McpHttpRequest {
            method: HttpMethod::Options,
            body: None,
            headers: HashMap::new(),
            path: Some("/mcp".to_string()),
        };
        let config = test_config();
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);

        let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
        assert_eq!(outcome.response.status, 204);
    }

    #[test]
    fn test_handle_health() {
        let req = McpHttpRequest {
            method: HttpMethod::Get,
            body: None,
            headers: HashMap::new(),
            path: Some("/health".to_string()),
        };
        let config = test_config();
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);

        let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
        assert_eq!(outcome.response.status, 200);
    }

    #[test]
    fn test_handle_initialize() {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {
                    "name": "test-client",
                    "version": "1.0"
                }
            }
        }))
        .unwrap();

        let req = make_post(&body);
        let config = test_config();
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);

        let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
        assert_eq!(outcome.response.status, 200);
        assert!(outcome.new_session_id.is_some());

        // Should have session created event
        assert!(!outcome.events.is_empty());
    }

    #[test]
    fn test_handle_ping() {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "ping"
        }))
        .unwrap();

        let req = make_post(&body);
        let config = test_config();
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);

        let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
        assert_eq!(outcome.response.status, 200);
    }

    #[test]
    fn test_handle_tools_list() {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/list"
        }))
        .unwrap();

        let req = make_post(&body);
        let config = test_config();
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);

        let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
        assert_eq!(outcome.response.status, 200);
        let body: Value = serde_json::from_str(&outcome.response.body.unwrap()).unwrap();
        assert_eq!(body["result"]["tools"][0]["name"], "server_status");
    }

    #[test]
    fn test_handle_auth_required() {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "ping"
        }))
        .unwrap();

        let req = make_post(&body);
        for key in ["", "test-key-12345"] {
            let config = McpServerConfig {
                enabled: true,
                require_auth: true,
                api_key: key.to_string(),
                ..McpServerConfig::default()
            };
            let mut sessions =
                SessionManager::new(config.max_sessions, config.session_timeout_secs);
            let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
            let mut log_buf = McpLogBuffer::new(config.log_level);
            let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
            assert_eq!(outcome.response.status, 401);
        }
    }

    #[test]
    fn authenticated_dispatch_matches_discovery_and_negotiated_version() {
        let config = McpServerConfig {
            enabled: true,
            api_key: "test-key".to_string(),
            enabled_prompts: vec!["fixture-unavailable".into()],
            ..McpServerConfig::default()
        };
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);
        let mut post = |method: &str, params: Value, session: Option<&str>| {
            let mut request = make_post(
                &json!({
                    "jsonrpc": "2.0", "id": 1, "method": method, "params": params
                })
                .to_string(),
            );
            request
                .headers
                .insert("authorization".into(), "Bearer test-key".into());
            request
                .headers
                .insert("Origin".into(), "http://localhost:3000".into());
            if let Some(session) = session {
                request
                    .headers
                    .insert("mcp-session-id".into(), session.into());
            }
            let outcome = handle_request(&request, &config, &mut sessions, &mut auth, &mut log_buf);
            assert_eq!(outcome.response.status, 200);
            assert_eq!(
                outcome.response.headers["Access-Control-Allow-Origin"],
                "http://localhost:3000"
            );
            let body: Value = serde_json::from_str(&outcome.response.body.unwrap()).unwrap();
            (body, outcome.new_session_id)
        };
        let (init, session) = post(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05", "capabilities": {},
                "clientInfo": { "name": "fixture", "version": "1.0" }
            }),
            None,
        );
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert!(init["result"]["capabilities"].get("tools").is_some());
        let session = session.as_deref();
        assert_eq!(post("ping", json!({}), session).0["result"], json!({}));
        assert_eq!(
            post("resources/list", json!({}), session).0["result"]["resources"][0]["uri"],
            "sorng://mcp/status"
        );
        assert_eq!(
            post(
                "tools/call",
                json!({"name":"fixture", "arguments":{"value":"synthetic"}}),
                session
            )
            .0["error"]["code"],
            error_codes::INVALID_PARAMS
        );
        assert_eq!(
            post(
                "prompts/get",
                json!({"name":"connect-to-server", "arguments":{"hostname":"fixture.invalid"}}),
                session
            )
            .0["error"]["code"],
            error_codes::INVALID_PARAMS
        );
        assert!(log_buf.get_entries(10).is_empty());
    }

    #[test]
    fn test_handle_delete_session() {
        let config = test_config();
        let mut sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let mut auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let mut log_buf = McpLogBuffer::new(config.log_level);

        // Create a session first
        let sid = sessions
            .create_session(
                None,
                ClientCapabilities::default(),
                MCP_PROTOCOL_VERSION.to_string(),
            )
            .unwrap();

        let mut headers = HashMap::new();
        headers.insert("mcp-session-id".to_string(), sid.clone());

        let req = McpHttpRequest {
            method: HttpMethod::Delete,
            body: None,
            headers,
            path: Some("/mcp".to_string()),
        };

        let outcome = handle_request(&req, &config, &mut sessions, &mut auth, &mut log_buf);
        assert_eq!(outcome.response.status, 202);
        assert!(sessions.get_session(&sid).is_none());
    }

    #[test]
    fn test_listen_address() {
        let config = McpServerConfig::default();
        assert_eq!(listen_address(&config), "127.0.0.1:3100");
    }
}
