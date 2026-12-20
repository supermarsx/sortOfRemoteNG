//! # MCP Service
//!
//! Central orchestrator for the MCP server. Owns the config, session manager,
//! auth manager, log buffer, metrics, and event history. Provides a unified
//! interface for the Tauri command layer.
//!
//! The `McpServiceState` type alias follows the standard crate pattern:
//! `Arc<Mutex<McpService>>` for thread-safe sharing across Tauri commands.

use crate::auth::AuthManager;
use crate::cef_requests::{
    CefAction, CefRequest, DesktopReviews, WorkspaceAction, WorkspaceInventory, WorkspaceRequest,
};
use crate::desktop_shares::{DesktopShares, ShareKind};
use crate::listener::Listener;
use crate::logging::McpLogBuffer;
use crate::server;
use crate::session::SessionManager;
use crate::transport::{HttpMethod, McpHttpRequest};
use crate::types::*;

use log::info;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// Thread-safe shared state handle for the MCP service.
pub type McpServiceState = Arc<Mutex<McpService>>;
pub(crate) type RdpStatusProvider = dyn Fn() -> Option<usize> + Send + Sync;

/// Central MCP service that coordinates all subsystems.
pub struct McpService {
    /// Current configuration (disabled by default).
    pub config: McpServerConfig,
    /// Session manager.
    pub sessions: SessionManager,
    /// Authentication manager.
    pub auth: AuthManager,
    /// Structured log buffer.
    pub log_buffer: McpLogBuffer,
    /// Aggregate metrics.
    pub metrics: McpMetrics,
    /// Event history (limited to last 500).
    pub events: Vec<McpEvent>,
    /// Tool call audit log.
    pub tool_call_logs: Vec<ToolCallLog>,
    /// Whether the HTTP server is currently running.
    pub running: bool,
    /// Timestamp when the server was last started.
    pub started_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Last error message.
    pub last_error: Option<String>,
    owner: Weak<Mutex<McpService>>,
    listener: Option<Listener>,
    rate_window: (Instant, u32),
    desktop_reviews: DesktopReviews,
    pub(crate) channel_change: tokio::sync::watch::Sender<()>,
    rdp_status: Option<Box<RdpStatusProvider>>,
    desktop_shares: DesktopShares,
    activity_observer: Option<Box<dyn Fn() + Send + Sync>>,
}

impl McpService {
    /// Create a new MCP service with default config (disabled).
    pub fn new() -> Self {
        Self::with_config(McpServerConfig::default())
    }

    /// Create a new MCP service with the given config.
    pub fn with_config(config: McpServerConfig) -> Self {
        let sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        let auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        let log_buffer = McpLogBuffer::new(config.log_level);

        Self {
            config,
            sessions,
            auth,
            log_buffer,
            metrics: McpMetrics::default(),
            events: Vec::new(),
            tool_call_logs: Vec::new(),
            running: false,
            started_at: None,
            last_error: None,
            owner: Weak::new(),
            listener: None,
            rate_window: (Instant::now(), 0),
            desktop_reviews: DesktopReviews::default(),
            channel_change: tokio::sync::watch::channel(()).0,
            rdp_status: None,
            desktop_shares: DesktopShares::default(),
            activity_observer: None,
        }
    }

    pub fn set_rdp_status_provider(
        &mut self,
        provider: impl Fn() -> Option<usize> + Send + Sync + 'static,
    ) {
        self.rdp_status = Some(Box::new(provider));
    }

    pub fn share_rdp_snapshot(&mut self, data: String) -> Result<String, String> {
        self.share_desktop_content(ShareKind::RdpScreenshot, data)
    }

    pub fn share_terminal_selection(&mut self, data: String) -> Result<String, String> {
        self.share_desktop_content(ShareKind::TerminalSelection, data)
    }

