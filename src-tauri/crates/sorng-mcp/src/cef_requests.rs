pub use crate::session_channels::ChannelReply;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

const REQUEST_LIFETIME: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CefAction {
    OpenSavedHome,
    ReviewSavedScript,
    DevToolsStatus,
    OpenDevTools,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum BrowserHealth {
    Connecting,
    Healthy,
    Degraded,
    Disconnected,
    Unknown,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CefDiagnostics {
    connection_health: BrowserHealth,
    document_loaded: bool,
    load_failed: bool,
    dev_tools_available: bool,
    last_open_failed: bool,
}

struct BrowserResult {
    id: String,
    session: Option<String>,
    action: CefAction,
    created: Instant,
    status: &'static str,
    data: Option<CefDiagnostics>,
}

#[derive(Clone, Serialize)]
pub struct ReviewRequest<A> {
    pub id: String,
    pub action: A,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub notify_only: bool,
    // Only sent to the local desktop, never in the JSON-RPC response.
    #[serde(rename = "clientScope", skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

pub type CefRequest = ReviewRequest<CefAction>;

pub(crate) struct ReviewQueue<A>(Option<(ReviewRequest<A>, Instant)>);

impl<A> Default for ReviewQueue<A> {
    fn default() -> Self {
        Self(None)
    }
}

impl<A> ReviewQueue<A> {
    pub(crate) fn enqueue(
        &mut self,
        action: A,
        notify_only: bool,
        session_id: Option<&str>,
    ) -> Option<String> {
        if self.pending().is_some() {
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.0 = Some((
            ReviewRequest {
                id: id.clone(),
                action,
                notify_only,
                session_id: session_id.map(str::to_owned),
            },
            Instant::now(),
        ));
        Some(id)
    }

    pub(crate) fn pending(&self) -> Option<&ReviewRequest<A>> {
        self.0
            .as_ref()
            .filter(|(_, created)| created.elapsed() < REQUEST_LIFETIME)
            .map(|(request, _)| request)
    }

    pub(crate) fn consume(&mut self, id: &str) -> Option<A> {
        self.take(id).map(|(request, _)| request.action)
    }

    fn end_session(&mut self, session_id: &str) {
        if self
            .0
            .as_ref()
            .is_some_and(|(request, _)| request.session_id.as_deref() == Some(session_id))
        {
            self.0 = None;
        }
    }

    fn take(&mut self, id: &str) -> Option<(ReviewRequest<A>, Instant)> {
        if self.pending()?.id != id {
            return None;
        }
        self.0.take()
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkspaceAction {
    Channel {
        tool: String,
        arguments: serde_json::Value,
    },
    ApproveAccess {
        name: String,
        prompt: bool,
        #[serde(skip)]
        arguments: serde_json::Value,
    },
    ConnectSaved {
        by: ConnectionSelector,
    },
    ReviewSshCommand {
        by: ConnectionSelector,
        command: String,
    },
    OpenDatabases {
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        notify_only: bool,
    },
    OpenPanel {
        panel: AppPanel,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        notify_only: bool,
    },
    EditSavedConnection {
        by: ConnectionSelector,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        favorite: Option<bool>,
    },
    ApproveRead {
        tool: ReadTool,
        #[serde(skip_serializing_if = "Option::is_none")]
        offset: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        query: Option<String>,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadTool {
    ServerStatus,
    McpDiagnostics,
    McpEffectivePermissions,
    RdpSessionStatus,
    SavedConnections,
    ActiveSessions,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields, rename_all_fields = "camelCase")]
pub enum WorkspaceInventory {
    Connections {
        connections: Vec<SavedConnectionListing>,
        #[serde(skip_serializing_if = "Option::is_none")]
        next_offset: Option<u32>,
    },
    Sessions {
        sessions: Vec<ActiveSessionListing>,
        #[serde(skip_serializing_if = "Option::is_none")]
        next_offset: Option<u32>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedConnectionListing {
    id: String,
    name: String,
    protocol: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ActiveSessionListing {
    id: String,
    name: String,
    protocol: String,
    connection_id: String,
    status: SessionStatus,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum SessionStatus {
    Connecting,
    Connected,
    Reconnecting,
}

fn valid_label(label: &str) -> bool {
    !label.trim().is_empty() && label.len() <= 128 && !label.chars().any(char::is_control)
}

impl WorkspaceInventory {
    fn is_valid(&self, tool: ReadTool, offset: u32) -> bool {
        let valid_page = |len, next_offset: Option<u32>| {
            len <= 100
                && next_offset
                    .is_none_or(|next| len == 100 && offset.checked_add(100) == Some(next))
        };
        match (tool, self) {
            (
                ReadTool::SavedConnections,
                Self::Connections {
                    connections,
                    next_offset,
                },
            ) => {
                valid_page(connections.len(), *next_offset)
                    && connections.iter().all(|entry| {
                        [&entry.id, &entry.name, &entry.protocol]
                            .into_iter()
                            .all(|label| valid_label(label))
                    })
            }
            (
                ReadTool::ActiveSessions,
                Self::Sessions {
                    sessions,
                    next_offset,
                },
            ) => {
                valid_page(sessions.len(), *next_offset)
                    && sessions.iter().all(|session| {
                        [
                            &session.id,
                            &session.name,
                            &session.protocol,
                            &session.connection_id,
                        ]
                        .into_iter()
                        .all(|label| valid_label(label))
                    })
            }
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AppPanel {
    Connections,
    Settings,
    Documents,
    CredentialVault,
    Scripts,
    Macros,
    Recordings,
    Vpn,
    TrustCenter,
}

impl AppPanel {
    pub(crate) fn supports_notification_only(self) -> bool {
        matches!(
            self,
            Self::Connections
                | Self::Settings
                | Self::Scripts
                | Self::Macros
                | Self::Recordings
                | Self::Vpn
                | Self::TrustCenter
        )
    }

    pub(crate) const ALL: &[Self] = &[
        Self::Connections,
        Self::Settings,
        Self::Documents,
        Self::CredentialVault,
        Self::Scripts,
        Self::Macros,
        Self::Recordings,
        Self::Vpn,
        Self::TrustCenter,
    ];
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum ConnectionSelector {
    Id(String),
    Name(String),
}

pub type WorkspaceRequest = ReviewRequest<WorkspaceAction>;

#[derive(Default)]
pub(crate) struct DesktopReviews {
    pub(crate) replies: crate::session_channels::ChannelReplies,
    pub(crate) health: serde_json::Value,
    browser_results: std::collections::VecDeque<BrowserResult>,
    pub(crate) cef: ReviewQueue<CefAction>,
    pub(crate) workspace: ReviewQueue<WorkspaceAction>,
    pub(crate) permissions: ReviewQueue<WorkspaceAction>,
    approved_read: std::collections::VecDeque<ApprovedRead>,
    access: std::collections::VecDeque<(WorkspaceRequest, Instant, bool)>,
    ssh_reviews: std::collections::VecDeque<SshReview>,
}

struct SshReview {
    id: String,
    client: Option<String>,
    updated: Instant,
    status: &'static str,
}

struct ApprovedRead {
    id: String,
    tool: ReadTool,
    created: Instant,
    inventory: Option<WorkspaceInventory>,
    session_id: Option<String>,
}

impl DesktopReviews {
    pub(crate) fn begin_browser(&mut self, id: &str) -> Option<CefAction> {
        let (r, created) = self.cef.take(id)?;
        if matches!(
            r.action,
            CefAction::DevToolsStatus | CefAction::OpenDevTools
        ) {
            if self.browser_results.len() >= 32 {
                self.browser_results.pop_front();
            }
            self.browser_results.push_back(BrowserResult {
                id: r.id,
                session: r.session_id,
                action: r.action,
                created,
                status: "running",
                data: None,
            });
        }
        Some(r.action)
    }

    pub(crate) fn report_browser(
        &mut self,
        id: &str,
        status: &str,
        data: Option<CefDiagnostics>,
    ) -> bool {
        let Some(r) = self.browser_results.iter_mut().find(|r| {
            r.id == id && r.status == "running" && r.created.elapsed() < REQUEST_LIFETIME
        }) else {
            return false;
        };
        r.status = match (r.action, status, data.is_some()) {
            (CefAction::DevToolsStatus, "completed", true) => "completed",
            (CefAction::OpenDevTools, "accepted", false) => "accepted",
            (_, "dismissed", false) => "dismissed",
            (_, "failed", false) => "failed",
            _ => return false,
        };
        r.data = data;
        true
    }

    pub(crate) fn browser_data(&self, id: &str, session: Option<&str>) -> Option<&CefDiagnostics> {
        self.browser_results
            .iter()
            .find(|r| {
                r.id == id
                    && r.session.as_deref() == session
                    && r.created.elapsed() < REQUEST_LIFETIME
            })?
            .data
            .as_ref()
    }

    /// Retries match arguments and client scope. Stateless clients must also
    /// return the opaque review ID.
    /// Never serialize the arguments (which can include a share code) to the UI.
    pub(crate) fn access(
        &mut self,
        name: &str,
        prompt: bool,
        params: &serde_json::Value,
        session: Option<&str>,
    ) -> Result<(), Option<String>> {
        let args = &params["arguments"];
        let ticket = params["_meta"]["sortofremoteng/approvalId"].as_str();
        let same = |r: &WorkspaceRequest| {
            r.session_id.as_deref() == session
                && matches!(&r.action, WorkspaceAction::ApproveAccess {name:n, prompt:p, arguments}
                if n == name && *p == prompt && arguments == args)
        };
        self.access
            .retain(|(_, at, _)| at.elapsed() < REQUEST_LIFETIME);
        if let Some(index) = self.access.iter().position(|(r, _, _)| {
            same(r) && (ticket == Some(r.id.as_str()) || (session.is_some() && ticket.is_none()))
        }) {
            let (_, _, allowed) = self.access.remove(index).unwrap();
            return if allowed { Ok(()) } else { Err(None) };
        }
        if let Some(r) = self.permissions.pending() {
            if same(r) && (session.is_some() || ticket == Some(r.id.as_str())) {
                return Err(Some(r.id.clone()));
            }
            return Err(None);
        }
        if ticket.is_some() || self.access.len() >= 32 {
            return Err(None);
        }
        Err(self.permissions.enqueue(
            WorkspaceAction::ApproveAccess {
                name: name.into(),
                prompt,
                arguments: args.clone(),
            },
            false,
            session,
        ))
    }

    pub(crate) fn reset_pending(&mut self) {
        self.workspace = ReviewQueue::default();
        self.cef = ReviewQueue::default();
        self.permissions = ReviewQueue::default();
        self.access.clear();
    }

    pub(crate) fn request_read(
        &mut self,
        tool: ReadTool,
        offset: Option<u32>,
        query: Option<String>,
        session_id: Option<&str>,
        notify_only: bool,
    ) -> Option<String> {
        self.approved_read
            .retain(|r| r.created.elapsed() < REQUEST_LIFETIME);
        if self.approved_read.len() >= 16 {
            return None;
        }
        self.workspace.enqueue(
            WorkspaceAction::ApproveRead {
                tool,
                offset,
                query,
            },
            notify_only,
            session_id,
        )
    }

    pub(crate) fn decide_workspace(
        &mut self,
        id: &str,
        approve: bool,
        inventory: Option<WorkspaceInventory>,
    ) -> Option<WorkspaceAction> {
        let (request, created) = self
            .permissions
            .take(id)
            .or_else(|| self.workspace.take(id))?;
        if matches!(request.action, WorkspaceAction::ApproveAccess { .. }) {
            let action = request.action.clone();
            self.access.push_back((request, created, approve));
            return Some(action);
        }
        let action = request.action;
        if let WorkspaceAction::Channel { tool, .. } = &action {
            self.replies.begin(
                id,
                request.session_id.as_deref().unwrap_or_default(),
                tool,
                approve,
            );
        }
        if matches!(action, WorkspaceAction::ReviewSshCommand { .. }) {
            if self.ssh_reviews.len() >= 64 {
                self.ssh_reviews.pop_front();
            }
            self.ssh_reviews.push_back(SshReview {
                id: id.into(),
                client: request.session_id.clone(),
                updated: Instant::now(),
                status: if approve { "reviewed" } else { "dismissed" },
            });
        }
        if let WorkspaceAction::ApproveRead { tool, offset, .. } = action {
            if approve {
                let inventory =
                    if matches!(tool, ReadTool::SavedConnections | ReadTool::ActiveSessions) {
                        Some(
                            inventory.filter(|inventory| {
                                inventory.is_valid(tool, offset.unwrap_or(0))
                            })?,
                        )
                    } else {
                        None
                    };
                self.approved_read.push_back(ApprovedRead {
                    id: id.into(),
                    tool,
                    created,
                    inventory,
                    session_id: request.session_id,
                });
            }
        }
        Some(action)
    }

    pub(crate) fn report_ssh(&mut self, id: &str, status: &str) -> bool {
        let Some(review) = self.ssh_reviews.iter_mut().find(|r| r.id == id) else {
            return false;
        };
        if review.updated.elapsed() >= Duration::from_secs(180) {
            return false;
        }
        review.status = match (review.status, status) {
            ("reviewed", "running") => "running",
            ("reviewed", "copied") => "copied",
            ("running", "submitted") => "submitted",
            ("running", "completed") => "completed",
            ("running" | "reviewed", "failed") => "failed",
            _ => return false,
        };
        review.updated = Instant::now();
        true
    }

    pub(crate) fn request_status(
        &mut self,
        id: &str,
        session: Option<&str>,
        cancel: bool,
    ) -> &'static str {
        if self
            .permissions
            .pending()
            .is_some_and(|r| r.id == id && r.session_id.as_deref() == session)
        {
            if !cancel {
                return "pending";
            }
            self.permissions.consume(id);
            return "cancelled";
        }
        if let Some(index) = self.access.iter().position(|(r, created, _)| {
            r.id == id && r.session_id.as_deref() == session && created.elapsed() < REQUEST_LIFETIME
        }) {
            if cancel {
                self.access.remove(index);
                return "cancelled";
            }
            return if self.access[index].2 {
                "ready"
            } else {
                "dismissed"
            };
        }
        if !cancel {
            if let Some(r) = self.browser_results.iter().find(|r| {
                r.id == id
                    && r.session.as_deref() == session
                    && r.created.elapsed() < REQUEST_LIFETIME
            }) {
                return r.status;
            }
            if let Some(review) = self.ssh_reviews.iter().find(|r| {
                r.id == id
                    && r.client.as_deref() == session
                    && r.updated.elapsed() < Duration::from_secs(180)
            }) {
                return review.status;
            }
        }
        if self
            .workspace
            .pending()
            .is_some_and(|r| r.id == id && r.session_id.as_deref() == session)
        {
            if !cancel {
                return "pending";
            }
            self.workspace.consume(id);
        } else if self
            .cef
            .pending()
            .is_some_and(|r| r.id == id && r.session_id.as_deref() == session)
        {
            if !cancel {
                return "pending";
            }
            self.cef.consume(id);
        } else if let Some(index) = self.approved_read.iter().position(|r| {
            r.id == id
                && r.session_id.as_deref() == session
                && r.created.elapsed() < REQUEST_LIFETIME
        }) {
            if !cancel {
                return "ready";
            }
            self.approved_read.remove(index);
        } else {
            return "unavailable";
        }
        "cancelled"
    }

    pub(crate) fn take_read_approval(
        &mut self,
        id: &str,
        tool: ReadTool,
        session: Option<&str>,
    ) -> Option<Option<WorkspaceInventory>> {
        let index = self.approved_read.iter().position(|r| {
            r.id == id
                && r.tool == tool
                && r.session_id.as_deref() == session
                && r.created.elapsed() < REQUEST_LIFETIME
        })?;
        self.approved_read.remove(index).map(|r| r.inventory)
    }

    pub(crate) fn end_session(&mut self, session_id: &str) {
        self.ssh_reviews
            .retain(|r| r.client.as_deref() != Some(session_id));
        self.access
            .retain(|(r, _, _)| r.session_id.as_deref() != Some(session_id));
        self.browser_results
            .retain(|r| r.session.as_deref() != Some(session_id));
        self.replies.end(session_id);
        self.permissions.end_session(session_id);
        self.cef.end_session(session_id);
        self.workspace.end_session(session_id);
        self.approved_read
            .retain(|r| r.session_id.as_deref() != Some(session_id));
    }
}

#[test]
fn desktop_review_controls_belong_to_requesting_session() {
    let mut reviews = DesktopReviews::default();
    let owner = Some("owner");
    let other = Some("other");
    let id = reviews
        .request_read(ReadTool::ServerStatus, None, None, owner, false)
        .unwrap();
    assert_eq!(reviews.request_status(&id, other, true), "unavailable");
    assert_eq!(reviews.request_status(&id, owner, false), "pending");
    reviews.decide_workspace(&id, true, None).unwrap();
    assert_eq!(reviews.request_status(&id, owner, false), "ready");
    assert!(reviews
        .take_read_approval(&id, ReadTool::ServerStatus, other)
        .is_none());
    assert_eq!(reviews.request_status(&id, owner, true), "cancelled");
    assert!(reviews
        .take_read_approval(&id, ReadTool::ServerStatus, owner)
        .is_none());
    let id = reviews
        .cef
        .enqueue(CefAction::OpenSavedHome, false, owner)
        .unwrap();
    assert_eq!(reviews.request_status(&id, owner, true), "cancelled");
    assert!(reviews.cef.pending().is_none());
}

#[test]
fn template_permission_is_scoped_and_single_use() {
    let mut reviews = DesktopReviews::default();
    let mut params = serde_json::json!({"arguments":{"hostname":"one"}});
    let id = reviews
        .access("test", true, &params, Some("owner"))
        .unwrap_err()
        .unwrap();
    reviews.decide_workspace(&id, true, None).unwrap();
    params["_meta"] = serde_json::json!({"sortofremoteng/approvalId":id});
    assert_eq!(
        reviews.access("test", true, &params, Some("other")),
        Err(None)
    );
    let mut changed = params.clone();
    changed["arguments"]["hostname"] = serde_json::json!("two");
    assert_eq!(
        reviews.access("test", true, &changed, Some("owner")),
        Err(None)
    );
    assert_eq!(
        reviews.access("test", false, &params, Some("owner")),
        Err(None)
    );
    assert!(reviews.access("test", true, &params, Some("owner")).is_ok());
    assert_eq!(
        reviews.access("test", true, &params, Some("owner")),
        Err(None)
    );
}

#[test]
fn status_permission_and_approved_reads_do_not_block_each_other() {
    let mut q = DesktopReviews::default();
    let owner = Some("owner");
    let first = q
        .request_read(ReadTool::ServerStatus, None, None, owner, false)
        .unwrap();
    let params = serde_json::json!({"arguments":{"requestId":first}});
    for name in ["get_request_status", "cancel_request"] {
        let ticket = q.access(name, false, &params, owner).unwrap_err().unwrap();
        assert_eq!(q.request_status(&ticket, owner, false), "pending");
        q.decide_workspace(&ticket, true, None).unwrap();
    }
    for name in ["get_request_status", "cancel_request"] {
        assert!(q.access(name, false, &params, owner).is_ok());
    }
    q.decide_workspace(&first, true, None).unwrap();
    let second = q
        .request_read(ReadTool::McpDiagnostics, None, None, owner, false)
        .unwrap();
    q.decide_workspace(&second, true, None).unwrap();
    assert!(q
        .take_read_approval(&first, ReadTool::ServerStatus, owner)
        .is_some());
    q.end_session("owner");
    assert_eq!(q.request_status(&second, owner, false), "unavailable");
}

#[test]
fn browser_results_are_typed_and_scoped() {
    let mut q = DesktopReviews::default();
    let owner = Some("owner");
    let id = q
        .cef
        .enqueue(CefAction::DevToolsStatus, false, owner)
        .unwrap();
    q.begin_browser(&id).unwrap();
    let mut data = serde_json::json!({"connectionHealth":"degraded","documentLoaded":true,"loadFailed":false,"devToolsAvailable":true,"lastOpenFailed":false});
    assert!(!q.report_browser(&id, "accepted", None));
    assert!(q.report_browser(
        &id,
        "completed",
        Some(serde_json::from_value(data.clone()).unwrap())
    ));
    assert!(!q.report_browser(&id, "failed", None));
    data["url"] = serde_json::json!("private");
    assert!(serde_json::from_value::<CefDiagnostics>(data).is_err());
    assert_eq!(q.request_status(&id, Some("other"), false), "unavailable");
    assert!(q.browser_data(&id, Some("other")).is_none());
    assert!(q.browser_data(&id, owner).is_some());
    q.end_session("owner");
    assert!(q.browser_data(&id, owner).is_none());
}