    fn share_desktop_content(&mut self, kind: ShareKind, data: String) -> Result<String, String> {
        let tool = crate::catalog::share_tool(kind);
        if !self.get_status().running || !crate::catalog::tool_allowed(&self.config, tool) {
            return Err("Start the MCP server and enable the matching sharing tool first".into());
        }
        self.desktop_shares.create(kind, data)
    }

    pub(crate) fn expire_desktop_shares(&mut self) {
        self.desktop_shares.expire();
    }

    pub fn set_activity_observer(&mut self, observer: impl Fn() + Send + Sync + 'static) {
        self.activity_observer = Some(Box::new(observer));
    }

    // ── Server Lifecycle ─────────────────────────────────────────

    /// Start the MCP server.
    pub fn start(&mut self) -> Result<McpServerStatus, String> {
        if !self.config.enabled {
            return Err("MCP server is disabled in settings".to_string());
        }
        if self.running && self.listener.as_ref().is_none_or(Listener::is_running) {
            return Err("MCP server is already running".to_string());
        }
        if self.running {
            self.stop()?;
        }

        let result = Self::bind_address(&self.config).and_then(|address| {
            if self.owner.strong_count() == 0 {
                return Err("MCP must be started through its shared service state.".into());
            }
            Listener::start(address, self.owner.clone())
        });
        let listener = match result {
            Ok(listener) => listener,
            Err(message) => {
                self.last_error = Some(message.clone());
                self.log_buffer
                    .log(McpLogLevel::Error, "mcp.server", &message, None);
                self.record_event(McpEventType::Error, json!({ "error": message }));
                return Err(message);
            }
        };
        let address = listener.address.to_string();
        self.listener = Some(listener);
        self.running = true;
        self.started_at = Some(chrono::Utc::now());
        self.last_error = None;
        self.auth.reset_lockout();
        self.rate_window = (Instant::now(), 0);
        self.record_event(McpEventType::ServerStarted, json!({ "address": address }));
        Ok(self.get_status())
    }

    fn bind_address(config: &McpServerConfig) -> Result<SocketAddr, String> {
        if !config.require_auth || config.api_key.trim().is_empty() {
            return Err("Configure an MCP API key before starting the server.".into());
        }
        let ip = config
            .host
            .parse::<IpAddr>()
            .ok()
            .filter(IpAddr::is_loopback)
            .ok_or_else(|| "The MCP listener requires a loopback IP address.".to_owned())?;
        if config.allow_remote {
            return Err("MCP remote exposure is unavailable.".into());
        }
        Ok(SocketAddr::new(ip, config.port))
    }

    /// Stop the MCP server.
    pub fn stop(&mut self) -> Result<McpServerStatus, String> {
        if !self.running {
            return Err("MCP server is not running".to_string());
        }

        info!("Stopping MCP server");
        self.running = false;
        if let Some(listener) = self.listener.take() {
            listener.stop();
        }
        self.started_at = None;
        self.desktop_reviews = DesktopReviews::default();
        self.desktop_shares = DesktopShares::default();

        // Cleanup sessions
        let session_count = self.sessions.active_count();
        self.sessions =
            SessionManager::new(self.config.max_sessions, self.config.session_timeout_secs);

        self.log_buffer.log(
            McpLogLevel::Info,
            "mcp.server",
            &format!("MCP server stopped. {} sessions terminated.", session_count),
            None,
        );

        self.record_event(
            McpEventType::ServerStopped,
            json!({ "sessions_terminated": session_count }),
        );

        Ok(self.get_status())
    }

    /// Get current server status.
    pub fn get_status(&self) -> McpServerStatus {
        let active = self
            .listener
            .as_ref()
            .filter(|listener| listener.is_running());
        let uptime_secs = if let Some(started) = self.started_at {
            if active.is_some() {
                (chrono::Utc::now() - started).num_seconds() as u64
            } else {
                0
            }
        } else {
            0
        };

        McpServerStatus {
            running: active.is_some(),
            listen_address: active.map(|listener| listener.address.to_string()),
            port: Some(active.map_or(self.config.port, |listener| listener.address.port())),
            active_sessions: self.sessions.active_count(),
            total_requests: self.metrics.total_requests,
            total_tool_calls: self.metrics.total_tool_calls,
            total_resource_reads: self.metrics.total_resource_reads,
            started_at: active.and(self.started_at),
            uptime_secs: Some(uptime_secs),
            last_error: self.last_error.clone(),
            version: MCP_SERVER_VERSION.to_string(),
            protocol_version: crate::modern::VERSION.to_string(),
        }
    }

    // ── Configuration ────────────────────────────────────────────

    /// Update the server configuration. Requires restart if running.
    pub fn update_config(&mut self, config: McpServerConfig) -> Result<(), String> {
        if config.enabled && self.running {
            Self::bind_address(&config)?;
        }
        let was_running = self.running;
        let requires_rebind = self.config.host != config.host || self.config.port != config.port;
        let restart = was_running && config.enabled && requires_rebind;
        let previous = restart.then(|| self.config.clone());
        if was_running && (!config.enabled || requires_rebind) {
            self.stop()?;
        }

        if self.config.api_key != config.api_key {
            self.sessions = SessionManager::new(config.max_sessions, config.session_timeout_secs);
        }
        if self.config.api_key != config.api_key
            || self.config.enabled_tools != config.enabled_tools
            || self.config.use_tool_allowlist != config.use_tool_allowlist
            || self.config.denied_tools != config.denied_tools
            || self.config.allow_workspace_requests != config.allow_workspace_requests
            || self.config.allow_connection_edits != config.allow_connection_edits
            || self.config.allow_vault_metadata != config.allow_vault_metadata
            || self.config.allow_vault_changes != config.allow_vault_changes
            || self.config.allow_vault_fill != config.allow_vault_fill
            || self.config.allow_vault_delete != config.allow_vault_delete
            || self.config.allow_document_read != config.allow_document_read
            || self.config.allow_document_changes != config.allow_document_changes
            || self.config.allow_document_delete != config.allow_document_delete
            || self.config.allow_automation_read != config.allow_automation_read
            || self.config.allow_automation_changes != config.allow_automation_changes
            || self.config.allow_automation_delete != config.allow_automation_delete
            || self.config.allow_session_channels != config.allow_session_channels
            || self.config.allow_session_input != config.allow_session_input
            || self.config.allow_diagnostics != config.allow_diagnostics
            || self.config.allow_cef_devtools != config.allow_cef_devtools
            || self.config.allow_rdp_status != config.allow_rdp_status
            || self.config.allow_rdp_snapshot != config.allow_rdp_snapshot
            || self.config.allow_terminal_sharing != config.allow_terminal_sharing
        {
            self.desktop_reviews = DesktopReviews::default();
            self.desktop_shares = DesktopShares::default();
        } else if self.config.skip_permission_prompts != config.skip_permission_prompts
            || self.config.notify_only_panel_navigation != config.notify_only_panel_navigation
            || self.config.notify_only_tools != config.notify_only_tools
            || self.config.tools_requiring_approval != config.tools_requiring_approval
            || self.config.prompts_requiring_approval != config.prompts_requiring_approval
            || self.config.enabled_prompts != config.enabled_prompts
            || self.config.denied_prompts != config.denied_prompts
            || self.config.use_prompt_allowlist != config.use_prompt_allowlist
        {
            // Invalidate queued automatic actions. A page already approved by
            // the operator remains collectable once after "Always allow".
            self.desktop_reviews.reset_pending();
        }
        self.config = config.clone();
        self.sessions
            .update_config(config.max_sessions, config.session_timeout_secs);
        self.auth = AuthManager::new(config.api_key.clone(), config.require_auth);
        self.log_buffer.set_level(config.log_level);

        self.log_buffer.log(
            McpLogLevel::Info,
            "mcp.config",
            "MCP server configuration updated",
            None,
        );

        self.record_event(
            McpEventType::ConfigChanged,
            json!({
                "enabled": config.enabled,
                "port": config.port,
                "require_auth": config.require_auth,
            }),
        );

        if let Some(previous) = previous {
            if let Err(error) = self.start() {
                self.update_config(previous)?;
                if let Err(restore) = self.start() {
                    return Err(format!(
                        "{error} Previous listener could not be restored: {restore}"
                    ));
                }
                self.last_error = Some(error.clone());
                return Err(error);
            }
        }

        Ok(())
    }

    /// Generate a new API key.
    pub fn generate_api_key(&mut self) -> String {
        let key = AuthManager::generate_api_key();
        self.config.api_key = key.clone();
        self.auth = AuthManager::new(self.config.api_key.clone(), self.config.require_auth);
        self.desktop_reviews = DesktopReviews::default();
        self.desktop_shares = DesktopShares::default();
        self.sessions =
            SessionManager::new(self.config.max_sessions, self.config.session_timeout_secs);

        self.log_buffer
            .log(McpLogLevel::Info, "mcp.auth", "New API key generated", None);

        key
    }

    // ── Request Handling ─────────────────────────────────────────

    /// Handle an incoming MCP request. Returns the response body and optional session ID.
    pub fn handle_request(
        &mut self,
        method: &str,
        body: Option<&str>,
        headers: HashMap<String, String>,
        path: Option<&str>,
    ) -> (String, u16, HashMap<String, String>) {
        let started = Instant::now();
        if !self.running {
            let resp = crate::transport::McpHttpResponse::json(
                503,
                &serde_json::to_value(crate::protocol::build_error(
                    Value::Null,
                    error_codes::INTERNAL_ERROR,
                    "MCP server is not running",
                    None,
                ))
                .unwrap_or_default(),
            );
            return resp.into_parts();
        }

        let http_method = match method.to_uppercase().as_str() {
            "POST" => HttpMethod::Post,
            "GET" => HttpMethod::Get,
            "DELETE" => HttpMethod::Delete,
            "OPTIONS" => HttpMethod::Options,
            _ => {
                return ("Method not allowed".to_string(), 405, HashMap::new());
            }
        };

        let req = McpHttpRequest {
            method: http_method,
            path: path.map(|p| p.to_string()),
            body: body.map(|b| b.to_string()),
            headers,
        };
        if req.path.as_deref() == Some("/mcp") && req.method != HttpMethod::Options {
            if self.rate_window.0.elapsed() >= Duration::from_secs(60) {
                self.rate_window = (Instant::now(), 0);
            }
            let limit = self.config.rate_limit_per_minute.clamp(1, 600);
            if self.rate_window.1 >= limit {
                self.metrics.total_rate_limited += 1;
                let response = crate::transport::McpHttpResponse::too_many_requests();
                return response.into_parts();
            }
            self.rate_window.1 += 1;
        }

        if self.config.allow_diagnostics {
            self.desktop_reviews.health = serde_json::json!({
                "activeSessions":self.sessions.active_count(), "maxSessions":self.config.max_sessions,
                "idleTimeoutSeconds":self.config.session_timeout_secs, "peakSessions":self.metrics.peak_sessions,
                "requests":self.metrics.total_requests, "errors":self.metrics.total_errors,
                "rateLimited":self.metrics.total_rate_limited, "authFailures":self.metrics.total_auth_failures,
                "meanResponseMs":self.metrics.avg_response_time_ms,
                "workspacePending":self.desktop_reviews.workspace.pending().is_some(),
                "permissionPending":self.desktop_reviews.permissions.pending().is_some(),
                "browserPending":self.desktop_reviews.cef.pending().is_some()
            });
        }
        self.desktop_reviews.replies.prune();
        let outcome = server::handle_request_with_desktop(
            &req,
            &self.config,
            &mut self.sessions,
            &mut self.auth,
            Some(&mut self.desktop_reviews),
            self.rdp_status.as_deref(),
            Some(&mut self.desktop_shares),
        );

        // Update metrics
        self.metrics.total_requests += 1;
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        self.metrics.avg_response_time_ms +=
            (elapsed_ms - self.metrics.avg_response_time_ms) / self.metrics.total_requests as f64;
        self.metrics.peak_sessions = self.metrics.peak_sessions.max(self.sessions.active_count());
        if outcome.response.status >= 400
            || outcome.events.iter().any(|e| {
                matches!(e.event_type, McpEventType::Error) || e.details["success"] == false
            })
        {
            self.metrics.total_errors += 1;
        }
        if outcome.events.iter().any(|event| {
            matches!(
                event.event_type,
                McpEventType::ToolCalled | McpEventType::ResourceRead
            )
        }) {
            if let Some(observer) = &self.activity_observer {
                observer();
            }
        }
        for event in &outcome.events {
            match event.event_type {
                McpEventType::ToolCalled => {
                    self.metrics.total_tool_calls += 1;
                    if let Some(name) = event.details["name"].as_str() {
                        *self
                            .metrics
                            .tool_call_counts
                            .entry(name.to_owned())
                            .or_default() += 1;
                        if self.config.logging_enabled {
                            self.record_tool_call(
                                name,
                                json!({}),
                                event.details.clone(),
                                event.details["success"] == true,
                                elapsed_ms as u64,
                            );
                        }
                    }
                }
                McpEventType::ResourceRead => {
                    self.metrics.total_resource_reads += 1;
                    if let Some(uri) = event.details["name"].as_str() {
                        *self
                            .metrics
                            .resource_read_counts
                            .entry(uri.to_owned())
                            .or_default() += 1;
                    }
                }
                McpEventType::PromptUsed => self.metrics.total_prompt_gets += 1,
                McpEventType::AuthFailed => self.metrics.total_auth_failures += 1,
                _ => {}
            }
        }

        // Record events
        for event in outcome.events {
            self.events.push(event);
        }
        self.trim_events();

        outcome.response.into_parts()
    }

    // ── Sessions ─────────────────────────────────────────────────

    pub fn pending_cef_request(&self) -> Option<CefRequest> {
        self.desktop_reviews.cef.pending().cloned()
    }

    pub fn consume_cef_request(&mut self, id: &str) -> Option<CefAction> {
        self.desktop_reviews.begin_browser(id)
    }

    pub fn consume_automatic_cef_request(&mut self, id: &str) -> Option<CefAction> {
        let pending = self.desktop_reviews.cef.pending()?;
        let tool = match pending.action {
            CefAction::DevToolsStatus => crate::catalog::CEF_STATUS,
            CefAction::OpenDevTools => crate::catalog::CEF_OPEN,
            CefAction::ReviewSavedScript => crate::catalog::CEF_SCRIPT_TOOL,
            CefAction::OpenSavedHome => crate::catalog::CEF_HOME_TOOL,
        };
        if !crate::catalog::notify_only(&self.config, tool)
            || !pending.notify_only
            || !crate::catalog::tool_allowed(&self.config, tool)
        {
            return None;
        }
        self.desktop_reviews.begin_browser(id)
    }

    pub fn report_channel(&mut self, id: &str, reply: crate::cef_requests::ChannelReply) -> bool {
        let accepted = self.desktop_reviews.replies.report(id, reply);
        if accepted {
            self.channel_change.send_replace(());
        }
        accepted
    }

    pub(crate) fn can_collect_inline(&self) -> bool {
        self.running
            && !crate::catalog::asks(&self.config, "get_request_status")
            && crate::catalog::tool_allowed(&self.config, "get_request_status")
    }

    pub(crate) fn collect_completed(&mut self, id: &str, session: &str) -> Option<Value> {
        if !self.can_collect_inline() {
            return None;
        }
        self.desktop_reviews.replies.completed(id, session)
    }

    pub fn report_cef_result(
        &mut self,
        id: &str,
        status: &str,
        data: Option<crate::cef_requests::CefDiagnostics>,
    ) -> bool {
        self.desktop_reviews.report_browser(id, status, data)
    }

    pub fn report_ssh_review(&mut self, id: &str, status: &str) -> bool {
        self.desktop_reviews.report_ssh(id, status)
    }

    pub fn pending_workspace_request(&self) -> Option<WorkspaceRequest> {
        self.desktop_reviews
            .permissions
            .pending()
            .or_else(|| self.desktop_reviews.workspace.pending())
            .cloned()
    }

    pub fn consume_automatic_inventory(
        &mut self,
        id: &str,
        inventory: WorkspaceInventory,
    ) -> Option<WorkspaceAction> {
        use crate::cef_requests::ReadTool;
        let pending = self.desktop_reviews.workspace.pending()?;
        if pending.id != id || !pending.notify_only {
            return None;
        }
        let name = match &pending.action {
            WorkspaceAction::ApproveRead {
                tool: ReadTool::SavedConnections,
                ..
            } => crate::catalog::LIST_CONNECTIONS_TOOL,
            WorkspaceAction::ApproveRead {
                tool: ReadTool::ActiveSessions,
                ..
            } => crate::catalog::LIST_SESSIONS_TOOL,
            _ => return None,
        };
        if !crate::catalog::notify_only(&self.config, name)
            || !crate::catalog::tool_allowed(&self.config, name)
        {
            return None;
        }
        self.desktop_reviews
            .decide_workspace(id, true, Some(inventory))
    }

    pub fn consume_automatic_workspace_request(&mut self, id: &str) -> Option<WorkspaceAction> {
        use crate::cef_requests::ConnectionSelector;
        let pending = self.desktop_reviews.workspace.pending()?;
        let tool = match &pending.action {
            WorkspaceAction::Channel { tool, .. } if pending.notify_only => tool.as_str(),
            WorkspaceAction::ConnectSaved {
                by: ConnectionSelector::Id(_),
            } if pending.notify_only => crate::catalog::CONNECT_TOOL,
            WorkspaceAction::EditSavedConnection {
                by: ConnectionSelector::Id(_),
                ..
            } if pending.notify_only => crate::catalog::EDIT_CONNECTION_TOOL,
            WorkspaceAction::OpenDatabases { notify_only: true } => crate::catalog::DATABASES_TOOL,
            WorkspaceAction::OpenPanel {
                panel,
                notify_only: true,
            } if panel.supports_notification_only() => crate::catalog::OPEN_PANEL_TOOL,
            _ => return None,
        };
        if !crate::catalog::notify_only(&self.config, tool)
            || !crate::catalog::tool_allowed(&self.config, tool)
        {
            return None;
        }
        self.desktop_reviews.decide_workspace(id, true, None)
    }

    pub fn consume_workspace_request(
        &mut self,
        id: &str,
        approve: bool,
    ) -> Option<WorkspaceAction> {
        self.consume_workspace_request_with_inventory(id, approve, None)
    }

    pub fn consume_workspace_request_with_inventory(
        &mut self,
        id: &str,
        approve: bool,
        inventory: Option<WorkspaceInventory>,
    ) -> Option<WorkspaceAction> {
        let result = self
            .desktop_reviews
            .decide_workspace(id, approve, inventory);
        if !approve {
            self.channel_change.send_replace(());
        }
        result
    }

    /// List all active sessions.
    pub fn list_sessions(&self) -> Vec<McpSession> {
        self.sessions.list_sessions()
    }

    /// Disconnect a specific session.
    pub fn disconnect_session(&mut self, session_id: &str) -> Result<(), String> {
        if self.sessions.remove_session(session_id).is_none() {
            return Err(format!("Session not found: {}", session_id));
        }
        self.finish_session(session_id, "disconnected");
        Ok(())
    }

    pub fn cleanup_sessions(&mut self, all: bool) -> usize {
        let (sessions, reason) = if all {
            (self.sessions.remove_all(), "disconnected")
        } else {
            (self.sessions.cleanup_expired(), "expired")
        };
        for id in &sessions {
            self.finish_session(id, reason);
        }
        sessions.len()
    }

    fn finish_session(&mut self, session_id: &str, reason: &str) {
        self.desktop_reviews.end_session(session_id);
        self.record_event(
            McpEventType::SessionEnded,
            json!({ "session_id": session_id, "reason": reason }),
        );
    }

    // ── Metrics & Events ─────────────────────────────────────────

    /// Get current metrics.
    pub fn get_metrics(&self) -> McpMetrics {
        McpMetrics {
            active_sessions: self.sessions.active_count(),
            ..self.metrics.clone()
        }
    }

    /// Reset metrics counters.
    pub fn reset_metrics(&mut self) {
        self.metrics = McpMetrics::default();
    }

    /// Get the event history.
    pub fn get_events(&self, limit: usize) -> Vec<McpEvent> {
        let start = if self.events.len() > limit {
            self.events.len() - limit
        } else {
            0
        };
        self.events[start..].to_vec()
    }

    /// Get tool call logs.
    pub fn get_tool_call_logs(&self, limit: usize) -> Vec<ToolCallLog> {
        let start = if self.tool_call_logs.len() > limit {
            self.tool_call_logs.len() - limit
        } else {
            0
        };
        self.tool_call_logs[start..].to_vec()
    }

    /// Record a tool call.
    pub fn record_tool_call(
        &mut self,
        tool_name: &str,
        params: Value,
        result: Value,
        success: bool,
        duration_ms: u64,
    ) {
        self.tool_call_logs.push(ToolCallLog {
            id: uuid::Uuid::new_v4().to_string(),
            tool_name: tool_name.to_string(),
            arguments: params,
            result: Some(result),
            success,
            duration_ms,
            timestamp: chrono::Utc::now(),
            session_id: None,
            error: None,
        });

        // Trim to 500
        if self.tool_call_logs.len() > 500 {
            self.tool_call_logs
                .drain(0..self.tool_call_logs.len() - 500);
        }
    }

    // ── Logs ─────────────────────────────────────────────────────

    /// Get log entries.
    pub fn get_logs(&self, limit: usize) -> Vec<crate::logging::McpLogEntry> {
        self.log_buffer.get_entries(limit)
    }

    /// Clear log entries.
    pub fn clear_logs(&mut self) {
        self.log_buffer.clear();
    }

    // ── Tools / Resources / Prompts listing ──────────────────────

    /// Implemented tools available to the desktop settings editor.
    pub fn configurable_tools(&self) -> Vec<McpTool> {
        crate::catalog::tools(&self.config).collect()
    }

    /// Get the filtered list of available tools.
    pub fn get_tools(&self) -> Vec<McpTool> {
        crate::catalog::tools(&self.config)
            .filter(|tool| crate::catalog::tool_allowed(&self.config, &tool.name))
            .collect()
    }

    /// Include disabled resources so the desktop can re-enable them.
    pub fn configurable_resources(&self) -> Vec<McpResource> {
        vec![crate::catalog::resource()]
    }

    pub fn get_resources(&self) -> Vec<McpResource> {
        crate::catalog::has_resources(&self.config)
            .then(crate::catalog::resource)
            .into_iter()
            .collect()
    }

    /// Get the filtered list of available prompts.
    pub fn get_prompts(&self) -> Vec<McpPrompt> {
        crate::prompts::enabled_prompts(&self.config).collect()
    }

    pub fn configurable_prompts(&self) -> Vec<McpPrompt> {
        crate::prompts::get_all_prompts()
    }

    // ── Helpers ──────────────────────────────────────────────────

    fn record_event(&mut self, event_type: McpEventType, details: Value) {
        self.events.push(McpEvent {
            id: uuid::Uuid::new_v4().to_string(),
            event_type,
            timestamp: chrono::Utc::now(),
            session_id: None,
            details,
        });
        self.trim_events();
    }

    fn trim_events(&mut self) {
        if self.events.len() > 500 {
            self.events.drain(0..self.events.len() - 500);
        }
    }
}

impl Default for McpService {
    fn default() -> Self {
        Self::new()
    }
}

/// Create a new `McpServiceState` (used during Tauri setup).
pub fn create_service_state() -> McpServiceState {
    create_service_state_with_config(McpServerConfig::default())
}

/// Create a `McpServiceState` with a specific config.
pub fn create_service_state_with_config(config: McpServerConfig) -> McpServiceState {
    Arc::new_cyclic(|owner| {
        let mut service = McpService::with_config(config);
        service.owner = owner.clone();
        Mutex::new(service)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_new_service() {
        let service = McpService::new();
        assert!(!service.running);
        assert!(!service.config.enabled);
        assert_eq!(service.config.port, 3100);
    }

    #[test]
    fn test_start_requires_api_key() {
        let mut service = McpService::with_config(McpServerConfig {
            enabled: true,
            ..McpServerConfig::default()
        });

        let err = service.start().unwrap_err();
        assert!(err.contains("MCP API key"));
        assert!(service
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("MCP API key"));
        let status = service.get_status();
        assert!(!status.running);
        assert!(status.listen_address.is_none());
    }

    #[test]
    fn test_start_disabled() {
        let mut service = McpService::new();
        let result = service.start();
        assert!(result.is_err());
    }

    #[test]
    fn test_start_already_running() {
        let mut service = McpService::with_config(McpServerConfig {
            enabled: true,
            ..McpServerConfig::default()
        });
        service.running = true;
        let result = service.start();
        assert!(result.is_err());
    }

    #[test]
    fn test_update_config() {
        let mut service = McpService::new();
        let new_config = McpServerConfig {
            enabled: true,
            port: 3200,
            ..McpServerConfig::default()
        };
        service.update_config(new_config).unwrap();
        assert_eq!(service.config.port, 3200);
        assert!(service.config.enabled);
    }

    #[test]
    fn test_generate_api_key() {
        let mut service = McpService::new();
        let key = service.generate_api_key();
        assert!(key.starts_with("sorng-mcp-"));
        assert_eq!(service.config.api_key, key);
    }

    #[test]
    fn test_metrics() {
        let service = McpService::new();
        let metrics = service.get_metrics();
        assert_eq!(metrics.total_requests, 0);
    }

    #[test]
    fn test_record_tool_call() {
        let mut service = McpService::new();
        service.record_tool_call("test_tool", json!({}), json!({"ok": true}), true, 42);
        let logs = service.get_tool_call_logs(10);
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].tool_name, "test_tool");
        assert!(logs[0].success);
        assert_eq!(logs[0].duration_ms, 42);
    }

    #[test]
    fn test_events() {
        let mut service = McpService::with_config(McpServerConfig {
            enabled: true,
            ..McpServerConfig::default()
        });
        assert!(service.start().is_err());
        let events = service.get_events(100);
        assert!(!events.is_empty());
        assert_eq!(events[0].event_type, McpEventType::Error);
    }

    #[test]
    fn test_get_tools_filtered() {
        let service = McpService::new();
        let tools = service.get_tools();
        assert_eq!(tools.len(), 5);
        for name in ["get_request_status", "cancel_request"] {
            assert!(tools.iter().any(|tool| tool.name == name));
        }

        let service2 = McpService::with_config(McpServerConfig {
            enabled_tools: vec!["server_status".to_string(), "dns_lookup".to_string()],
            ..McpServerConfig::default()
        });
        let filtered = service2.get_tools();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "server_status");
    }

    #[test]
    fn test_create_service_state() {
        let state = create_service_state();
        let s = state.lock().unwrap();
        assert!(!s.running);
    }
}
