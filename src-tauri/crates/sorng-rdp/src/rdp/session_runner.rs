use std::io;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::clipboard::{self, SharedClipboardState};
use super::frame_channel::{
    DynFrameChannel, FrameDeliveryAccounting, FramePayloadKind, MAX_RDP_FRAME_PAYLOAD_BYTES,
};
use super::frame_flow_control::{FrameFlowBudget, FrameFlowController};
use crate::ironrdp::connector::connection_activation::ConnectionActivationState;
use crate::ironrdp::connector::{self, ClientConnector, ConnectionResult, Sequence, State as _};
use crate::ironrdp::core::WriteBuf;
use crate::ironrdp::graphics::image_processing::PixelFormat;
use crate::ironrdp::pdu::geometry::InclusiveRectangle;
use crate::ironrdp::pdu::input::fast_path::FastPathInputEvent;
use crate::ironrdp::pdu::rdp::headers::ShareDataPdu;
use crate::ironrdp::pdu::rdp::refresh_rectangle::RefreshRectanglePdu;
use crate::ironrdp::pdu::rdp::suppress_output::SuppressOutputPdu;
use crate::ironrdp::session::image::DecodedImage;
use crate::ironrdp::session::{ActiveStage, ActiveStageOutput};
use crate::ironrdp_blocking::Framed;
use secrecy::{ExposeSecret, SecretString};
use sorng_core::events::DynEventEmitter;
use tokio::sync::mpsc;

use super::cert_trust::classify_security_error_for_lifecycle;
use super::frame_delivery::*;
use super::frame_store::SharedFrameStoreState;
use super::input::{CredentialInputRequest, CredentialInputWrite, FASTPATH_INPUT_PDU_MAX_EVENTS};
#[cfg(feature = "rdp-multimon")]
use super::multimon::build_display_control_messages;
use super::network::{
    extract_cert_details, extract_cert_fingerprint, tls_upgrade_for_target, BlockingNetworkClient,
};
use super::session_state::{ChannelSummary, FailureClass, FrameFlowSummary};
use super::settings::{build_bitmap_codecs, DriveRedirectionConfig, ResolvedSettings};
use super::stats::RdpSessionStats;
#[cfg(test)]
use super::types::RdpSessionActivityResult;
use super::types::{
    RdpCommand, RdpLogEntry, RdpPointerEvent, RdpSessionActivitySnapshot, RdpStatusEvent,
    SharedRdpSessionActivityControl,
};
use super::wake_channel::CheckpointStatus;
use super::{RdpTlsConfig, RdpTlsStream};
use sorng_core::native_renderer::{self, FrameCompositor, RenderBackend};

fn preserve_at_transport_checkpoint(
    session_id: &str,
    checkpoint: &str,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
) -> CheckpointStatus {
    let report = cmd_rx.preserve_pending_for_checkpoint();
    if report.dropped_input_events > 0 {
        log::warn!(
            "RDP session {session_id}: dropped {} transient input events at {checkpoint} checkpoint",
            report.dropped_input_events
        );
    }
    if report.dropped_credential_inputs > 0 {
        log::warn!(
            "RDP session {session_id}: dropped {} credential input request(s) at {checkpoint} checkpoint; nothing was typed",
            report.dropped_credential_inputs
        );
    }
    report.status
}

// ---- Session log helper ----

/// A sink for RDP log entries — pushes to the backend log buffer via a channel
/// so entries persist for polling, AND emits `rdp://log` for real-time UI.
pub const RDP_LOG_CHANNEL_CAPACITY: usize = 1_024;
pub const RDP_LOG_DRAIN_BATCH_SIZE: usize = 256;
pub type LogSink = std::sync::mpsc::SyncSender<RdpLogEntry>;

/// Emit a log entry to both the real-time event stream and the persistent log buffer.
fn emit_log(
    emitter: &DynEventEmitter,
    log_sink: &LogSink,
    level: &str,
    message: String,
    session_id: &str,
) {
    let entry = RdpLogEntry {
        timestamp: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        session_id: Some(session_id.to_string()),
        level: level.to_string(),
        message,
    };
    let _ = emitter.emit_event(
        "rdp://log",
        serde_json::to_value(&entry).unwrap_or_default(),
    );
    let _ = log_sink.try_send(entry);
}

fn emit_lifecycle_snapshot(
    event_emitter: &DynEventEmitter,
    stats: &RdpSessionStats,
    session_id: &str,
) {
    let lifecycle = stats.lifecycle_snapshot(session_id);
    let _ = event_emitter.emit_event(
        "rdp://lifecycle",
        serde_json::to_value(lifecycle).unwrap_or_default(),
    );
}

fn set_phase_and_emit_lifecycle(
    stats: &RdpSessionStats,
    event_emitter: &DynEventEmitter,
    session_id: &str,
    phase: &str,
) {
    stats.set_phase(phase);
    emit_lifecycle_snapshot(event_emitter, stats, session_id);
}

/// Classify a runner-level failure message into a typed `FailureClass`.
///
/// Single source of truth: delegates to
/// `classify_security_error_for_lifecycle` (cert_trust.rs) so the
/// trust/auth/network/protocol buckets stay consistent across the codebase.
/// Conservative by design — anything unrecognized falls back to
/// `ProtocolViolation` (diagnostic-only; never gates behavior).
fn classify_runner_failure(err_msg: &str) -> FailureClass {
    classify_security_error_for_lifecycle(err_msg)
}

/// Drive the lifecycle into a terminal-failure state carrying the *real*
/// `FailureClass` classified from `err_msg`, then emit the snapshot.
///
/// Ordering contract (plan R1 — default-class clobber): `set_phase("error")`
/// transitions to `Terminated` and stamps the default `ProtocolViolation` via
/// `force_state`. We therefore call `set_failure_class(real_class)` AFTER the
/// phase transition so the authoritative class wins before the snapshot is
/// emitted (`snapshot()` prefers the explicitly stamped class).
fn set_failure_and_emit_lifecycle(
    stats: &RdpSessionStats,
    event_emitter: &DynEventEmitter,
    session_id: &str,
    err_msg: &str,
) {
    let class = classify_runner_failure(err_msg);
    stats.set_phase("error");
    stats.set_failure_class(class);
    emit_lifecycle_snapshot(event_emitter, stats, session_id);
}

/// Drive the lifecycle into the `reconnecting` state and stamp the given
/// failure class (network loss is `NetworkTransient`), then emit the snapshot.
///
/// The `Reconnecting` state carries no failure class of its own, so the class
/// is stamped independently of the phase projection.
fn set_reconnecting_and_emit_lifecycle(
    stats: &RdpSessionStats,
    event_emitter: &DynEventEmitter,
    session_id: &str,
    class: FailureClass,
) {
    stats.set_phase("reconnecting");
    stats.set_failure_class(class);
    emit_lifecycle_snapshot(event_emitter, stats, session_id);
}

fn merge_channel_summary(into: &mut ChannelSummary, add: ChannelSummary) {
    into.enabled_count = into.enabled_count.saturating_add(add.enabled_count);
    into.ready_count = into.ready_count.saturating_add(add.ready_count);
    into.failed_count = into.failed_count.saturating_add(add.failed_count);
}

fn redacted_load_balancing_log_message(
    session_id: &str,
    load_balancing_info: &str,
    use_routing_token: bool,
) -> Option<String> {
    if load_balancing_info.is_empty() {
        None
    } else {
        Some(format!(
            "RDP session {session_id}: load-balancing metadata present (routing_token={use_routing_token})"
        ))
    }
}

// ---- Deactivation-Reactivation Sequence handler ----

/// Drives a ConnectionActivationSequence to completion after receiving
/// DeactivateAll.  This re-runs the Capability Exchange and Connection
/// Finalization phases so the server can transition from the login screen
/// to the user desktop (MS-RDPBCGR section 1.3.1.3).
pub fn handle_reactivation<S: std::io::Read + std::io::Write>(
    mut cas: Box<crate::ironrdp::connector::connection_activation::ConnectionActivationSequence>,
    tls_framed: &mut Framed<S>,
    stats: &RdpSessionStats,
    preserved_channels: Option<crate::ironrdp_svc::StaticChannelSet>,
) -> Result<ConnectionResult, Box<dyn std::error::Error + Send + Sync>> {
    let mut buf = WriteBuf::new();

    log::info!("Driving deactivation-reactivation sequence");
    stats.set_phase("reactivating");

    loop {
        // Check if we have reached a terminal (Finalized) state
        if cas.state().is_terminal() {
            break;
        }

        let Some(pdu_hint) = cas.next_pdu_hint() else {
            break;
        };

        let pdu = tls_framed
            .read_by_hint(pdu_hint)
            .map_err(|e| format!("Reactivation read error: {e}"))?;

        stats
            .bytes_received
            .fetch_add(pdu.len() as u64, Ordering::Relaxed);

        buf.clear();
        let written = cas
            .step(&pdu, &mut buf)
            .map_err(|e| format!("Reactivation step error: {e}"))?;

        if let Some(response_len) = written.size() {
            let response = buf.filled()[..response_len].to_vec();
            tls_framed
                .write_all(&response)
                .map_err(|e| format!("Reactivation write error: {e}"))?;
            stats
                .bytes_sent
                .fetch_add(response_len as u64, Ordering::Relaxed);
        }
    }

    // Extract the finalized result
    match cas.connection_activation_state() {
        ConnectionActivationState::Finalized {
            io_channel_id,
            user_channel_id,
            desktop_size,
            enable_server_pointer,
            pointer_software_rendering,
            refresh_rectangle_support,
            suppress_output_support,
        } => {
            log::info!(
                "Reactivation complete: {}x{} (io={}, user={})",
                desktop_size.width,
                desktop_size.height,
                io_channel_id,
                user_channel_id,
            );
            Ok(ConnectionResult {
                io_channel_id,
                user_channel_id,
                static_channels: preserved_channels.unwrap_or_default(),
                desktop_size,
                enable_server_pointer,
                pointer_software_rendering,
                refresh_rectangle_support,
                suppress_output_support,
                connection_activation: *cas,
            })
        }
        other => Err(format!(
            "Reactivation did not reach Finalized state, got: {}",
            other.name()
        )
        .into()),
    }
}

// ---- Session loop exit reason ----

/// Why the active session loop stopped.  Used to decide whether to reconnect.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionLoopExit {
    /// User/system requested shutdown — session is done for good.
    Shutdown,
    /// Server closed the connection cleanly (EOF or Terminate PDU).
    ServerClosed,
    /// Network error (TCP dropped) — eligible for seamless reconnect.
    NetworkError(String),
    /// Unrecoverable protocol error.
    ProtocolError(String),
    /// Manual reconnect requested via RdpCommand::Reconnect.
    ReconnectRequested,
}

// ---- Established session state ----

/// State returned by `establish_rdp_connection` — everything needed
/// to run the active session loop.
#[allow(dead_code)]
struct EstablishedSession {
    tls_framed: Framed<RdpTlsStream>,
    active_stage: ActiveStage,
    image: DecodedImage,
    desktop_width: u16,
    desktop_height: u16,
    refresh_rectangle_support: bool,
    suppress_output_support: bool,
    desktop_scale_factor: u32,
    compositor: Option<Box<dyn FrameCompositor>>,
    active_render_backend: String,
    gfx_frame_rx: Option<crate::gfx::processor::GfxFrameReceiver>,
    clipboard_state: Option<SharedClipboardState>,
    /// Live AUDIN channel summary shared out of the `AudinDvcProcessor` before it
    /// was moved into DRDYNVC, letting the runner merge AUDIN's real
    /// ready/fault/enabled state into the lifecycle channel summary.
    audin_summary: Option<super::audin::SharedAudinSummary>,
    /// Live RDPGFX diagnostics shared out of the `GfxProcessor` before it was
    /// moved into DRDYNVC. Carries both the one-channel ready/fault summary
    /// (merged into the lifecycle channel summary) and the Tier-B GFX signals
    /// (codec/cap/surfaces/frames/acks/errors) ridden on the stats event.
    gfx_diagnostics: Option<crate::gfx::processor::SharedGfxDiagnostics>,
}

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
struct RdpOutputCapabilities {
    suppress_output_supported: bool,
    refresh_rectangle_supported: bool,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
enum RdpActivityProtocolStep {
    SuppressOutput,
    AllowDisplayUpdates,
    RefreshRectangle,
}

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
struct RdpActivityProtocolActions {
    suppress_output_sent: bool,
    allow_display_updates_sent: bool,
    refresh_rectangle_sent: bool,
}

impl RdpActivityProtocolActions {
    fn record(&mut self, step: RdpActivityProtocolStep) {
        match step {
            RdpActivityProtocolStep::SuppressOutput => self.suppress_output_sent = true,
            RdpActivityProtocolStep::AllowDisplayUpdates => {
                self.allow_display_updates_sent = true;
            }
            RdpActivityProtocolStep::RefreshRectangle => self.refresh_rectangle_sent = true,
        }
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
struct RdpActivityState {
    applied_generation: u64,
    desired_active: bool,
    output_active: bool,
}

impl Default for RdpActivityState {
    fn default() -> Self {
        Self {
            applied_generation: 0,
            desired_active: true,
            output_active: true,
        }
    }
}

impl RdpActivityState {
    #[cfg(test)]
    fn result(
        &self,
        session_id: &str,
        requested_generation: u64,
        capabilities: RdpOutputCapabilities,
        actions: RdpActivityProtocolActions,
        applied: bool,
    ) -> RdpSessionActivityResult {
        RdpSessionActivityResult {
            session_id: session_id.to_string(),
            requested_generation,
            applied_generation: self.applied_generation,
            active: self.output_active,
            applied,
            stale: !applied,
            suppress_output_supported: capabilities.suppress_output_supported,
            refresh_rectangle_supported: capabilities.refresh_rectangle_supported,
            suppress_output_sent: actions.suppress_output_sent,
            allow_display_updates_sent: actions.allow_display_updates_sent,
            refresh_rectangle_sent: actions.refresh_rectangle_sent,
        }
    }

    fn should_emit_output(
        &self,
        viewer_detached: bool,
        activity_control: &SharedRdpSessionActivityControl,
    ) -> bool {
        self.output_active && activity_control.output_enabled() && !viewer_detached
    }
}

fn activity_protocol_plan(
    active: bool,
    capabilities: RdpOutputCapabilities,
) -> Vec<RdpActivityProtocolStep> {
    let mut plan = Vec::with_capacity(2);
    if active {
        if capabilities.suppress_output_supported {
            plan.push(RdpActivityProtocolStep::AllowDisplayUpdates);
        }
        if capabilities.refresh_rectangle_supported {
            plan.push(RdpActivityProtocolStep::RefreshRectangle);
        }
    } else if capabilities.suppress_output_supported {
        plan.push(RdpActivityProtocolStep::SuppressOutput);
    }
    plan
}

fn apply_desired_activity_to_transport<SendStep>(
    state: &mut RdpActivityState,
    capabilities: RdpOutputCapabilities,
    mut send_step: SendStep,
) -> Result<RdpActivityProtocolActions, String>
where
    SendStep: FnMut(RdpActivityProtocolStep) -> Result<(), String>,
{
    // Gate local delivery before any protocol write. In particular, a failed
    // resume cannot leak stale output while the transport is recovering.
    state.output_active = false;
    let mut actions = RdpActivityProtocolActions::default();
    for step in activity_protocol_plan(state.desired_active, capabilities) {
        send_step(step)?;
        actions.record(step);
    }
    if state.desired_active {
        state.output_active = true;
    }
    Ok(actions)
}

#[cfg(test)]
fn apply_activity_request<SendStep>(
    session_id: &str,
    state: &mut RdpActivityState,
    capabilities: RdpOutputCapabilities,
    generation: u64,
    active: bool,
    send_step: SendStep,
) -> Result<RdpSessionActivityResult, String>
where
    SendStep: FnMut(RdpActivityProtocolStep) -> Result<(), String>,
{
    if generation <= state.applied_generation {
        return Ok(state.result(
            session_id,
            generation,
            capabilities,
            RdpActivityProtocolActions::default(),
            false,
        ));
    }

    state.applied_generation = generation;
    state.desired_active = active;
    let actions = apply_desired_activity_to_transport(state, capabilities, send_step)?;
    Ok(state.result(session_id, generation, capabilities, actions, true))
}

#[cfg(test)]
mod activity_tests {
    use super::*;

    fn all_capabilities() -> RdpOutputCapabilities {
        RdpOutputCapabilities {
            suppress_output_supported: true,
            refresh_rectangle_supported: true,
        }
    }

    #[test]
    fn stale_replacement_generation_corrects_above_native_generation() {
        let mut state = RdpActivityState::default();
        let mut emitted = Vec::new();

        let old_inactive = apply_activity_request(
            "session",
            &mut state,
            all_capabilities(),
            5,
            false,
            |step| {
                emitted.push(step);
                Ok(())
            },
        )
        .expect("old viewer activity should apply");
        assert!(!old_inactive.active);
        assert_eq!(emitted, vec![RdpActivityProtocolStep::SuppressOutput]);

        let stale_new_viewer =
            apply_activity_request("session", &mut state, all_capabilities(), 1, true, |step| {
                emitted.push(step);
                Ok(())
            })
            .expect("stale request should return authoritative state");
        assert!(stale_new_viewer.stale);
        assert_eq!(stale_new_viewer.applied_generation, 5);
        assert!(!stale_new_viewer.active);
        assert_eq!(emitted.len(), 1);

        let corrected = apply_activity_request(
            "session",
            &mut state,
            all_capabilities(),
            stale_new_viewer.applied_generation + 1,
            true,
            |step| {
                emitted.push(step);
                Ok(())
            },
        )
        .expect("one stale-correction retry should win");
        assert!(corrected.applied);
        assert!(corrected.active);
        assert_eq!(corrected.applied_generation, 6);
        assert_eq!(
            &emitted[1..],
            &[
                RdpActivityProtocolStep::AllowDisplayUpdates,
                RdpActivityProtocolStep::RefreshRectangle,
            ]
        );

        let late_old_viewer = apply_activity_request(
            "session",
            &mut state,
            all_capabilities(),
            5,
            false,
            |step| {
                emitted.push(step);
                Ok(())
            },
        )
        .expect("late old-viewer command should be ignored");
        assert!(late_old_viewer.stale);
        assert!(late_old_viewer.active);
        assert_eq!(late_old_viewer.applied_generation, 6);
        assert_eq!(emitted.len(), 3);
    }

    #[test]
    fn duplicate_and_equal_generations_emit_no_protocol_pdu() {
        let mut state = RdpActivityState::default();
        let mut emitted = Vec::new();
        apply_activity_request(
            "session",
            &mut state,
            all_capabilities(),
            9,
            false,
            |step| {
                emitted.push(step);
                Ok(())
            },
        )
        .expect("first generation should apply");

        for active in [false, true] {
            let result = apply_activity_request(
                "session",
                &mut state,
                all_capabilities(),
                9,
                active,
                |step| {
                    emitted.push(step);
                    Ok(())
                },
            )
            .expect("duplicate generation should be acknowledged as stale");
            assert!(result.stale);
        }
        assert_eq!(emitted, vec![RdpActivityProtocolStep::SuppressOutput]);
    }

    #[test]
    fn negotiated_capabilities_control_resume_order_and_result_flags() {
        assert_eq!(
            activity_protocol_plan(true, all_capabilities()),
            vec![
                RdpActivityProtocolStep::AllowDisplayUpdates,
                RdpActivityProtocolStep::RefreshRectangle,
            ]
        );
        assert_eq!(
            activity_protocol_plan(
                true,
                RdpOutputCapabilities {
                    suppress_output_supported: false,
                    refresh_rectangle_supported: true,
                }
            ),
            vec![RdpActivityProtocolStep::RefreshRectangle]
        );
        assert_eq!(
            activity_protocol_plan(
                true,
                RdpOutputCapabilities {
                    suppress_output_supported: true,
                    refresh_rectangle_supported: false,
                }
            ),
            vec![RdpActivityProtocolStep::AllowDisplayUpdates]
        );

        let mut state = RdpActivityState::default();
        let result = apply_activity_request(
            "session",
            &mut state,
            RdpOutputCapabilities::default(),
            1,
            false,
            |_| panic!("unsupported protocol actions must not be emitted"),
        )
        .expect("local suppression remains available without server support");
        assert!(result.applied);
        assert!(!result.active);
        assert!(!result.suppress_output_supported);
        assert!(!result.refresh_rectangle_supported);
        assert!(!result.suppress_output_sent);
    }

    #[test]
    fn protocol_write_failures_leave_output_gated_for_recovery() {
        let mut state = RdpActivityState::default();
        let inactive_error =
            apply_activity_request("session", &mut state, all_capabilities(), 2, false, |_| {
                Err("inactive write failed".to_string())
            })
            .expect_err("inactive protocol write should fail");
        assert!(inactive_error.contains("inactive write failed"));
        assert_eq!(state.applied_generation, 2);
        assert!(!state.desired_active);
        assert!(!state.output_active);

        let active_error =
            apply_activity_request("session", &mut state, all_capabilities(), 3, true, |_| {
                Err("active write failed".to_string())
            })
            .expect_err("active protocol write should fail");
        assert!(active_error.contains("active write failed"));
        assert_eq!(state.applied_generation, 3);
        assert!(state.desired_active);
        assert!(!state.output_active);
    }

    #[test]
    fn reconnect_reapplies_desired_state_without_resetting_generation() {
        let mut state = RdpActivityState::default();
        apply_activity_request("session", &mut state, all_capabilities(), 5, false, |_| {
            Ok(())
        })
        .expect("inactive state should apply");

        let mut inactive_reconnect_steps = Vec::new();
        apply_desired_activity_to_transport(&mut state, all_capabilities(), |step| {
            inactive_reconnect_steps.push(step);
            Ok(())
        })
        .expect("inactive state should reapply after reconnect");
        assert_eq!(
            inactive_reconnect_steps,
            vec![RdpActivityProtocolStep::SuppressOutput]
        );
        assert_eq!(state.applied_generation, 5);
        assert!(!state.output_active);

        apply_activity_request("session", &mut state, all_capabilities(), 6, true, |_| {
            Ok(())
        })
        .expect("active correction should apply");
        let mut active_reconnect_steps = Vec::new();
        apply_desired_activity_to_transport(&mut state, all_capabilities(), |step| {
            active_reconnect_steps.push(step);
            Ok(())
        })
        .expect("active state should reapply after reconnect");
        assert_eq!(
            active_reconnect_steps,
            vec![
                RdpActivityProtocolStep::AllowDisplayUpdates,
                RdpActivityProtocolStep::RefreshRectangle,
            ]
        );
        assert_eq!(state.applied_generation, 6);
        assert!(state.output_active);
    }

    #[test]
    fn inactive_request_after_attach_selection_still_blocks_snapshot_delivery() {
        let state = RdpActivityState::default();
        let activity_control = SharedRdpSessionActivityControl::default();
        assert!(state.should_emit_output(false, &activity_control));

        // Model the command-loop race precisely: AttachViewer has already been
        // selected, then the async command surface publishes inactive before
        // the attach branch decides whether to emit its full-frame snapshot.
        let request_control = Arc::clone(&activity_control);
        std::thread::spawn(move || {
            request_control
                .request("session", 1, false)
                .expect("inactive request");
        })
        .join()
        .expect("activity request thread");

        assert!(!state.should_emit_output(false, &activity_control));
    }

    #[test]
    fn activity_result_serializes_with_frontend_contract_keys() {
        let result = RdpActivityState::default().result(
            "session",
            7,
            all_capabilities(),
            RdpActivityProtocolActions {
                allow_display_updates_sent: true,
                refresh_rectangle_sent: true,
                ..Default::default()
            },
            true,
        );
        let wire = serde_json::to_value(result).expect("activity result should serialize");

        for key in [
            "sessionId",
            "requestedGeneration",
            "appliedGeneration",
            "active",
            "applied",
            "stale",
            "suppressOutputSupported",
            "refreshRectangleSupported",
            "suppressOutputSent",
            "allowDisplayUpdatesSent",
            "refreshRectangleSent",
        ] {
            assert!(wire.get(key).is_some(), "missing activity result key {key}");
        }
    }
}

// ---- Blocking RDP session runner ----

#[allow(clippy::too_many_arguments)]
pub fn run_rdp_session(
    session_id: String,
    host: String,
    port: u16,
    username: String,
    password: SecretString,
    domain: Option<String>,
    settings: ResolvedSettings,
    event_emitter: DynEventEmitter,
    mut cmd_rx: crate::rdp::wake_channel::WakeReceiver,
    stats: Arc<RdpSessionStats>,
    cached_tls_connector: Option<RdpTlsConfig>,
    cached_http_client: Option<Arc<reqwest::blocking::Client>>,
    frame_store: SharedFrameStoreState,
    frame_channel: DynFrameChannel,
    log_sink: LogSink,
    activity_control: SharedRdpSessionActivityControl,
) {
    // Log CPU SIMD capabilities once (first session only).
    static LOG_FEATURES: std::sync::Once = std::sync::Once::new();
    LOG_FEATURES.call_once(crate::h264::yuv_convert::log_cpu_features);

    let result = if settings.auto_detect {
        // -- Auto-detect negotiation: try different protocol combos --
        run_rdp_session_auto_detect(
            &session_id,
            &host,
            port,
            &username,
            password.expose_secret(),
            domain.as_deref(),
            &settings,
            &event_emitter,
            &mut cmd_rx,
            &stats,
            cached_tls_connector,
            cached_http_client,
            &frame_store,
            &frame_channel,
            &log_sink,
            &activity_control,
        )
    } else {
        run_rdp_session_inner(
            &session_id,
            &host,
            port,
            &username,
            password.expose_secret(),
            domain.as_deref(),
            &settings,
            &event_emitter,
            &mut cmd_rx,
            &stats,
            cached_tls_connector,
            cached_http_client,
            &frame_store,
            &frame_channel,
            &log_sink,
            &activity_control,
        )
    };

    // Clean up the shared framebuffer slot when the session ends
    frame_store.remove(&session_id);
    stats.alive.store(false, Ordering::Relaxed);

    match result {
        Ok(()) => {
            log::info!("RDP session {session_id} ended normally");
            set_phase_and_emit_lifecycle(&stats, &event_emitter, &session_id, "disconnected");
            // Only emit disconnected for clean exits -- errors already emitted their own status.
            let _ = event_emitter.emit_event(
                "rdp://status",
                serde_json::to_value(&RdpStatusEvent {
                    session_id,
                    status: "disconnected".to_string(),
                    message: "Session ended".to_string(),
                    desktop_width: None,
                    desktop_height: None,
                })
                .unwrap_or_default(),
            );
        }
        Err(e) => {
            let err_msg = format!("{e}");

            // Shutdown sentinel: the session was evicted or disconnected
            // before it could fully connect.  Treat this as a clean
            // disconnect rather than an error visible to the user.
            if err_msg.contains("session_shutdown") {
                log::info!("RDP session {session_id} was shut down before connecting");
                set_phase_and_emit_lifecycle(&stats, &event_emitter, &session_id, "disconnected");
                let _ = event_emitter.emit_event(
                    "rdp://status",
                    serde_json::to_value(&RdpStatusEvent {
                        session_id,
                        status: "disconnected".to_string(),
                        message: "Session cancelled".to_string(),
                        desktop_width: None,
                        desktop_height: None,
                    })
                    .unwrap_or_default(),
                );
                return;
            }

            log::error!("RDP session {session_id} error: {err_msg}");
            // Classify the terminal error and stamp the real FailureClass so the
            // diagnostics "Failure Class" row reflects auth/trust/network nuance
            // rather than the default ProtocolViolation. (plan §3 / R1)
            set_failure_and_emit_lifecycle(&stats, &event_emitter, &session_id, &err_msg);
            stats.set_last_error(&err_msg);
            let _ = event_emitter.emit_event(
                "rdp://status",
                serde_json::to_value(&RdpStatusEvent {
                    session_id,
                    status: "error".to_string(),
                    message: err_msg,
                    desktop_width: None,
                    desktop_height: None,
                })
                .unwrap_or_default(),
            );
        }
    }
}

/// Build a list of (enable_tls, enable_credssp, allow_hybrid_ex) combos to try
/// based on the negotiation strategy.
pub fn build_negotiation_combos(
    strategy: &str,
    base: &ResolvedSettings,
) -> Vec<(bool, bool, bool)> {
    match strategy {
        "nla-first" => vec![
            (true, true, base.allow_hybrid_ex),  // TLS + CredSSP (best)
            (true, true, !base.allow_hybrid_ex), // TLS + CredSSP (flip HYBRID_EX)
            (true, false, false),                // TLS only
            (false, false, false),               // Plain (no security)
        ],
        "tls-first" => vec![
            (true, false, false),                // TLS only
            (true, true, base.allow_hybrid_ex),  // TLS + CredSSP
            (true, true, !base.allow_hybrid_ex), // TLS + CredSSP (flip HYBRID_EX)
            (false, false, false),               // Plain
        ],
        "nla-only" => vec![
            (true, true, base.allow_hybrid_ex),
            (true, true, !base.allow_hybrid_ex),
        ],
        "tls-only" => vec![(true, false, false)],
        "plain-only" => vec![(false, false, false)],
        // "auto" -- try everything
        _ => vec![
            (true, true, false),   // TLS + CredSSP, no HYBRID_EX
            (true, true, true),    // TLS + CredSSP, with HYBRID_EX
            (true, false, false),  // TLS only
            (false, true, false),  // CredSSP without TLS
            (false, false, false), // Plain
        ],
    }
}

#[doc(hidden)]
pub fn effective_drive_redirections(settings: &ResolvedSettings) -> Vec<DriveRedirectionConfig> {
    if settings.drive_redirection_enabled {
        settings.drive_redirections.clone()
    } else {
        Vec::new()
    }
}

#[doc(hidden)]
pub fn should_register_rdpdr(settings: &ResolvedSettings) -> bool {
    (settings.drive_redirection_enabled && !settings.drive_redirections.is_empty())
        || settings.printers_enabled
        || settings.ports_enabled
        || settings.smart_cards_enabled
}

fn rdpdr_device_flags(settings: &ResolvedSettings) -> super::rdpdr::DeviceFlags {
    super::rdpdr::DeviceFlags {
        printers: settings.printers_enabled,
        ports: settings.ports_enabled,
        smart_cards: settings.smart_cards_enabled,
    }
}
/// Auto-detect negotiation: retry with different protocol combinations until
/// one works or all are exhausted.
///
/// **Phase 1** -- vary `(tls, credssp, hybrid_ex)` with the user's full Config.
/// **Phase 2** -- if Phase 1 failed at the BasicSettingsExchange (GCC/MCS)
///   stage, re-run the winning-protocol combo (or all combos) with a
///   *minimal* Config identical to the diagnostic probe.  The diagnostic
///   probe often succeeds because it strips load-balancing info, SSPI
///   restrictions, audio, autologon, etc.
#[allow(clippy::too_many_arguments)]
fn run_rdp_session_auto_detect(
    session_id: &str,
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    domain: Option<&str>,
    settings: &ResolvedSettings,
    event_emitter: &DynEventEmitter,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    stats: &Arc<RdpSessionStats>,
    cached_tls_connector: Option<RdpTlsConfig>,
    cached_http_client: Option<Arc<reqwest::blocking::Client>>,
    frame_store: &SharedFrameStoreState,
    frame_channel: &DynFrameChannel,
    log_sink: &LogSink,
    activity_control: &SharedRdpSessionActivityControl,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let combos = build_negotiation_combos(&settings.negotiation_strategy, settings);
    let max_attempts = (settings.max_retries as usize + 1).min(combos.len());

    log::info!(
        "RDP session {session_id}: auto-detect starting with {} combos (strategy={})",
        max_attempts,
        settings.negotiation_strategy
    );

    let mut last_error: Option<Box<dyn std::error::Error + Send + Sync>> = None;
    let mut had_basic_settings_failure = false;

    // -- Phase 1: vary protocol flags with user Config --

    for (i, (tls, credssp, hybrid_ex)) in combos.iter().take(max_attempts).enumerate() {
        log::info!(
            "RDP session {session_id}: auto-detect attempt {}/{} -> tls={} credssp={} hybrid_ex={}",
            i + 1,
            max_attempts,
            tls,
            credssp,
            hybrid_ex
        );

        let _ = event_emitter.emit_event(
            "rdp://status",
            serde_json::to_value(&RdpStatusEvent {
                session_id: session_id.to_string(),
                status: "negotiating".to_string(),
                message: format!(
                    "Auto-detect attempt {}/{}: TLS={} CredSSP={} HYBRID_EX={}",
                    i + 1,
                    max_attempts,
                    tls,
                    credssp,
                    hybrid_ex
                ),
                desktop_width: None,
                desktop_height: None,
            })
            .unwrap_or_default(),
        );

        let mut attempt_settings = ResolvedSettings {
            enable_tls: *tls,
            enable_credssp: *credssp,
            allow_hybrid_ex: *hybrid_ex,
            ..settings.clone()
        };
        if !credssp {
            attempt_settings.sspi_package_list = String::new();
        }

        let result = run_rdp_session_inner(
            session_id,
            host,
            port,
            username,
            password,
            domain,
            &attempt_settings,
            event_emitter,
            cmd_rx,
            stats,
            cached_tls_connector.clone(),
            cached_http_client.clone(),
            frame_store,
            frame_channel,
            log_sink,
            activity_control,
        );

        match result {
            Ok(()) => {
                log::info!(
                    "RDP session {session_id}: auto-detect succeeded on attempt {} (tls={} credssp={} hybrid_ex={})",
                    i + 1, tls, credssp, hybrid_ex
                );
                return Ok(());
            }
            Err(e) => {
                let err_str = format!("{e}");
                if err_str.contains("session_shutdown") {
                    log::info!("RDP session {session_id}: auto-detect aborting (session shutdown)");
                    return Err(e);
                }

                // Track whether any failure was at the BasicSettingsExchange
                // (GCC/MCS) stage -- this means the protocol itself was fine
                // but the Config fields upset the server.
                if err_str.contains("BasicSettingsExchange")
                    || err_str.contains("basic settings")
                    || err_str.contains("connect_finalize")
                {
                    had_basic_settings_failure = true;
                }

                log::warn!(
                    "RDP session {session_id}: auto-detect attempt {} failed: {e}",
                    i + 1
                );
                emit_log(
                    event_emitter,
                    log_sink,
                    "warn",
                    format!("Auto-detect attempt {} failed: {err_str}", i + 1),
                    session_id,
                );
                last_error = Some(e);

                if i + 1 < max_attempts {
                    std::thread::sleep(Duration::from_millis(settings.retry_delay_ms));
                }
            }
        }
    }

    // -- Phase 2: try minimal/fallback Config --
    if had_basic_settings_failure {
        log::info!(
            "RDP session {session_id}: auto-detect Phase 2 -- retrying with minimal Config \
             (BasicSettingsExchange failures detected in Phase 1)"
        );

        let fallback_combos = build_negotiation_combos(&settings.negotiation_strategy, settings);
        let fallback_max = (settings.max_retries as usize + 1).min(fallback_combos.len());
        let color_depths: &[u32] = &[32, 16];
        let total_fallback = fallback_max * color_depths.len();
        let mut attempt_num = 0usize;

        for (tls, credssp, hybrid_ex) in fallback_combos.iter().take(fallback_max) {
            for &depth in color_depths {
                attempt_num += 1;
                log::info!(
                    "RDP session {session_id}: auto-detect fallback {}/{} -> tls={} credssp={} hybrid_ex={} color={}bpp (minimal config)",
                    attempt_num, total_fallback, tls, credssp, hybrid_ex, depth
                );

                let _ = event_emitter.emit_event(
                    "rdp://status",
                    serde_json::to_value(&RdpStatusEvent {
                        session_id: session_id.to_string(),
                        status: "negotiating".to_string(),
                        message: format!(
                            "Auto-detect fallback {}/{}: TLS={} CredSSP={} HYBRID_EX={} color={}bpp (simplified)",
                            attempt_num, total_fallback, tls, credssp, hybrid_ex, depth
                        ),
                        desktop_width: None,
                        desktop_height: None,
                    }).unwrap_or_default(),
                );

                let mut fallback_settings = ResolvedSettings {
                    enable_tls: *tls,
                    enable_credssp: *credssp,
                    allow_hybrid_ex: *hybrid_ex,
                    width: 1024,
                    height: 768,
                    desktop_scale_factor: 100,
                    lossy_compression: false,
                    color_depth: depth,
                    load_balancing_info: String::new(),
                    use_routing_token: false,
                    autologon: false,
                    enable_audio_playback: false,
                    sspi_package_list: String::new(),
                    ..settings.clone()
                };
                if !credssp {
                    fallback_settings.sspi_package_list = String::new();
                }

                let result = run_rdp_session_inner(
                    session_id,
                    host,
                    port,
                    username,
                    password,
                    domain,
                    &fallback_settings,
                    event_emitter,
                    cmd_rx,
                    stats,
                    cached_tls_connector.clone(),
                    cached_http_client.clone(),
                    frame_store,
                    frame_channel,
                    log_sink,
                    activity_control,
                );

                match result {
                    Ok(()) => {
                        log::info!(
                            "RDP session {session_id}: auto-detect fallback succeeded on attempt {} \
                             (tls={} credssp={} hybrid_ex={} color={}bpp, minimal config).",
                            attempt_num, tls, credssp, hybrid_ex, depth
                        );
                        return Ok(());
                    }
                    Err(e) => {
                        let err_str = format!("{e}");
                        if err_str.contains("session_shutdown") {
                            log::info!(
                                "RDP session {session_id}: auto-detect fallback aborting (session shutdown)"
                            );
                            return Err(e);
                        }

                        log::warn!(
                            "RDP session {session_id}: auto-detect fallback {} failed: {e}",
                            attempt_num
                        );
                        last_error = Some(e);

                        if attempt_num < total_fallback {
                            std::thread::sleep(Duration::from_millis(settings.retry_delay_ms));
                        }
                    }
                }
            }
        }
    }

    Err(last_error.unwrap_or_else(|| {
        format!(
            "Auto-detect exhausted all {} negotiation strategies{}",
            max_attempts,
            if had_basic_settings_failure {
                " (including minimal-config fallback)"
            } else {
                ""
            }
        )
        .into()
    }))
}

// ---- Layer 1: Connection Establishment ----

/// Establish a fresh RDP connection: TCP → TLS → CredSSP/NLA → capability
/// exchange → active session state.  Returns an `EstablishedSession` ready
/// for the main PDU loop, or an error.
#[allow(clippy::too_many_arguments)]
fn establish_rdp_connection(
    session_id: &str,
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    domain: Option<&str>,
    settings: &ResolvedSettings,
    event_emitter: &DynEventEmitter,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    stats: &Arc<RdpSessionStats>,
    cached_tls_connector: Option<RdpTlsConfig>,
    cached_http_client: Option<Arc<reqwest::blocking::Client>>,
    frame_store: &SharedFrameStoreState,
    log_sink: &LogSink,
) -> Result<EstablishedSession, Box<dyn std::error::Error + Send + Sync>> {
    let target_identity = settings.resolved_target_identity(host, port)?;
    let conn_start = Instant::now();

    // -- 0. Pre-flight shutdown check --
    match preserve_at_transport_checkpoint(session_id, "before TCP", cmd_rx) {
        CheckpointStatus::Shutdown | CheckpointStatus::Disconnected => {
            log::info!("RDP session {session_id}: shutdown before connect (pre-flight)");
            return Err("session_shutdown: cancelled before connect".into());
        }
        CheckpointStatus::Continue => {}
    }

    // -- 1. TCP connect (with hostname DNS resolution support) --

    let addr = format!("{host}:{port}");
    log::info!("RDP session {session_id}: connecting to {addr}");
    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "tcp_connect");

    let _ = event_emitter.emit_event(
        "rdp://status",
        serde_json::to_value(&RdpStatusEvent {
            session_id: session_id.to_string(),
            status: "connecting".to_string(),
            message: format!("Connecting to {addr}..."),
            desktop_width: None,
            desktop_height: None,
        })
        .unwrap_or_default(),
    );

    // Resolve address -- supports both raw IPs and hostnames.
    let t_resolve = Instant::now();
    let socket_addr = addr
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for {addr}: {e}"))?
        .next()
        .ok_or_else(|| format!("DNS returned no addresses for {addr}"))?;
    let dns_ms = t_resolve.elapsed().as_millis();
    log::info!("RDP session {session_id}: DNS resolved in {dns_ms}ms -> {socket_addr}");

    let t_tcp = Instant::now();
    let tcp_stream = TcpStream::connect_timeout(&socket_addr, settings.tcp_connect_timeout)?;
    tcp_stream.set_nodelay(settings.tcp_nodelay)?;

    // TCP keep-alive
    if settings.tcp_keep_alive {
        use socket2::Socket;
        let sock = Socket::from(tcp_stream.try_clone()?);
        let ka = socket2::TcpKeepalive::new().with_time(settings.tcp_keep_alive_interval);
        let _ = sock.set_tcp_keepalive(&ka);
        std::mem::forget(sock);
    }

    // Configure socket buffer sizes
    {
        use socket2::Socket;
        let sock = Socket::from(tcp_stream.try_clone()?);
        let _ = sock.set_recv_buffer_size(settings.tcp_recv_buffer_size as usize);
        let _ = sock.set_send_buffer_size(settings.tcp_send_buffer_size as usize);
        std::mem::forget(sock);
    }
    let tcp_ms = t_tcp.elapsed().as_millis();
    log::info!("RDP session {session_id}: TCP connected in {tcp_ms}ms");

    // -- Shutdown check after TCP connect --
    match preserve_at_transport_checkpoint(session_id, "after TCP", cmd_rx) {
        CheckpointStatus::Shutdown | CheckpointStatus::Disconnected => {
            log::info!("RDP session {session_id}: shutdown after TCP connect");
            return Err("session_shutdown: cancelled after TCP connect".into());
        }
        CheckpointStatus::Continue => {}
    }

    let mut framed = Framed::new(tcp_stream);

    // -- 2. Build IronRDP connector config --

    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "initializing");

    let (actual_user, actual_domain): (String, Option<String>) = if domain.is_some() {
        (username.to_string(), domain.map(String::from))
    } else if let Some((d, u)) = username.split_once('\\') {
        (u.to_string(), Some(d.to_string()))
    } else if let Some((u, d)) = username.rsplit_once('@') {
        (u.to_string(), Some(d.to_string()))
    } else {
        (username.to_string(), None)
    };

    log::info!(
        "RDP session {session_id}: credentials resolved (domain_present={})",
        actual_domain.is_some()
    );

    let config = connector::Config {
        credentials: connector::Credentials::UsernamePassword {
            username: actual_user.clone(),
            password: password.to_string(),
        },
        domain: actual_domain,
        enable_tls: settings.enable_tls,
        enable_credssp: settings.enable_credssp,
        keyboard_type: settings.keyboard_type,
        keyboard_subtype: settings.keyboard_subtype,
        keyboard_functional_keys_count: settings.keyboard_functional_keys_count,
        keyboard_layout: settings.keyboard_layout,
        ime_file_name: settings.ime_file_name.clone(),
        dig_product_id: String::new(),
        desktop_size: connector::DesktopSize {
            width: settings.width,
            height: settings.height,
        },
        desktop_scale_factor: settings.desktop_scale_factor,
        bitmap: Some(connector::BitmapConfig {
            lossy_compression: settings.lossy_compression,
            color_depth: settings.color_depth,
            codecs: build_bitmap_codecs(settings),
        }),
        client_build: settings.client_build,
        client_name: settings.client_name.clone(),
        client_dir: String::from("C:\\Windows\\System32\\mstscax.dll"),
        platform: crate::ironrdp::pdu::rdp::capability_sets::MajorPlatformType::WINDOWS,
        hardware_id: None,
        request_data: {
            let lb = &settings.load_balancing_info;
            if !lb.is_empty() {
                if settings.use_routing_token {
                    Some(crate::ironrdp::pdu::nego::NegoRequestData::routing_token(
                        lb.clone(),
                    ))
                } else {
                    Some(crate::ironrdp::pdu::nego::NegoRequestData::cookie(
                        lb.clone(),
                    ))
                }
            } else if settings.use_vm_id && !settings.vm_id.is_empty() {
                Some(crate::ironrdp::pdu::nego::NegoRequestData::cookie(format!(
                    "vmconnect/{}",
                    settings.vm_id
                )))
            } else {
                None
            }
        },
        autologon: settings.autologon,
        enable_audio_playback: settings.enable_audio_playback,
        performance_flags: settings.performance_flags,
        license_cache: None,
        timezone_info: Default::default(),
        enable_server_pointer: settings.enable_server_pointer,
        pointer_software_rendering: settings.pointer_software_rendering,
        allow_hybrid_ex: settings.allow_hybrid_ex,
        sspi_package_list: {
            let explicit = &settings.sspi_package_list;
            if explicit.is_empty() {
                let mut excludes = Vec::new();
                if !settings.ntlm_enabled {
                    excludes.push("!ntlm");
                }
                if !settings.kerberos_enabled {
                    excludes.push("!kerberos");
                }
                if !settings.pku2u_enabled {
                    excludes.push("!pku2u");
                }
                if excludes.is_empty() {
                    None
                } else {
                    Some(excludes.join(","))
                }
            } else {
                Some(explicit.clone())
            }
        },
    };

    let server_socket_addr = std::net::SocketAddr::new(socket_addr.ip(), port);
    let mut connector = ClientConnector::new(config, server_socket_addr);

    let redirected_drives = effective_drive_redirections(settings);
    let has_rdpdr_devices = should_register_rdpdr(settings);
    let rdpdr_device_flags = rdpdr_device_flags(settings);

    // -- Register DRDYNVC dynamic virtual channels --
    #[cfg(feature = "rdp-multimon")]
    let explicit_monitor_layout = settings.explicit_monitor_layout.clone();

    let mut drdynvc = crate::ironrdp_dvc::DrdynvcClient::new().with_dynamic_channel(
        crate::ironrdp_displaycontrol::client::DisplayControlClient::new(
            #[cfg(feature = "rdp-multimon")]
            move |_| {
                Ok(build_display_control_messages(
                    explicit_monitor_layout.as_deref(),
                ))
            },
            #[cfg(not(feature = "rdp-multimon"))]
            |_| Ok(Vec::new()),
        ),
    );

    // GFX is a DVC moved into DRDYNVC (like AUDIN), so the runner cannot call a
    // method on the live processor. Clone the processor's shared diagnostics
    // handle BEFORE the move, so the active-session loop can read GFX's live
    // ready/fault state + the Tier-B GFX signals (codec/surfaces/frames/errors).
    let mut gfx_diagnostics: Option<crate::gfx::processor::SharedGfxDiagnostics> = None;
    let gfx_frame_rx = if settings.gfx_enabled {
        let (gfx_tx, gfx_rx) = crate::gfx::processor::bounded_gfx_frame_channel();
        let gfx_proc = crate::gfx::processor::GfxProcessor::new(
            settings.h264_decoder_preference,
            gfx_tx,
            settings.nal_passthrough,
        );
        gfx_diagnostics = Some(gfx_proc.shared_diagnostics());
        drdynvc = drdynvc.with_dynamic_channel(gfx_proc);
        Some(gfx_rx)
    } else {
        None
    };

    if has_rdpdr_devices {
        let rdpdr_dvc = super::rdpdr::RdpdrDvcProcessor::new(
            session_id.to_string(),
            event_emitter.clone(),
            redirected_drives.clone(),
            rdpdr_device_flags.clone(),
            settings.printer_output_mode,
        );
        drdynvc = drdynvc.with_dynamic_channel(rdpdr_dvc);
    }

    // Hold a clone of AUDIN's shared channel summary before the processor is
    // moved into DRDYNVC, so the active-session loop can read its live
    // ready/fault/enabled state (mirrors how `clipboard_state` is retained).
    let audin_summary: Option<super::audin::SharedAudinSummary> = if settings.enable_audio_recording
    {
        let audin = super::audin::AudinDvcProcessor::new(session_id.to_string(), true);
        let summary = audin.shared_summary();
        drdynvc = drdynvc.with_dynamic_channel(audin);
        Some(summary)
    } else {
        None
    };

    connector.attach_static_channel(drdynvc);
    log::info!(
        "RDP session {session_id}: DRDYNVC registered (display-control=true, gfx={}, rdpdr={}, audin={})",
        settings.gfx_enabled,
        has_rdpdr_devices,
        settings.enable_audio_recording,
    );

    // -- Register CLIPRDR Static Virtual Channel (clipboard redirection) --
    let clipboard_state: Option<SharedClipboardState> = if settings.clipboard_enabled {
        let clip_state = Arc::new(Mutex::new(clipboard::ClipboardState::new(
            settings.clipboard_direction,
        )));
        let backend = clipboard::AppCliprdrBackend::new(
            session_id.to_string(),
            event_emitter.clone(),
            clip_state.clone(),
        );
        let cliprdr = crate::ironrdp_cliprdr::CliprdrClient::new(Box::new(backend));
        connector.attach_static_channel(cliprdr);
        log::info!("RDP session {session_id}: CLIPRDR SVC registered (clipboard enabled)");
        Some(clip_state)
    } else {
        None
    };

    // -- Register RDPDR SVC (legacy static channel, for older servers) --
    if has_rdpdr_devices {
        let rdpdr_client = super::rdpdr::RdpdrClient::new(
            session_id.to_string(),
            event_emitter.clone(),
            redirected_drives.clone(),
            rdpdr_device_flags,
            settings.printer_output_mode,
        );
        connector.attach_static_channel(rdpdr_client);
        // Windows Server requires rdpsnd to complete format negotiation
        // before it sends the RDPDR Server Core Capability Request.
        connector.attach_static_channel(super::rdpdr::RdpsndClient::new(
            session_id.to_string(),
            event_emitter.clone(),
            settings.enable_audio_playback,
        ));
        log::info!(
            "RDP session {session_id}: RDPDR SVC registered ({} drives, printers={}, ports={}, smartcards={})",
            redirected_drives.len(),
            settings.printers_enabled,
            settings.ports_enabled,
            settings.smart_cards_enabled,
        );
        for (i, d) in redirected_drives.iter().enumerate() {
            log::info!(
                "RDP session {session_id}: drive[{i}] name='{}' path='{}' readOnly={} preferredLetter={:?}",
                d.name, d.path, d.read_only, d.preferred_letter,
            );
        }
    }

    // Log gateway / Hyper-V / negotiation settings
    if settings.gateway_enabled {
        log::info!(
            "RDP session {session_id}: gateway enabled -> {}:{}",
            settings.gateway_hostname,
            settings.gateway_port
        );
    }
    if settings.use_vm_id {
        log::info!(
            "RDP session {session_id}: Hyper-V VM ID mode -> vm_id={:?} enhanced={}",
            settings.vm_id,
            settings.enhanced_session_mode
        );
    }
    if settings.auto_detect {
        log::info!(
            "RDP session {session_id}: auto-detect negotiation -> strategy={} maxRetries={}",
            settings.negotiation_strategy,
            settings.max_retries
        );
    }
    if let Some(message) = redacted_load_balancing_log_message(
        session_id,
        &settings.load_balancing_info,
        settings.use_routing_token,
    ) {
        log::info!("{message}");
    }
    if !settings.use_credssp {
        log::info!("RDP session {session_id}: CredSSP globally DISABLED by user");
    }

    // -- 3. Connection begin (pre-TLS phase) --

    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "negotiating");
    log::info!("RDP session {session_id}: starting connection sequence");
    let t_negotiate = Instant::now();
    let should_upgrade = crate::ironrdp_blocking::connect_begin(&mut framed, &mut connector)
        .map_err(|e| format!("connect_begin failed: {e}"))?;
    let negotiate_ms = t_negotiate.elapsed().as_millis();
    log::info!("RDP session {session_id}: X.224/MCS negotiation took {negotiate_ms}ms");

    // -- 4. TLS upgrade --

    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "tls_handshake");
    log::info!("RDP session {session_id}: upgrading to TLS");
    let t_tls = Instant::now();

    let (tcp_stream, leftover) = framed.into_inner();
    let (mut tls_framed, server_public_key) =
        tls_upgrade_for_target(tcp_stream, &target_identity, leftover, cached_tls_connector)?;
    let tls_ms = t_tls.elapsed().as_millis();
    log::info!("RDP session {session_id}: TLS upgrade took {tls_ms}ms");
    log::info!(
        "RDP session {session_id}: server public key: {} bytes, first 16: {:02x?}",
        server_public_key.len(),
        &server_public_key[..server_public_key.len().min(16)]
    );

    // Extract and emit server certificate details (full X.509 info)
    {
        let (tls_stream, _) = tls_framed.get_inner();
        if let Some(details) = extract_cert_details(tls_stream) {
            let _ = event_emitter.emit_event(
                "rdp://cert-fingerprint",
                serde_json::to_value(serde_json::json!({
                    "session_id": session_id,
                    "fingerprint": details.fingerprint,
                    "host": target_identity.host,
                    "port": target_identity.port,
                    "subject": details.subject,
                    "issuer": details.issuer,
                    "valid_from": details.valid_from,
                    "valid_to": details.valid_to,
                    "serial": details.serial,
                    "signature_algorithm": details.signature_algorithm,
                    "san": details.san,
                    "pem": details.pem,
                }))
                .unwrap_or_default(),
            );
        } else if let Some(fp) = extract_cert_fingerprint(tls_stream) {
            // Fallback: emit fingerprint-only if full parsing failed
            let _ = event_emitter.emit_event(
                "rdp://cert-fingerprint",
                serde_json::to_value(serde_json::json!({
                    "session_id": session_id,
                    "fingerprint": fp,
                    "host": target_identity.host,
                    "port": target_identity.port,
                }))
                .unwrap_or_default(),
            );
        }
    }

    let upgraded = crate::ironrdp_blocking::mark_as_upgraded(should_upgrade, &mut connector);

    // -- Shutdown check before CredSSP/NLA --
    match preserve_at_transport_checkpoint(session_id, "before CredSSP", cmd_rx) {
        CheckpointStatus::Shutdown | CheckpointStatus::Disconnected => {
            log::info!("RDP session {session_id}: shutdown before CredSSP");
            return Err("session_shutdown: cancelled before CredSSP".into());
        }
        CheckpointStatus::Continue => {}
    }

    // -- 5. Finalize connection (CredSSP / NLA + remaining handshake) --

    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "credssp");
    log::info!("RDP session {session_id}: finalizing connection (CredSSP/NLA)");

    let _ = event_emitter.emit_event(
        "rdp://status",
        serde_json::to_value(&RdpStatusEvent {
            session_id: session_id.to_string(),
            status: "connecting".to_string(),
            message: "Authenticating...".to_string(),
            desktop_width: None,
            desktop_height: None,
        })
        .unwrap_or_default(),
    );

    let t_auth = Instant::now();

    let mut network_client = BlockingNetworkClient::new(
        cached_http_client,
        super::cert_trust::ServerCertValidationMode::from_value(&settings._server_cert_validation),
    );
    let server_name = target_identity.credssp_server_name();

    let connection_result: ConnectionResult = crate::ironrdp_blocking::connect_finalize(
        upgraded,
        connector,
        &mut tls_framed,
        &mut network_client,
        server_name,
        server_public_key,
        None,
    )
    .map_err(|e| {
        let mut msg = format!("connect_finalize failed: {e}");
        let mut source: Option<&dyn std::error::Error> = std::error::Error::source(&e);
        while let Some(cause) = source {
            msg.push_str(&format!(", caused by: {cause}"));
            source = std::error::Error::source(cause);
        }

        let fail_auth_ms = t_auth.elapsed().as_millis();
        msg.push_str(&format!(
            " [phase=BasicSettingsExchange, auth_elapsed={fail_auth_ms}ms, tcp={tcp_ms}ms, tls={tls_ms}ms, negotiate={negotiate_ms}ms]"
        ));

        if msg.contains("10054") || msg.contains("forcibly closed") {
            msg.push_str(
                ".  NOTE: the server closed the connection after NLA/CredSSP authentication. \
                 Common causes: (1) incorrect credentials or domain, \
                 (2) the user account lacks 'Allow log on through Remote Desktop Services' right, \
                 (3) the account is locked/disabled, \
                 (4) CredSSP Encryption Oracle Remediation policy ('Force Updated Clients') on the server, \
                 (5) RD licensing server misconfigured or license limit exceeded, \
                 (6) Group Policy blocking session (e.g. max sessions, user restrictions)."
            );
        }

        // sspi/NTLM "Got empty identity" -> the connection was started with no
        // username, so CredSSP can't build the auth token. The server then
        // rejects with InvalidToken. Most users hit this when they save a
        // connection without filling Username + Password and rely on the
        // server's logon screen — which only works without NLA.
        if msg.to_lowercase().contains("empty identity") {
            msg.push_str(
                ".  CredSSP/NLA needs a username and password to authenticate \
                 BEFORE the remote desktop's logon screen is reached, but no \
                 credentials were supplied for this connection. \
                 Fix: open the connection's editor and set Username + Password \
                 (use DOMAIN\\\\user or user@domain for domain accounts), or \
                 disable NLA (Security → 'Network Level Authentication') if \
                 the server allows classic-RDP logon at the desktop screen."
            );
        }
        emit_log(event_emitter, log_sink, "error", msg.clone(), session_id);
        msg
    })?;
    let auth_ms = t_auth.elapsed().as_millis();
    let total_ms = conn_start.elapsed().as_millis();
    log::info!(
        "RDP session {session_id}: authentication took {auth_ms}ms  \
         (total connect: {total_ms}ms  DNS:{dns_ms}ms TCP:{tcp_ms}ms \
         negotiate:{negotiate_ms}ms TLS:{tls_ms}ms auth:{auth_ms}ms)"
    );

    // Emit timing event to frontend for visibility
    let _ = event_emitter.emit_event(
        "rdp://timing",
        serde_json::to_value(serde_json::json!({
            "session_id": session_id,
            "dns_ms": dns_ms,
            "tcp_ms": tcp_ms,
            "negotiate_ms": negotiate_ms,
            "tls_ms": tls_ms,
            "auth_ms": auth_ms,
            "total_ms": total_ms,
        }))
        .unwrap_or_default(),
    );

    // -- 6. Enter active session --

    let desktop_width = connection_result.desktop_size.width;
    let desktop_height = connection_result.desktop_size.height;

    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "active");
    log::info!("RDP session {session_id}: connected! Desktop: {desktop_width}x{desktop_height}");

    let _ = event_emitter.emit_event(
        "rdp://status",
        serde_json::to_value(&RdpStatusEvent {
            session_id: session_id.to_string(),
            status: "connected".to_string(),
            message: format!("Connected ({desktop_width}x{desktop_height})"),
            desktop_width: Some(desktop_width),
            desktop_height: Some(desktop_height),
        })
        .unwrap_or_default(),
    );

    let image = DecodedImage::new(PixelFormat::RgbA32, desktop_width, desktop_height);

    // Save connection result fields before ActiveStage::new() consumes it.
    let cr_enable_server_pointer = connection_result.enable_server_pointer;
    let cr_pointer_software_rendering = connection_result.pointer_software_rendering;
    let cr_refresh_rectangle_support = connection_result.refresh_rectangle_support;
    let cr_suppress_output_support = connection_result.suppress_output_support;
    let cr_io_channel_id = connection_result.io_channel_id;
    let cr_user_channel_id = connection_result.user_channel_id;

    // Log registered channels with their IDs
    let channel_count = connection_result.static_channels.iter().count();
    log::info!(
        "RDP session {session_id}: {channel_count} static channels registered (io={cr_io_channel_id}, user={cr_user_channel_id})"
    );
    for (type_id, svc) in connection_result.static_channels.iter() {
        let cid = connection_result
            .static_channels
            .get_channel_id_by_type_id(type_id);
        log::info!(
            "RDP session {session_id}: SVC '{:?}' channel_id={:?}",
            svc.channel_name(),
            cid,
        );
    }

    log::info!(
        "RDP session {session_id}: pointer config — server: enable={}, software={} | requested: enable={}, software={}",
        cr_enable_server_pointer, cr_pointer_software_rendering,
        settings.enable_server_pointer, settings.pointer_software_rendering,
    );

    let mut active_stage = ActiveStage::new(connection_result);

    // Override pointer settings if the server negotiated different values
    // than what we requested.  This is critical for local cursor mode
    // where we need PointerBitmap events (requires software_rendering=false).
    if settings.enable_server_pointer != cr_enable_server_pointer
        || settings.pointer_software_rendering != cr_pointer_software_rendering
    {
        log::info!(
            "RDP session {session_id}: overriding server pointer config to match requested values"
        );
        active_stage.set_enable_server_pointer(settings.enable_server_pointer);
        let new_fp = crate::ironrdp::session::fast_path::ProcessorBuilder {
            io_channel_id: cr_io_channel_id,
            user_channel_id: cr_user_channel_id,
            enable_server_pointer: settings.enable_server_pointer,
            pointer_software_rendering: settings.pointer_software_rendering,
        }
        .build();
        active_stage.set_fastpath_processor(new_fp);
    }

    // Initialize the shared framebuffer slot for this session
    frame_store.init(session_id, desktop_width, desktop_height);

    // -- 6b. Create frame compositor (if requested) --
    let render_backend = RenderBackend::from_str(&settings.render_backend);
    let mut compositor: Option<Box<dyn FrameCompositor>> = None;
    let mut active_render_backend = "webview".to_string();

    if render_backend.is_composited() {
        match native_renderer::create_compositor(&render_backend, desktop_width, desktop_height) {
            Some((comp, backend_name)) => {
                log::info!(
                    "RDP session {session_id}: compositor '{backend_name}' created for {desktop_width}x{desktop_height}"
                );
                active_render_backend = backend_name;
                compositor = Some(comp);
            }
            None => {
                log::info!(
                    "RDP session {session_id}: no compositor needed (webview direct streaming)"
                );
            }
        }
    }

    // Notify the frontend which render backend is actually active
    let _ = event_emitter.emit_event(
        "rdp://render-backend",
        serde_json::to_value(serde_json::json!({
            "session_id": session_id,
            "backend": active_render_backend,
        }))
        .unwrap_or_default(),
    );

    Ok(EstablishedSession {
        tls_framed,
        active_stage,
        image,
        desktop_width,
        desktop_height,
        refresh_rectangle_support: cr_refresh_rectangle_support,
        suppress_output_support: cr_suppress_output_support,
        desktop_scale_factor: settings.desktop_scale_factor,
        compositor,
        active_render_backend,
        gfx_frame_rx,
        clipboard_state,
        audin_summary,
        gfx_diagnostics,
    })
}

fn established_output_capabilities(est: &EstablishedSession) -> RdpOutputCapabilities {
    RdpOutputCapabilities {
        suppress_output_supported: est.suppress_output_support,
        refresh_rectangle_supported: est.refresh_rectangle_support,
    }
}

fn full_desktop_rectangle(est: &EstablishedSession) -> Result<InclusiveRectangle, String> {
    if est.desktop_width == 0 || est.desktop_height == 0 {
        return Err("Cannot encode RDP activity PDU for an empty desktop".to_string());
    }
    Ok(InclusiveRectangle {
        left: 0,
        top: 0,
        right: est.desktop_width - 1,
        bottom: est.desktop_height - 1,
    })
}

fn send_activity_protocol_step(
    est: &mut EstablishedSession,
    stats: &RdpSessionStats,
    step: RdpActivityProtocolStep,
) -> Result<(), String> {
    let pdu = match step {
        RdpActivityProtocolStep::SuppressOutput => {
            ShareDataPdu::SuppressOutput(SuppressOutputPdu { desktop_rect: None })
        }
        RdpActivityProtocolStep::AllowDisplayUpdates => {
            ShareDataPdu::SuppressOutput(SuppressOutputPdu {
                desktop_rect: Some(full_desktop_rectangle(est)?),
            })
        }
        RdpActivityProtocolStep::RefreshRectangle => {
            ShareDataPdu::RefreshRectangle(RefreshRectanglePdu {
                areas_to_refresh: vec![full_desktop_rectangle(est)?],
            })
        }
    };

    let mut output = WriteBuf::new();
    let written = est
        .active_stage
        .encode_static(&mut output, pdu)
        .map_err(|error| format!("Failed to encode {step:?}: {error}"))?;
    let frame = output.filled();
    let data = frame
        .get(..written)
        .ok_or_else(|| format!("Encoded {step:?} length exceeded output buffer"))?;
    est.tls_framed
        .write_all(data)
        .map_err(|error| format!("Failed to write {step:?}: {error}"))?;
    stats
        .bytes_sent
        .fetch_add(data.len() as u64, Ordering::Relaxed);
    stats.pdus_sent.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

fn reconcile_shared_activity_to_session(
    state: &mut RdpActivityState,
    activity_control: &SharedRdpSessionActivityControl,
    est: &mut EstablishedSession,
    stats: &RdpSessionStats,
) -> Result<Option<RdpSessionActivitySnapshot>, String> {
    let capabilities = established_output_capabilities(est);
    activity_control.update_capabilities(
        capabilities.suppress_output_supported,
        capabilities.refresh_rectangle_supported,
    )?;
    let snapshot = activity_control.snapshot()?;
    if snapshot.applied_generation == 0 {
        state.applied_generation = 0;
        state.desired_active = true;
        state.output_active = true;
        return Ok(Some(snapshot));
    }

    activity_control.begin_transport_reconcile();
    state.applied_generation = snapshot.applied_generation;
    state.desired_active = snapshot.desired_active;
    let actions = apply_desired_activity_to_transport(state, capabilities, |step| {
        send_activity_protocol_step(est, stats, step)
    })?;
    let published = activity_control.complete_transport_apply(
        snapshot.applied_generation,
        snapshot.desired_active,
        actions.suppress_output_sent,
        actions.allow_display_updates_sent,
        actions.refresh_rectangle_sent,
    )?;
    if !published {
        // A newer shared revision arrived while protocol writes were in
        // flight. Its synchronous gate remains closed; the coalesced activity
        // wake will reconcile the latest snapshot on the next loop turn.
        state.output_active = false;
        return Ok(None);
    }
    activity_control.snapshot().map(Some)
}

fn send_live_full_frame(
    session_id: &str,
    est: &EstablishedSession,
    channel: &DynFrameChannel,
    frame_store: &SharedFrameStoreState,
    frame_accounting: &FrameDeliveryAccounting,
    pending_full_sync: &mut Vec<(u16, u16, u16, u16)>,
    sequence: &mut RgbaFrameSequence,
) -> Result<RgbaTileDeliveryProgress, String> {
    send_full_frame_via_channel(
        session_id,
        &est.image,
        est.desktop_width,
        est.desktop_height,
        channel,
        frame_store,
        frame_accounting,
        pending_full_sync,
        sequence,
    )
}

/// Maximum input events coalesced per loop iteration.
const INPUT_BACKLOG_LIMIT: usize = 512;

/// One piece of a command drain's input, in the order it must reach the wire.
enum QueuedInput<'a> {
    /// Ordinary events that fit one fast-path input PDU.
    Events(&'a [FastPathInputEvent]),
    /// One credential, typed as an uninterrupted run of its own PDUs.
    Credential(CredentialInputRequest),
}

/// Input accepted during one drain of the command queue, in arrival order.
#[derive(Default)]
struct DrainedInput {
    /// Ordinary events, coalesced up to `INPUT_BACKLOG_LIMIT`.
    events: Vec<FastPathInputEvent>,
    /// Each credential with the number of ordinary events accepted before it.
    credentials: Vec<(usize, CredentialInputRequest)>,
    dropped_events: u64,
}

impl DrainedInput {
    fn clear(&mut self) {
        self.events.clear();
        self.credentials.clear();
        self.dropped_events = 0;
    }

    fn blocks_clipboard_replacement(&self, command: &RdpCommand) -> bool {
        (!self.events.is_empty() || !self.credentials.is_empty())
            && matches!(
                command,
                RdpCommand::ClipboardCopy(_)
                    | RdpCommand::ClipboardPublish(_)
                    | RdpCommand::ClipboardCopyFiles(_)
            )
    }

    fn push_events(&mut self, events: Vec<FastPathInputEvent>) {
        if self.events.len() < INPUT_BACKLOG_LIMIT {
            self.events.extend(events);
        } else {
            self.dropped_events += events.len() as u64;
        }
    }

    /// A credential is typed whole or its sender is told otherwise, so the
    /// backlog limit never sheds it.
    fn push_credential(&mut self, request: CredentialInputRequest) {
        self.credentials.push((self.events.len(), request));
    }

    /// Everything accepted, in arrival order. Ordinary events come in runs
    /// that fit one PDU; a credential comes whole, between the events accepted
    /// before and after it. Credentials not taken are dropped unsent.
    fn in_arrival_order(&mut self) -> impl Iterator<Item = QueuedInput<'_>> {
        let events = self.events.as_slice();
        let mut credentials = self.credentials.drain(..).peekable();
        let mut sent = 0;
        std::iter::from_fn(move || {
            let run_end = credentials
                .peek()
                .map_or(events.len(), |(position, _)| *position);
            if sent < run_end {
                let run = &events[sent..run_end.min(sent + FASTPATH_INPUT_PDU_MAX_EVENTS)];
                sent += run.len();
                return Some(QueuedInput::Events(run));
            }
            credentials
                .next()
                .map(|(_, request)| QueuedInput::Credential(request))
        })
    }
}

/// Writes one input PDU and asks the transport to hand it on now. rustls
/// reports a failed socket write only on the next call, so without the flush
/// a dead connection would pass for delivered input. Back-pressure is not a
/// failure: the bytes stay queued in order.
fn write_and_flush(stream: &mut impl io::Write, pdu: &[u8]) -> io::Result<()> {
    stream.write_all(pdu)?;
    match stream.flush() {
        Err(error) if !is_timeout_error(&error) => Err(error),
        _ => Ok(()),
    }
}

#[derive(Default)]
struct FramePacer {
    interval: Option<Duration>,
    last_started: Option<Instant>,
}

/// Buffered bytes can be only a prefix of a PDU. Preserve them in Framed,
/// but require a socket event after WouldBlock before touching the stream.
struct PduReadiness {
    ready: bool,
}

impl PduReadiness {
    fn read_pdu<S: io::Read>(
        &mut self,
        framed: &mut Framed<S>,
    ) -> Option<io::Result<(crate::ironrdp::pdu::Action, bytes::BytesMut)>> {
        if !self.ready {
            return None;
        }
        let result = framed.read_pdu();
        if result.as_ref().is_err_and(is_timeout_error) {
            self.ready = false;
        }
        Some(result)
    }
}

impl FramePacer {
    fn delay(&self, now: Instant, continuing: bool) -> Duration {
        if continuing {
            return Duration::ZERO;
        }
        match (self.interval, self.last_started) {
            (Some(interval), Some(last)) => {
                interval.saturating_sub(now.saturating_duration_since(last))
            }
            _ => Duration::ZERO,
        }
    }

    fn record_progress(&mut self, now: Instant, sent: usize, continuing: bool) {
        if sent > 0 && !continuing {
            self.last_started = Some(now);
        }
    }
}

fn pending_frame_poll_timeout(
    base_timeout: Duration,
    payload_bytes: Option<usize>,
    channel: &DynFrameChannel,
    frame_delay: Duration,
) -> Duration {
    match payload_bytes {
        Some(0) => Duration::ZERO,
        Some(bytes) if channel.can_send_payload(bytes) => base_timeout.min(frame_delay),
        // Credit exhaustion waits on the ACK command's wake socket. It never
        // advances the frame timer or turns a due frame into a busy poll.
        _ => base_timeout,
    }
}

fn prepare_dirty_delivery(
    dirty_regions: &mut Vec<(u16, u16, u16, u16)>,
    dirty_delivery: &mut Vec<(u16, u16, u16, u16)>,
    dirty_delivery_started: &mut bool,
    pending_full_sync: &mut Vec<(u16, u16, u16, u16)>,
    width: u16,
    height: u16,
) {
    if dirty_delivery.is_empty() {
        promote_full_dirty_marker(dirty_regions, pending_full_sync, width, height);
        if pending_full_sync.is_empty() {
            std::mem::swap(dirty_regions, dirty_delivery);
        }
    }
    if !pending_full_sync.is_empty() {
        // A full framebuffer supersedes the current partial update. New dirty
        // updates remain separate until that full sequence has completed.
        dirty_delivery.clear();
        *dirty_delivery_started = false;
    }
}

fn dirty_delivery_payload_bytes(
    est: &EstablishedSession,
    rects: &[(u16, u16, u16, u16)],
    continuing: bool,
) -> usize {
    let packed_bytes = next_sequenced_rgba_payload_bytes(
        est.image.data().len(),
        est.desktop_width,
        est.desktop_height,
        rects,
    );
    let compositor_bytes = bounding_dirty_region(rects, est.desktop_width, est.desktop_height)
        .and_then(|(_, _, width, height)| checked_rect_payload_bytes(width, height));
    if est.compositor.is_some() && !continuing {
        if let Some(bytes) = compositor_bytes.filter(|bytes| *bytes <= packed_bytes) {
            return bytes;
        }
    }
    packed_bytes
}

fn promote_full_dirty_marker(
    dirty_regions: &mut Vec<(u16, u16, u16, u16)>,
    pending_full_sync: &mut Vec<(u16, u16, u16, u16)>,
    desktop_width: u16,
    desktop_height: u16,
) -> bool {
    if !pending_full_sync.is_empty() || dirty_regions.is_empty() {
        return false;
    }
    merge_dirty_regions(dirty_regions);
    if dirty_regions.as_slice() == [(0, 0, desktop_width, desktop_height)] {
        queue_full_desktop_sync(pending_full_sync, desktop_width, desktop_height);
        dirty_regions.clear();
        true
    } else {
        false
    }
}

fn flush_current_framebuffer_region(
    compositor: &mut dyn FrameCompositor,
    image_data: &[u8],
    desktop_width: u16,
    region: (u16, u16, u16, u16),
) -> Option<native_renderer::CompositorFrame> {
    let (x, y, width, height) = region;
    // Include gaps between dirty rectangles: direct deliveries can leave the
    // compositor shadow behind the authoritative decoded framebuffer.
    compositor.update_region(image_data, desktop_width, x, y, width, height);
    compositor.flush()
}

fn deliver_pending_dirty_regions(
    est: &mut EstablishedSession,
    dirty_regions: &mut Vec<(u16, u16, u16, u16)>,
    channel: &DynFrameChannel,
    accounting: &FrameDeliveryAccounting,
    sequence: &mut RgbaFrameSequence,
) -> Result<RgbaTileDeliveryProgress, String> {
    // A credit-limited delivery can leave a tile tail at the front of the
    // list. Keep that cursor in place through the existing sequence.
    if !sequence.is_started() {
        merge_dirty_regions(dirty_regions);
    }
    if dirty_regions.is_empty() {
        return Ok(RgbaTileDeliveryProgress {
            sent_tiles: 0,
            complete: true,
        });
    }

    // A compositor flush allocates its whole bounding rectangle. Use it only
    // when that allocation is no larger than the bounded packed payload.
    let compositor_payload_bytes =
        bounding_dirty_region(dirty_regions, est.desktop_width, est.desktop_height)
            .and_then(|(_, _, width, height)| checked_rect_payload_bytes(width, height));
    let compositor_eligible = !sequence.is_started()
        && est.compositor.is_some()
        && compositor_payload_bytes.is_some_and(|bytes| {
            bytes > 0
                && bytes == dirty_delivery_payload_bytes(est, dirty_regions, sequence.is_started())
        });

    if compositor_eligible {
        let bytes = compositor_payload_bytes.expect("eligible compositor payload has a size");
        if !channel.can_send_payload(bytes) {
            return Ok(RgbaTileDeliveryProgress {
                sent_tiles: 0,
                complete: false,
            });
        }

        let image_data = est.image.data();
        let desktop_width = est.desktop_width;
        let comp = est
            .compositor
            .as_mut()
            .expect("compositor eligibility checked above");
        // Refresh the gaps as well as the dirty rectangles. Other updates may
        // have used direct streaming and never reached the compositor shadow.
        let region = bounding_dirty_region(dirty_regions, est.desktop_width, est.desktop_height)
            .expect("eligible compositor has a bounding rectangle");
        let sent_tiles = if let Some(frame) =
            flush_current_framebuffer_region(comp.as_mut(), image_data, desktop_width, region)
        {
            push_compositor_frame_via_channel(frame, channel, accounting)?;
            1
        } else {
            0
        };
        dirty_regions.clear();
        return Ok(RgbaTileDeliveryProgress {
            sent_tiles,
            complete: true,
        });
    }

    push_sequenced_tiled_rects_via_channel(
        est.image.data(),
        est.desktop_width,
        est.desktop_height,
        dirty_regions,
        channel,
        FramePayloadKind::RgbaRects,
        accounting,
        sequence,
    )
}

struct PendingGfxDelivery {
    output: crate::gfx::processor::GfxOutput,
    next_rgba_row: u16,
    frame_recorded: bool,
    rgba_sequence: RgbaFrameSequence,
}

impl PendingGfxDelivery {
    fn new(output: crate::gfx::processor::GfxOutput) -> Self {
        Self {
            output,
            next_rgba_row: 0,
            frame_recorded: false,
            rgba_sequence: RgbaFrameSequence::default(),
        }
    }

    fn retained_bytes(&self) -> Option<usize> {
        match &self.output {
            crate::gfx::processor::GfxOutput::Rgba(frame) => frame.rgba.len().checked_add(8),
            crate::gfx::processor::GfxOutput::Nal(frame) => frame.payload_bytes(),
        }
    }

    fn next_payload_bytes(&self) -> Option<usize> {
        match &self.output {
            crate::gfx::processor::GfxOutput::Rgba(frame) => {
                if frame.width == 0 || frame.height == 0 || self.next_rgba_row >= frame.height {
                    return Some(0);
                }
                let row_bytes = usize::from(frame.width).checked_mul(4)?;
                let max_rows =
                    (MAX_RDP_RGBA_TILE_PAYLOAD_BYTES - 8 - RGBA_SEQUENCE_HEADER_BYTES) / row_bytes;
                let rows = usize::from(frame.height - self.next_rgba_row).min(max_rows);
                row_bytes
                    .checked_mul(rows)?
                    .checked_add(8 + RGBA_SEQUENCE_HEADER_BYTES)
            }
            crate::gfx::processor::GfxOutput::Nal(frame) => frame.payload_bytes(),
        }
    }

    fn is_nal(&self) -> bool {
        matches!(self.output, crate::gfx::processor::GfxOutput::Nal(_))
    }
}

fn stage_next_gfx_delivery(
    receiver: &crate::gfx::processor::GfxFrameReceiver,
    pending: &mut Option<PendingGfxDelivery>,
) -> bool {
    if pending.is_none() {
        if let Ok(output) = receiver.try_recv() {
            *pending = Some(PendingGfxDelivery::new(output));
        }
    }
    pending.is_some()
}

fn gfx_delivery_has_priority(
    pending_full_sync: &[(u16, u16, u16, u16)],
    dirty_started: bool,
    dirty_empty: bool,
    pending: Option<&PendingGfxDelivery>,
    prefer_gfx: bool,
    rgba_delay: Duration,
) -> bool {
    if dirty_started || pending_full_sync.first().is_some_and(|rect| rect.1 > 0) {
        return false;
    }
    pending.is_some_and(|pending| {
        // A presentation cap cannot hold up reference-bearing NAL units while
        // an RGBA frame waits for its next slot. Already-started RGBA tiles
        // remain contiguous, and otherwise ready output alternates fairly.
        (pending.is_nal() && !rgba_delay.is_zero())
            || (pending_full_sync.is_empty()
                && (pending.next_rgba_row > 0 || dirty_empty || prefer_gfx))
    })
}

// ---- Layer 2: Active Session Loop ----

/// Run the main PDU processing loop.  Returns a `SessionLoopExit` indicating
/// why the loop stopped (shutdown, server closed, network error, etc.).
#[allow(clippy::too_many_arguments)]
fn run_active_session_loop(
    session_id: &str,
    est: &mut EstablishedSession,
    settings: &ResolvedSettings,
    event_emitter: &DynEventEmitter,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    stats: &Arc<RdpSessionStats>,
    frame_store: &SharedFrameStoreState,
    frame_channel: &DynFrameChannel,
    log_sink: &LogSink,
    activity_state: &mut RdpActivityState,
    activity_control: &SharedRdpSessionActivityControl,
) -> SessionLoopExit {
    // Viewer channel management for session persistence.
    let mut viewer_detached = false;
    let mut attached_channel: Option<DynFrameChannel> = None;

    // ── Event-driven poller ─────────────────────────────────────────
    // Instead of blocking on read_pdu() with a timeout (which adds
    // latency to input), we set the socket to non-blocking and use
    // polling::Poller to wait on BOTH the TCP socket and the wake
    // pipe simultaneously.  The thread sleeps until either source
    // has data — zero timeout polling, sub-millisecond input latency.

    if let Err(error) =
        reconcile_shared_activity_to_session(activity_state, activity_control, est, stats)
    {
        log::warn!(
            "RDP session {session_id}: failed to restore activity state after transport change: {error}"
        );
        return SessionLoopExit::NetworkError(error);
    }

    // Switch to non-blocking I/O for the poller.
    set_nonblocking_on_framed(&est.tls_framed, true);

    let tcp_ref = tcp_stream_ref(&est.tls_framed);
    let mut poller =
        match crate::rdp::session_poller::SessionPoller::new(tcp_ref, &cmd_rx.wake_reader) {
            Ok(p) => {
                log::info!("RDP session {session_id}: event-driven poller active");
                Some(p)
            }
            Err(e) => {
                log::warn!(
                "RDP session {session_id}: poller creation failed ({e}), using timeout fallback"
            );
                set_nonblocking_on_framed(&est.tls_framed, false);
                set_read_timeout_on_framed(&est.tls_framed, Some(Duration::from_millis(2)));
                None
            }
        };

    let mut pending_desktop_resize = super::types::desktop_resize::PendingDesktopResize::default();
    let mut last_stats_emit = Instant::now();
    let stats_interval = settings.stats_interval;
    let max_consecutive_errors = settings.max_consecutive_errors;
    let full_frame_sync_interval = settings.full_frame_sync_interval;

    // Frame batching state
    let frame_batching = settings.frame_batching;
    let mut frame_pacer = FramePacer {
        interval: settings.frame_interval,
        last_started: None,
    };
    let mut dirty_regions: Vec<(u16, u16, u16, u16)> =
        Vec::with_capacity(MAX_PENDING_DIRTY_REGIONS);
    debug_assert_eq!(
        dirty_regions.capacity() * std::mem::size_of::<(u16, u16, u16, u16)>(),
        MAX_PENDING_DIRTY_REGION_METADATA_BYTES
    );
    // Full-desktop delivery has its own one-rectangle cursor so ordinary
    // updates cannot interleave with or restart a contiguous tile sequence.
    let mut pending_full_sync: Vec<(u16, u16, u16, u16)> = Vec::with_capacity(1);
    let mut full_sync_sequence = RgbaFrameSequence::default();
    // Freeze each delivery's rectangle metadata while it drains. Later
    // updates coalesce separately, so a busy server cannot indefinitely
    // extend a tile sequence and bypass an explicit cap.
    let mut dirty_delivery = Vec::with_capacity(MAX_PENDING_DIRTY_REGIONS);
    let mut dirty_delivery_started = false;
    let mut dirty_sequence = RgbaFrameSequence::default();

    // Per-session frame-delivery accounting (lock-free atomics, dropped with the
    // session — replaces the old process-global mutex-guarded map).
    let frame_accounting = FrameDeliveryAccounting::new();

    // Real backpressure / coalescing governor for the frame path. Every frame
    // that lands on a non-empty batch backlog is coalesced into the pending
    // batch instead of being sent on its own; the controller counts those and
    // tracks queue-depth-driven pressure. This is the same logic the
    // `frame_flow_control` tests assert (observe_queue_depth /
    // disposition_for_supersedable_frame / record_* / snapshot), now driven live.
    let mut frame_flow = FrameFlowController::new(FrameFlowBudget::default());

    // Reusable buffers
    let mut pending_input = DrainedInput::default();
    // Only the current GFX output leaves the producer mailbox. Its RGBA row
    // cursor survives credit waits; later outputs remain in the count/48 MiB
    // bounded mailbox until this one is fully delivered.
    let mut pending_gfx_delivery: Option<PendingGfxDelivery> = None;
    let mut gfx_refresh_needed = false;
    let mut last_gfx_refresh: Option<Instant> = None;
    let mut prefer_gfx = true;

    // Max time to sleep in the poller (for stats/keepalive timers).
    let poll_timeout = stats_interval.min(Duration::from_secs(5));
    // Initially probe both Framed leftovers and rustls' internal plaintext.
    // Only a socket readiness event permits another probe after WouldBlock.
    let mut pdu_readiness = PduReadiness { ready: true };
    let mut deferred_clipboard_command: Option<RdpCommand> = None;

    loop {
        // ── Phase 0: Wait for events ────────────────────────────
        prepare_dirty_delivery(
            &mut dirty_regions,
            &mut dirty_delivery,
            &mut dirty_delivery_started,
            &mut pending_full_sync,
            est.desktop_width,
            est.desktop_height,
        );
        // A final isolated PDU can produce a GFX output without another TCP
        if !dirty_delivery_started {
            dirty_sequence.reset();
        }
        // event. Stage it before choosing the wait deadline.
        if let Some(ref receiver) = est.gfx_frame_rx {
            stage_next_gfx_delivery(receiver, &mut pending_gfx_delivery);
        }

        if !pdu_readiness.ready && deferred_clipboard_command.is_none() {
            if let Some(ref mut p) = poller {
                // Event-driven: sleep until TCP data, wake signal, or timer.
                let mut wait_timeout =
                    poll_timeout.min(stats_interval.saturating_sub(last_stats_emit.elapsed()));
                if pending_desktop_resize.pending() {
                    wait_timeout = wait_timeout.min(Duration::from_millis(100));
                }
                if activity_state.should_emit_output(viewer_detached, activity_control) {
                    let channel = attached_channel.as_ref().unwrap_or(frame_channel);
                    let gfx_priority = gfx_delivery_has_priority(
                        &pending_full_sync,
                        dirty_delivery_started,
                        dirty_delivery.is_empty(),
                        pending_gfx_delivery.as_ref(),
                        prefer_gfx,
                        frame_pacer.delay(Instant::now(), false),
                    );
                    let continuing = pending_full_sync.first().is_some_and(|rect| rect.1 > 0)
                        || dirty_delivery_started;
                    let bytes = if gfx_priority {
                        None
                    } else if !pending_full_sync.is_empty() {
                        Some(next_sequenced_rgba_payload_bytes(
                            est.image.data().len(),
                            est.desktop_width,
                            est.desktop_height,
                            &pending_full_sync,
                        ))
                    } else if !dirty_delivery.is_empty() {
                        Some(dirty_delivery_payload_bytes(
                            est,
                            &dirty_delivery,
                            dirty_sequence.is_started(),
                        ))
                    } else {
                        None
                    };
                    wait_timeout = pending_frame_poll_timeout(
                        wait_timeout,
                        bytes,
                        channel,
                        frame_pacer.delay(Instant::now(), continuing),
                    );
                    if gfx_priority {
                        if let Some(ref pending) = pending_gfx_delivery {
                            let bytes = pending.next_payload_bytes();
                            let invalid = bytes
                                .is_none_or(|bytes| bytes > MAX_RDP_FRAME_PAYLOAD_BYTES)
                                || pending.retained_bytes().is_none_or(|bytes| {
                                    bytes > crate::gfx::processor::MAX_PENDING_GFX_FRAME_BYTES
                                });
                            wait_timeout = pending_frame_poll_timeout(
                                wait_timeout,
                                if invalid { Some(0) } else { bytes },
                                channel,
                                frame_pacer.delay(
                                    Instant::now(),
                                    pending.is_nal() || pending.next_rgba_row > 0,
                                ),
                            );
                        }
                    }
                }
                match p.wait(Some(wait_timeout)) {
                    Ok(result) => {
                        pdu_readiness.ready = result.tcp_ready;
                        if result.wake_ready {
                            cmd_rx.drain_wake();
                        }
                    }
                    Err(e) => {
                        log::warn!("RDP session {session_id}: poller error: {e}");
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            } else {
                pdu_readiness.ready = true;
            }
            // Fallback (poller=None): the socket has a 2ms read timeout
            // so read_pdu() below acts as the timer. No explicit wait.
        }
        // - Drain ALL pending commands (input coalescing) -
        pending_input.clear();
        let mut should_break = false;
        let mut should_reconnect = false;
        loop {
            let next = deferred_clipboard_command
                .take()
                .map_or_else(|| cmd_rx.try_recv(), Ok);
            if next
                .as_ref()
                .is_ok_and(|command| pending_input.blocks_clipboard_replacement(command))
            {
                deferred_clipboard_command = next.ok();
                break;
            }
            match next {
                Ok(RdpCommand::Shutdown) => {
                    log::info!("RDP session {session_id}: shutdown requested");
                    if let Ok(outputs) = est.active_stage.graceful_shutdown() {
                        for output in outputs {
                            if let ActiveStageOutput::ResponseFrame(data) = output {
                                stats
                                    .bytes_sent
                                    .fetch_add(data.len() as u64, Ordering::Relaxed);
                                let _ = est.tls_framed.write_all(&data);
                            }
                        }
                    }
                    should_break = true;
                    break;
                }
                Ok(RdpCommand::Input(events)) => pending_input.push_events(events),
                Ok(RdpCommand::CredentialInput(request)) => pending_input.push_credential(request),
                Ok(RdpCommand::SetDesktopSize { width, height }) => {
                    pending_desktop_resize.replace(
                        super::types::desktop_resize::DesktopResizeRequest::legacy(width, height),
                    );
                }
                Ok(RdpCommand::DesktopResize(request)) => pending_desktop_resize.replace(request),
                Ok(RdpCommand::AttachViewer(new_channel)) => {
                    log::info!("RDP session {session_id}: viewer attached (new frame channel)");
                    // Viewer ownership and output activity are independent. A
                    // viewer may attach while output remains suppressed; the
                    // resume path sends the live snapshot after protocol sync.
                    attached_channel = Some(new_channel);
                    viewer_detached = false;
                    let attach_activity = match reconcile_shared_activity_to_session(
                        activity_state,
                        activity_control,
                        est,
                        stats,
                    ) {
                        Ok(snapshot) => snapshot,
                        Err(error) => {
                            log::warn!(
                                "RDP session {session_id}: attach activity reconciliation failed; output remains gated: {error}"
                            );
                            return SessionLoopExit::NetworkError(error);
                        }
                    };
                    if attach_activity.is_some()
                        && activity_state.should_emit_output(viewer_detached, activity_control)
                    {
                        let active_channel = attached_channel
                            .as_ref()
                            .expect("attached channel was installed before snapshot delivery");
                        // A new viewer owns a distinct Channel and must receive
                        // its own sequence from row zero. Same-channel activity
                        // refreshes below preserve an existing unsent tail.
                        queue_full_desktop_sync(
                            &mut pending_full_sync,
                            est.desktop_width,
                            est.desktop_height,
                        );
                        full_sync_sequence.reset();
                        match send_live_full_frame(
                            session_id,
                            est,
                            active_channel,
                            frame_store,
                            &frame_accounting,
                            &mut pending_full_sync,
                            &mut full_sync_sequence,
                        ) {
                            Ok(progress) => frame_pacer.record_progress(
                                Instant::now(),
                                progress.sent_tiles,
                                false,
                            ),
                            Err(error) => log::warn!(
                                "RDP session {session_id}: reattach snapshot failed: {error}"
                            ),
                        }
                    }
                    // Force next frame delivery to do a full-frame sync
                    stats
                        .frame_count
                        .store(0, std::sync::atomic::Ordering::Relaxed);

                    // Emit "connected" status so the frontend knows the session is live
                    let _ = event_emitter.emit_event(
                        "rdp://status",
                        serde_json::to_value(&RdpStatusEvent {
                            session_id: session_id.to_string(),
                            status: "connected".to_string(),
                            message: format!(
                                "Reattached ({}x{})",
                                est.desktop_width, est.desktop_height
                            ),
                            desktop_width: Some(est.desktop_width),
                            desktop_height: Some(est.desktop_height),
                        })
                        .unwrap_or_default(),
                    );
                }
                Ok(RdpCommand::DetachViewer) => {
                    log::info!("RDP session {session_id}: viewer detached");
                    viewer_detached = true;
                }
                Ok(RdpCommand::ActivityChanged) => {
                    match reconcile_shared_activity_to_session(
                        activity_state,
                        activity_control,
                        est,
                        stats,
                    ) {
                        Ok(Some(snapshot)) => {
                            if snapshot.desired_active
                                && activity_control.output_enabled()
                                && !viewer_detached
                            {
                                let active_channel =
                                    attached_channel.as_ref().unwrap_or(frame_channel);
                                let continuing =
                                    pending_full_sync.first().is_some_and(|rect| rect.1 > 0);
                                match send_live_full_frame(
                                    session_id,
                                    est,
                                    active_channel,
                                    frame_store,
                                    &frame_accounting,
                                    &mut pending_full_sync,
                                    &mut full_sync_sequence,
                                ) {
                                    Ok(progress) => frame_pacer.record_progress(Instant::now(), progress.sent_tiles, continuing),
                                    Err(error) => log::warn!(
                                        "RDP session {session_id}: activity resume snapshot failed: {error}"
                                    ),
                                }
                                stats
                                    .frame_count
                                    .store(0, std::sync::atomic::Ordering::Relaxed);
                            }
                        }
                        Ok(None) => {}
                        Err(error) => {
                            log::warn!(
                                "RDP session {session_id}: activity transition failed; output remains gated: {error}"
                            );
                            return SessionLoopExit::NetworkError(error);
                        }
                    }
                }
                Ok(RdpCommand::Reconnect) => {
                    log::info!("RDP session {session_id}: manual reconnect requested");
                    should_reconnect = true;
                    break;
                }
                Ok(RdpCommand::SignOut) => {
                    log::info!("RDP session {session_id}: sign-out requested");
                    use crate::ironrdp::pdu::input::fast_path::KeyboardFlags;
                    let merged_inputs = &mut pending_input.events;
                    let win_press =
                        FastPathInputEvent::KeyboardEvent(KeyboardFlags::EXTENDED, 0x5B);
                    let r_press = FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), 0x13);
                    let r_release = FastPathInputEvent::KeyboardEvent(KeyboardFlags::RELEASE, 0x13);
                    let win_release = FastPathInputEvent::KeyboardEvent(
                        KeyboardFlags::RELEASE | KeyboardFlags::EXTENDED,
                        0x5B,
                    );
                    merged_inputs.extend([win_press, r_press, r_release, win_release]);
                    for ch in "logoff".encode_utf16() {
                        merged_inputs.push(FastPathInputEvent::UnicodeKeyboardEvent(
                            KeyboardFlags::empty(),
                            ch,
                        ));
                        merged_inputs.push(FastPathInputEvent::UnicodeKeyboardEvent(
                            KeyboardFlags::RELEASE,
                            ch,
                        ));
                    }
                    let enter_press =
                        FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), 0x1C);
                    let enter_release =
                        FastPathInputEvent::KeyboardEvent(KeyboardFlags::RELEASE, 0x1C);
                    merged_inputs.extend([enter_press, enter_release]);
                }
                Ok(RdpCommand::ForceReboot) => {
                    log::info!("RDP session {session_id}: force reboot requested");
                    use crate::ironrdp::pdu::input::fast_path::KeyboardFlags;
                    let merged_inputs = &mut pending_input.events;
                    let win_press =
                        FastPathInputEvent::KeyboardEvent(KeyboardFlags::EXTENDED, 0x5B);
                    let r_press = FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), 0x13);
                    let r_release = FastPathInputEvent::KeyboardEvent(KeyboardFlags::RELEASE, 0x13);
                    let win_release = FastPathInputEvent::KeyboardEvent(
                        KeyboardFlags::RELEASE | KeyboardFlags::EXTENDED,
                        0x5B,
                    );
                    merged_inputs.extend([win_press, r_press, r_release, win_release]);
                    for ch in "shutdown /r /t 0 /f".encode_utf16() {
                        merged_inputs.push(FastPathInputEvent::UnicodeKeyboardEvent(
                            KeyboardFlags::empty(),
                            ch,
                        ));
                        merged_inputs.push(FastPathInputEvent::UnicodeKeyboardEvent(
                            KeyboardFlags::RELEASE,
                            ch,
                        ));
                    }
                    let enter_press =
                        FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), 0x1C);
                    let enter_release =
                        FastPathInputEvent::KeyboardEvent(KeyboardFlags::RELEASE, 0x1C);
                    merged_inputs.extend([enter_press, enter_release]);
                }
                Ok(RdpCommand::ClipboardCopy(text)) => {
                    if let Some(state) = &est.clipboard_state {
                        if let Ok(mut state) = state.lock() {
                            state.stage_text(text);
                        }
                    }
                }
                Ok(RdpCommand::ClipboardPublish(request)) => {
                    if let Some(state) = &est.clipboard_state {
                        if let Ok(mut state) = state.lock() {
                            state.queue_publication(request);
                        }
                    } else {
                        request.fail(
                            "Clipboard channel was not negotiated. Reconnect to enable clipboard.",
                        );
                    }
                }
                Ok(RdpCommand::ClipboardPolicy {
                    enabled,
                    direction,
                    reply,
                }) => {
                    let result = if let Some(state) = &est.clipboard_state {
                        state.lock().map(|mut state| { let direction = direction.unwrap_or(state.direction); if state.reconnect_required && enabled && direction != super::settings::ClipboardDirection::Disabled { return Err("Clipboard response timed out. Reconnect to restore clipboard.".into()); } state.set_policy(enabled, direction); Ok(()) }).map_err(|_| "Clipboard state is unavailable.".to_string()).and_then(|result| result)
                    } else if !enabled
                        || direction == Some(super::settings::ClipboardDirection::Disabled)
                    {
                        Ok(())
                    } else {
                        Err(
                            "Clipboard channel was not negotiated. Reconnect to enable clipboard."
                                .into(),
                        )
                    };
                    let _ = reply.send(result);
                }
                Ok(RdpCommand::ClipboardPaste) => {
                    if let Some(state) = &est.clipboard_state {
                        if let Ok(mut state) = state.lock() {
                            state.request_remote_text();
                        }
                    }
                }
                Ok(RdpCommand::ClipboardCopyFiles(entries)) => {
                    if let Some(state) = &est.clipboard_state {
                        if let Ok(mut state) = state.lock() {
                            state.stage_files(
                                entries
                                    .into_iter()
                                    .map(|entry| clipboard::StagedFile {
                                        name: entry.name,
                                        size: entry.size,
                                        path: entry.path,
                                        is_directory: entry.is_directory,
                                    })
                                    .collect(),
                            );
                        }
                    }
                }
                Ok(RdpCommand::ToggleFeature { feature, enabled }) => {
                    log::info!("RDP session {session_id}: toggle '{feature}' = {enabled}");
                    match feature.as_str() {
                        "audio" => {
                            if let Some(snd) = est
                                .active_stage
                                .get_svc_processor_mut::<super::rdpdr::RdpsndClient>()
                            {
                                snd.set_enabled(enabled);
                            }
                        }
                        "clipboard" => {
                            if let Some(ref clip_state) = est.clipboard_state {
                                if let Ok(mut state) = clip_state.lock() {
                                    let direction = state.direction;
                                    state.set_policy(enabled, direction);
                                }
                            }
                        }
                        "audioInput" => {
                            // AUDIN is a DVC — no mutable accessor available at runtime.
                            // The setting controls registration at connect time.
                            log::info!("RDP session {session_id}: audioInput toggle requires reconnect to take effect");
                        }
                        _ => log::warn!(
                            "RDP session {session_id}: unknown feature toggle '{feature}'"
                        ),
                    }
                }
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    log::info!("RDP session {session_id}: command channel closed");
                    should_break = true;
                    break;
                }
            }
        }

        if should_break {
            return SessionLoopExit::Shutdown;
        }
        if should_reconnect {
            return SessionLoopExit::ReconnectRequested;
        }
        if pending_input.dropped_events > 0 {
            log::warn!(
                "RDP session {session_id}: dropped {} input events (backlog > {INPUT_BACKLOG_LIMIT})",
                pending_input.dropped_events
            );
        }

        if let Err(error) = pending_desktop_resize.advance(Instant::now(), |width, height| {
            use super::types::desktop_resize::ResizeWriteError;
            match est.active_stage.encode_resize(
                u32::from(width),
                u32::from(height),
                Some(est.desktop_scale_factor),
                None,
            ) {
                Some(Ok(data)) => {
                    stats
                        .bytes_sent
                        .fetch_add(data.len() as u64, Ordering::Relaxed);
                    stats.pdus_sent.fetch_add(1, Ordering::Relaxed);
                    if let Err(e) = est.tls_framed.write_all(&data) {
                        let msg = format!("Write failed: {e}");
                        emit_log(
                            event_emitter,
                            log_sink,
                            "warn",
                            format!("Network error (will reconnect): {msg}"),
                            session_id,
                        );
                        return Some(Err(ResizeWriteError::Transport(msg)));
                    }
                    Some(Ok(()))
                }
                Some(Err(e)) => {
                    log::warn!("RDP session {session_id}: display resize encode failed: {e}");
                    Some(Err(ResizeWriteError::Encode))
                }
                None => None,
            }
        }) {
            return SessionLoopExit::NetworkError(error);
        }

        // Send the drained input in arrival order. A fast-path input PDU holds
        // at most 255 events, so a longer run goes out as consecutive PDUs.
        for input in pending_input.in_arrival_order() {
            let events = match input {
                QueuedInput::Events(events) => events,
                QueuedInput::Credential(request) => {
                    let written = request.write(|pdu| {
                        stats
                            .bytes_sent
                            .fetch_add(pdu.len() as u64, Ordering::Relaxed);
                        stats.pdus_sent.fetch_add(1, Ordering::Relaxed);
                        write_and_flush(est.tls_framed.get_inner_mut().0, pdu)
                    });
                    match written {
                        CredentialInputWrite::Complete { events } => {
                            stats.record_input_sent_batch(events as u64);
                        }
                        CredentialInputWrite::Withdrawn => {
                            log::info!(
                                "RDP session {session_id}: credential input was withdrawn before it was typed"
                            );
                        }
                        CredentialInputWrite::Unencodable => {
                            log::warn!(
                                "RDP {session_id}: credential input stopped: a PDU could not be encoded"
                            );
                            emit_log(
                                event_emitter,
                                log_sink,
                                "warn",
                                "Credential input stopped: a PDU could not be encoded".to_string(),
                                session_id,
                            );
                        }
                        CredentialInputWrite::TransportFailed(error) => {
                            let msg = format!("Write failed: {error}");
                            emit_log(
                                event_emitter,
                                log_sink,
                                "warn",
                                format!("Network error (will reconnect): {msg}"),
                                session_id,
                            );
                            return SessionLoopExit::NetworkError(msg);
                        }
                    }
                    continue;
                }
            };
            // Single batch update — avoids N separate Instant::now() calls.
            stats.record_input_sent_batch(events.len() as u64);
            match est
                .active_stage
                .process_fastpath_input(&mut est.image, events)
            {
                Ok(outputs) => {
                    if activity_state.should_emit_output(viewer_detached, activity_control) {
                        if let Err(e) = process_outputs(
                            session_id,
                            &outputs,
                            &mut est.tls_framed,
                            &est.image,
                            est.desktop_width,
                            est.desktop_height,
                            event_emitter,
                            stats,
                            full_frame_sync_interval,
                            frame_store,
                            &mut pending_full_sync,
                            &mut dirty_regions,
                        ) {
                            let err_str = format!("{e}");
                            if is_network_error_str(&err_str) {
                                emit_log(
                                    event_emitter,
                                    log_sink,
                                    "warn",
                                    format!("Network error (will reconnect): {err_str}"),
                                    session_id,
                                );
                                return SessionLoopExit::NetworkError(err_str);
                            }
                            emit_log(
                                event_emitter,
                                log_sink,
                                "error",
                                format!("Output processing error: {err_str}"),
                                session_id,
                            );
                            return SessionLoopExit::ProtocolError(err_str);
                        }
                    } else {
                        // ResponseFrames still flow while the viewer is detached
                        // or local output is activity-gated.
                        for output in &outputs {
                            if let ActiveStageOutput::ResponseFrame(data) = output {
                                stats
                                    .bytes_sent
                                    .fetch_add(data.len() as u64, Ordering::Relaxed);
                                stats.pdus_sent.fetch_add(1, Ordering::Relaxed);
                                if let Err(e) = est.tls_framed.write_all(data) {
                                    let msg = format!("Write failed: {e}");
                                    emit_log(
                                        event_emitter,
                                        log_sink,
                                        "warn",
                                        format!("Network error (will reconnect): {msg}"),
                                        session_id,
                                    );
                                    return SessionLoopExit::NetworkError(msg);
                                }
                            }
                        }
                    }
                }
                Err(e) => {
                    log::warn!("RDP {session_id}: input processing error: {e}");
                    emit_log(
                        event_emitter,
                        log_sink,
                        "warn",
                        format!("Input processing error: {e}"),
                        session_id,
                    );
                }
            }
        }

        // - Emit periodic stats -
        if last_stats_emit.elapsed() >= stats_interval {
            // Per-session accounting is channel-agnostic, so read it directly
            // (no need to resolve the active viewer channel here).
            let delivery_snapshot = frame_accounting.snapshot();
            let flow_snapshot = frame_flow.snapshot();
            // Preserve the render latency the frontend reported via
            // `rdp_report_frame_telemetry` — it is the one field the backend
            // does not measure — while the backend owns the pipeline counters.
            let average_render_ms = stats.frame_flow_summary().average_render_ms;
            stats.set_frame_flow_summary(FrameFlowSummary {
                queued_frames: dirty_regions
                    .len()
                    .saturating_add(dirty_delivery.len())
                    .saturating_add(if pending_full_sync.is_empty() { 0 } else { 1 })
                    .saturating_add(if pending_gfx_delivery.is_some() { 1 } else { 0 })
                    .min(u16::MAX as usize) as u16,
                delivered_frames: delivery_snapshot.delivered_frames,
                dropped_frames: delivery_snapshot.failed_frames,
                coalesced_frames: flow_snapshot.coalesced_frames,
                average_render_ms,
            });

            let mut channel_summary = ChannelSummary::default();
            // CLIPRDR: merge the live clipboard channel state (enabled/ready/fault)
            // instead of hardcoding ready, mirroring the RDPDR/RDPSND merge below.
            if let Some(ref clip_state) = est.clipboard_state {
                if let Ok(state) = clip_state.lock() {
                    merge_channel_summary(&mut channel_summary, state.channel_summary());
                }
            }
            if let Some(rdpdr) = est
                .active_stage
                .get_svc_processor_mut::<super::rdpdr::RdpdrClient>()
            {
                merge_channel_summary(&mut channel_summary, rdpdr.channel_summary());
            }
            if let Some(rdpsnd) = est
                .active_stage
                .get_svc_processor_mut::<super::rdpdr::RdpsndClient>()
            {
                merge_channel_summary(&mut channel_summary, rdpsnd.channel_summary());
            }
            // AUDIN: the DVC processor is owned by DRDYNVC inside the active stage
            // and is not directly retrievable here, but it publishes its live
            // channel state into the runner-held shared summary handle on every
            // transition. Merge that LIVE ready/fault/enabled state, mirroring the
            // CLIPRDR/RDPDR/RDPSND merges above.
            if let Some(ref audin_summary) = est.audin_summary {
                if let Ok(summary) = audin_summary.lock() {
                    merge_channel_summary(&mut channel_summary, summary.clone());
                }
            }
            // RDPGFX: the graphics-pipeline DVC is moved into DRDYNVC and publishes
            // its live channel state + GFX-specific signals into the runner-held
            // shared handle on every transition. Merge its one-channel ready/fault
            // into the channel summary (Tier A, mirrors the AUDIN merge above) and
            // stash the Tier-B snapshot onto the stats event for the panel's
            // dedicated Graphics row.
            if let Some(ref gfx_diagnostics) = est.gfx_diagnostics {
                if let Ok(gfx) = gfx_diagnostics.lock() {
                    merge_channel_summary(&mut channel_summary, gfx.summary.clone());
                    stats.set_gfx_diagnostics(Some(gfx.clone()));
                }
            }
            stats.set_channel_summary(channel_summary);

            let stats_event = stats.to_event(session_id);
            if let Some(lifecycle) = stats_event.lifecycle.clone() {
                let _ = event_emitter.emit_event(
                    "rdp://lifecycle",
                    serde_json::to_value(lifecycle).unwrap_or_default(),
                );
            }
            let _ = event_emitter.emit_event(
                "rdp://stats",
                serde_json::to_value(stats_event).unwrap_or_default(),
            );
            last_stats_emit = Instant::now();

            // -- RDP-level keepalive guard --
            //
            // Dual-timestamp model: only send a keepalive when BOTH
            // received-data and sent-input have been idle for the threshold.
            // Minimum interval between keepalives is 5 seconds.
            //
            // Piggy-backs on the stats interval (~1s) so we don't need
            // a separate timer.
            let keepalive_idle = Duration::from_secs(10);
            let keepalive_min_interval = Duration::from_secs(5);
            if stats.should_send_keepalive(keepalive_idle, keepalive_min_interval) {
                // Send a zero-length FastPath input frame as a keepalive
                // (the server treats any valid PDU as proof of life).
                if let Ok(outputs) = est.active_stage.process_fastpath_input(&mut est.image, &[]) {
                    for output in &outputs {
                        if let ActiveStageOutput::ResponseFrame(data) = output {
                            let _ = est.tls_framed.write_all(data);
                        }
                    }
                }
                stats.record_keepalive_sent();
                log::trace!("RDP session {session_id}: keepalive sent");
            }
        }

        // - Resume pending full-sync/dirty delivery -
        // Full-desktop tiles are always drained first and never interleaved
        // with ordinary updates, allowing the frontend to recognize one
        // contiguous top-to-bottom refresh sequence.
        prepare_dirty_delivery(
            &mut dirty_regions,
            &mut dirty_delivery,
            &mut dirty_delivery_started,
            &mut pending_full_sync,
            est.desktop_width,
            est.desktop_height,
        );
        let rgba_continuing =
            pending_full_sync.first().is_some_and(|rect| rect.1 > 0) || dirty_delivery_started;
        if !dirty_delivery_started {
            dirty_sequence.reset();
        }
        let gfx_priority = gfx_delivery_has_priority(
            &pending_full_sync,
            dirty_delivery_started,
            dirty_delivery.is_empty(),
            pending_gfx_delivery.as_ref(),
            prefer_gfx,
            frame_pacer.delay(Instant::now(), false),
        );
        if (!pending_full_sync.is_empty() || !dirty_delivery.is_empty())
            && !gfx_priority
            && frame_pacer.delay(Instant::now(), rgba_continuing).is_zero()
        {
            if activity_state.should_emit_output(viewer_detached, activity_control) {
                let active_ch = attached_channel.as_ref().unwrap_or(frame_channel);
                let delivering_full = !pending_full_sync.is_empty();
                let delivery_result = if delivering_full {
                    // A newer full refresh supersedes any partially delivered
                    // decoded GFX output. Never resume its stale tail after the
                    // top-to-bottom snapshot completes.
                    // Raw NALs must still reach the decoder in order: a bitmap
                    // refresh does not replace their reference pictures.
                    if pending_gfx_delivery
                        .as_ref()
                        .is_some_and(|pending| !pending.is_nal())
                    {
                        pending_gfx_delivery = None;
                        let _ = active_ch.record_delivery_drop(1, false);
                        frame_flow.record_dropped();
                    }
                    push_sequenced_tiled_rects_via_channel(
                        est.image.data(),
                        est.desktop_width,
                        est.desktop_height,
                        &mut pending_full_sync,
                        active_ch,
                        FramePayloadKind::FullFrame,
                        &frame_accounting,
                        &mut full_sync_sequence,
                    )
                } else {
                    deliver_pending_dirty_regions(
                        est,
                        &mut dirty_delivery,
                        active_ch,
                        &frame_accounting,
                        &mut dirty_sequence,
                    )
                };
                match delivery_result {
                    Ok(progress) => {
                        frame_pacer.record_progress(
                            Instant::now(),
                            progress.sent_tiles,
                            rgba_continuing,
                        );
                        if progress.sent_tiles > 0 {
                            prefer_gfx = true;
                        }
                        if !delivering_full {
                            dirty_delivery_started = !progress.complete
                                && (dirty_delivery_started || progress.sent_tiles > 0);
                        }
                        if progress.complete {
                            frame_flow.record_delivered();
                        } else {
                            frame_flow.record_coalesced();
                        }
                    }
                    Err(error) => {
                        log::debug!(
                            "RDP session {session_id}: bounded frame delivery deferred: {error}"
                        );
                        frame_flow.record_coalesced();
                    }
                }
            } else {
                pending_full_sync.clear();
                full_sync_sequence.reset();
                dirty_regions.clear();
                dirty_delivery.clear();
                dirty_delivery_started = false;
                dirty_sequence.reset();
            }
        }

        // - Deliver one current GFX output (H.264 via RDPGFX DVC) -
        //
        // Never drain the whole mailbox ahead of transport credit. The current
        // RGBA output retains a row cursor and later outputs stay in the
        // count/48 MiB bounded producer mailbox until it completes.
        if let Some(ref gfx_rx) = est.gfx_frame_rx {
            let mailbox_pressure = gfx_rx.take_pressure();
            if mailbox_pressure.dropped_frames > 0 {
                let active_ch = attached_channel.as_ref().unwrap_or(frame_channel);
                let _ = active_ch.record_delivery_drop(
                    mailbox_pressure.dropped_frames,
                    mailbox_pressure.nal_chain_broken,
                );
                frame_flow.record_dropped();
                // GFX surfaces do not live in the classic est.image buffer.
                // Replaying that buffer here would paint stale/black pixels.
                gfx_refresh_needed = true;
            }

            if !activity_state.should_emit_output(viewer_detached, activity_control) {
                pending_gfx_delivery = None;
                while gfx_rx.try_recv().is_ok() {}
            } else if stage_next_gfx_delivery(gfx_rx, &mut pending_gfx_delivery)
                && gfx_delivery_has_priority(
                    &pending_full_sync,
                    dirty_delivery_started,
                    dirty_delivery.is_empty(),
                    pending_gfx_delivery.as_ref(),
                    prefer_gfx,
                    frame_pacer.delay(Instant::now(), false),
                )
            {
                let active_ch = attached_channel.as_ref().unwrap_or(frame_channel);
                let mut completed = false;
                let mut failed_nal_chain = false;
                let mut failed_rgba = false;

                if let Some(pending) = pending_gfx_delivery.as_mut() {
                    let retained_bytes = pending.retained_bytes();
                    let next_payload_bytes = pending.next_payload_bytes();
                    let retained_fits = retained_bytes.is_some_and(|bytes| {
                        bytes <= crate::gfx::processor::MAX_PENDING_GFX_FRAME_BYTES
                    });
                    let payload_fits = next_payload_bytes
                        .is_some_and(|bytes| bytes <= MAX_RDP_FRAME_PAYLOAD_BYTES);

                    if !retained_fits || !payload_fits {
                        failed_nal_chain = pending.is_nal();
                        failed_rgba = !failed_nal_chain;
                        completed = true;
                    } else if let Some(bytes) = next_payload_bytes {
                        if bytes == 0 {
                            completed = true;
                        } else if active_ch.can_send_payload(bytes)
                            && frame_pacer
                                .delay(
                                    Instant::now(),
                                    pending.is_nal() || pending.next_rgba_row > 0,
                                )
                                .is_zero()
                        {
                            if !pending.frame_recorded {
                                stats.record_frame();
                                pending.frame_recorded = true;
                            }
                            let continuing = pending.is_nal() || pending.next_rgba_row > 0;
                            let result = match &mut pending.output {
                                crate::gfx::processor::GfxOutput::Rgba(frame) => {
                                    push_sequenced_tiled_local_rgba_via_channel(
                                        &frame.rgba,
                                        frame.width,
                                        frame.height,
                                        frame.screen_x,
                                        frame.screen_y,
                                        &mut pending.next_rgba_row,
                                        active_ch,
                                        &frame_accounting,
                                        &mut pending.rgba_sequence,
                                    )
                                    .map(|progress| (progress.complete, progress.sent_tiles))
                                }
                                crate::gfx::processor::GfxOutput::Nal(frame) => {
                                    push_nal_via_channel(frame, active_ch, &frame_accounting)
                                        .map(|()| (true, 1))
                                }
                            };
                            match result {
                                Ok((is_complete, sent)) => {
                                    completed = is_complete;
                                    frame_pacer.record_progress(Instant::now(), sent, continuing);
                                    if sent > 0 {
                                        prefer_gfx = false;
                                    }
                                }
                                Err(error) => {
                                    log::debug!(
                                        "RDP session {session_id}: GFX delivery failed: {error}"
                                    );
                                    failed_nal_chain = pending.is_nal();
                                    failed_rgba = !failed_nal_chain;
                                    completed = true;
                                }
                            }
                        }
                    }
                }

                if completed {
                    pending_gfx_delivery = None;
                }
                if failed_nal_chain || failed_rgba {
                    let _ = active_ch.record_delivery_drop(1, failed_nal_chain);
                    frame_flow.record_dropped();
                }
                if failed_rgba {
                    gfx_refresh_needed = true;
                }
            }
        }

        if gfx_refresh_needed
            && last_gfx_refresh.is_none_or(|last| last.elapsed() >= Duration::from_secs(1))
        {
            if est.refresh_rectangle_support {
                if let Err(error) = send_activity_protocol_step(
                    est,
                    stats,
                    RdpActivityProtocolStep::RefreshRectangle,
                ) {
                    return SessionLoopExit::NetworkError(error);
                }
            } else {
                log::warn!("RDP session {session_id}: GFX output was lost and the server does not support refresh rectangles; retaining the last valid display");
            }
            gfx_refresh_needed = false;
            last_gfx_refresh = Some(Instant::now());
        }

        // - Read and process PDUs -
        let mut batch_had_graphics = false;
        let mut batch_should_reactivate: Option<
            Box<crate::ironrdp::connector::connection_activation::ConnectionActivationSequence>,
        > = None;
        let mut batch_should_terminate = false;
        let mut pdus_this_batch: u32 = 0;
        let pdu_batch_started = Instant::now();

        loop {
            // Drain through both Framed and TLS buffers to WouldBlock. Bound
            // each turn so sustained network traffic still yields to input,
            // frame delivery, and timers; remaining plaintext resumes next turn.
            if pdus_this_batch >= 128
                || (pdus_this_batch > 0 && pdu_batch_started.elapsed() >= Duration::from_millis(2))
            {
                break;
            }

            let Some(read_result) = pdu_readiness.read_pdu(&mut est.tls_framed) else {
                break;
            };
            match read_result {
                Ok((action, payload)) => {
                    // Successful PDU — reset consecutive error counters.
                    stats.record_successful_pdu();
                    let payload_len = payload.len() as u64;

                    // Trace X224 PDUs (SVC dispatch). Gated behind trace-level
                    // AND `log_enabled!` so neither the per-PDU heap allocation
                    // nor the hex formatting happens on the read hot path unless
                    // trace logging is actually on.
                    if matches!(action, crate::ironrdp::pdu::Action::X224)
                        && payload_len > 7
                        && log::log_enabled!(log::Level::Trace)
                    {
                        // MCS SendDataIndication: the channel_id is at offset 6 (after TPKT+X224+MCS headers)
                        // For X224 data, try to extract channel ID from the MCS envelope
                        let first_bytes = &payload[..payload.len().min(20)];
                        log::trace!("RDP session {session_id}: X224 PDU ({payload_len}B) first_bytes={first_bytes:02x?}");
                    }

                    // Zero-byte PDU detection — catches broken connections
                    // that slip through the OS TCP stack without errors.
                    if payload_len == 0 {
                        let zero_count = stats.record_zero_byte_read();
                        const MAX_ZERO_BYTE_READS: u64 = 100;
                        if zero_count >= MAX_ZERO_BYTE_READS {
                            log::error!(
                                "RDP session {session_id}: {zero_count} consecutive \
                                 zero-byte reads — connection appears broken"
                            );
                            return SessionLoopExit::NetworkError(format!(
                                "Zero-byte read threshold exceeded ({zero_count}/{MAX_ZERO_BYTE_READS})"
                            ));
                        }
                    }

                    stats
                        .bytes_received
                        .fetch_add(payload_len, Ordering::Relaxed);
                    stats.pdus_received.fetch_add(1, Ordering::Relaxed);

                    match est
                        .active_stage
                        .process(&mut est.image, action, payload.as_ref())
                    {
                        Ok(outputs) => {
                            for output in outputs {
                                match output {
                                    ActiveStageOutput::ResponseFrame(data) => {
                                        log::debug!(
                                            "RDP session {session_id}: writing ResponseFrame ({} bytes) to TLS",
                                            data.len()
                                        );
                                        stats
                                            .bytes_sent
                                            .fetch_add(data.len() as u64, Ordering::Relaxed);
                                        stats.pdus_sent.fetch_add(1, Ordering::Relaxed);
                                        if let Err(e) = est.tls_framed.write_all(&data) {
                                            return SessionLoopExit::NetworkError(format!(
                                                "Failed to send response frame: {e}"
                                            ));
                                        }
                                    }
                                    ActiveStageOutput::GraphicsUpdate(region) => {
                                        if !activity_state
                                            .should_emit_output(viewer_detached, activity_control)
                                        {
                                            continue;
                                        }
                                        stats.record_frame();
                                        batch_had_graphics = true;
                                        let rw = region.right.saturating_sub(region.left) + 1;
                                        let rh = region.bottom.saturating_sub(region.top) + 1;
                                        let frame_count = stats.frame_count.load(Ordering::Relaxed);
                                        let is_full_sync = frame_count > 0
                                            && (frame_count == 1
                                                || frame_count
                                                    .is_multiple_of(full_frame_sync_interval));

                                        if is_full_sync && pending_full_sync.is_empty() {
                                            queue_full_desktop_sync(
                                                &mut pending_full_sync,
                                                est.desktop_width,
                                                est.desktop_height,
                                            );
                                        } else {
                                            if frame_batching {
                                                // A graphics update landing on a
                                                // non-empty backlog is coalesced into
                                                // the pending batch; the controller
                                                // observes queue depth (pressure) and
                                                // counts the coalesced frame.
                                                let pending_before =
                                                    dirty_regions.len().min(u16::MAX as usize)
                                                        as u16;
                                                let _ = frame_flow
                                                    .account_batched_update(pending_before);
                                            }
                                            accumulate_dirty_region(
                                                &mut dirty_regions,
                                                (region.left, region.top, rw, rh),
                                                est.desktop_width,
                                                est.desktop_height,
                                            );
                                        }
                                    }
                                    ActiveStageOutput::PointerDefault => {
                                        if !activity_state
                                            .should_emit_output(viewer_detached, activity_control)
                                        {
                                            continue;
                                        }
                                        let _ = event_emitter.emit_event(
                                            "rdp://pointer",
                                            serde_json::to_value(&RdpPointerEvent {
                                                session_id: session_id.to_string(),
                                                pointer_type: "default",
                                                x: None,
                                                y: None,
                                                bitmap_rgba: None,
                                                bitmap_width: None,
                                                bitmap_height: None,
                                                hotspot_x: None,
                                                hotspot_y: None,
                                            })
                                            .unwrap_or_default(),
                                        );
                                    }
                                    ActiveStageOutput::PointerHidden => {
                                        if !activity_state
                                            .should_emit_output(viewer_detached, activity_control)
                                        {
                                            continue;
                                        }
                                        let _ = event_emitter.emit_event(
                                            "rdp://pointer",
                                            serde_json::to_value(&RdpPointerEvent {
                                                session_id: session_id.to_string(),
                                                pointer_type: "hidden",
                                                x: None,
                                                y: None,
                                                bitmap_rgba: None,
                                                bitmap_width: None,
                                                bitmap_height: None,
                                                hotspot_x: None,
                                                hotspot_y: None,
                                            })
                                            .unwrap_or_default(),
                                        );
                                    }
                                    ActiveStageOutput::PointerPosition { x, y } => {
                                        if !activity_state
                                            .should_emit_output(viewer_detached, activity_control)
                                        {
                                            continue;
                                        }
                                        let _ = event_emitter.emit_event(
                                            "rdp://pointer",
                                            serde_json::to_value(&RdpPointerEvent {
                                                session_id: session_id.to_string(),
                                                pointer_type: "position",
                                                x: Some(x),
                                                y: Some(y),
                                                bitmap_rgba: None,
                                                bitmap_width: None,
                                                bitmap_height: None,
                                                hotspot_x: None,
                                                hotspot_y: None,
                                            })
                                            .unwrap_or_default(),
                                        );
                                    }
                                    ActiveStageOutput::PointerBitmap(bitmap) => {
                                        if !activity_state
                                            .should_emit_output(viewer_detached, activity_control)
                                        {
                                            continue;
                                        }
                                        // Encode the cursor bitmap as base64 RGBA and send
                                        // to the frontend for CSS cursor rendering.
                                        let rgba_b64 = base64::Engine::encode(
                                            &base64::engine::general_purpose::STANDARD,
                                            &bitmap.bitmap_data,
                                        );
                                        let _ = event_emitter.emit_event(
                                            "rdp://pointer",
                                            serde_json::to_value(&RdpPointerEvent {
                                                session_id: session_id.to_string(),
                                                pointer_type: "bitmap",
                                                x: None,
                                                y: None,
                                                bitmap_rgba: Some(rgba_b64),
                                                bitmap_width: Some(bitmap.width),
                                                bitmap_height: Some(bitmap.height),
                                                hotspot_x: Some(bitmap.hotspot_x),
                                                hotspot_y: Some(bitmap.hotspot_y),
                                            })
                                            .unwrap_or_default(),
                                        );
                                    }
                                    ActiveStageOutput::Terminate(reason) => {
                                        log::info!("RDP session {session_id}: server terminated: {reason:?}");
                                        set_phase_and_emit_lifecycle(
                                            stats,
                                            event_emitter,
                                            session_id,
                                            "terminated",
                                        );
                                        batch_should_terminate = true;
                                    }
                                    ActiveStageOutput::DeactivateAll(cas) => {
                                        batch_should_reactivate = Some(cas);
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            let err_str = format!("{e}");
                            log::warn!("RDP session {session_id}: PDU processing error (recovering): {err_str}");
                            emit_log(
                                event_emitter,
                                log_sink,
                                "warn",
                                format!("PDU error (recovering): {err_str}"),
                                session_id,
                            );
                            // Stats-based consecutive error tracking.
                            let count = stats.record_pdu_error();
                            stats.set_last_error(&err_str);
                            if count as u32 >= max_consecutive_errors {
                                let msg = format!("Error threshold exceeded ({count}/{max_consecutive_errors}): {err_str}");
                                emit_log(event_emitter, log_sink, "error", msg.clone(), session_id);
                                return SessionLoopExit::ProtocolError(msg);
                            }
                        }
                    }

                    pdus_this_batch += 1;
                    if batch_should_reactivate.is_some() || batch_should_terminate {
                        break;
                    }
                }
                Err(e) if is_timeout_error(&e) => {
                    // WouldBlock — no more data in socket right now.
                    // Framed may retain an incomplete PDU. Those bytes are
                    // not readiness: wait for TCP before attempting it again.
                    break;
                }
                Err(e) => {
                    if e.kind() == io::ErrorKind::UnexpectedEof {
                        let msg = if viewer_detached {
                            "Server closed connection (EOF) while detached"
                        } else {
                            "Server closed connection (EOF)"
                        };
                        log::info!("RDP session {session_id}: {msg}");
                        emit_log(event_emitter, log_sink, "info", msg.to_string(), session_id);
                        if viewer_detached {
                            return SessionLoopExit::NetworkError(msg.to_string());
                        }
                        return SessionLoopExit::ServerClosed;
                    }
                    let err_str = format!("{e}");
                    log::error!("RDP session {session_id}: read error: {err_str}");
                    // Classify: network errors are recoverable
                    if is_network_error(&e) || is_network_error_str(&err_str) {
                        emit_log(
                            event_emitter,
                            log_sink,
                            "warn",
                            format!("Network error (will reconnect): {err_str}"),
                            session_id,
                        );
                        return SessionLoopExit::NetworkError(err_str);
                    }
                    emit_log(
                        event_emitter,
                        log_sink,
                        "error",
                        format!("Protocol error: {err_str}"),
                        session_id,
                    );
                    return SessionLoopExit::ProtocolError(err_str);
                }
            }
        } // end inner PDU drain loop

        // Service negotiated clipboard work after callbacks, without holding the state lock across I/O.
        if let Some(ref clip_state) = est.clipboard_state {
            if clip_state
                .lock()
                .expect("lock poisoned")
                .remote_response_expired()
            {
                let _ = event_emitter.emit_event(
                    "rdp://clipboard-unavailable",
                    serde_json::json!({ "session_id": session_id, "reason": "reconnect-required" }),
                );
            }
            let formats = clip_state
                .lock()
                .expect("lock poisoned")
                .next_advertisement();
            if let Some(formats) = formats {
                let result = est
                    .active_stage
                    .get_svc_processor_mut::<crate::ironrdp_cliprdr::CliprdrClient>()
                    .ok_or_else(|| "Clipboard processor unavailable".to_string())
                    .and_then(|processor| {
                        processor
                            .initiate_copy(&formats)
                            .map_err(|error| error.to_string())
                    })
                    .and_then(|messages| {
                        est.active_stage
                            .process_svc_processor_messages(messages)
                            .map_err(|error| error.to_string())
                    });
                match result {
                    Ok(data) if !data.is_empty() => {
                        if let Err(error) = write_and_flush(est.tls_framed.get_inner_mut().0, &data)
                        {
                            clip_state
                                .lock()
                                .expect("lock poisoned")
                                .publication_failed();
                            return SessionLoopExit::NetworkError(error.to_string());
                        }
                        stats
                            .bytes_sent
                            .fetch_add(data.len() as u64, Ordering::Relaxed);
                        clip_state
                            .lock()
                            .expect("lock poisoned")
                            .advertisement_written();
                    }
                    _ => {
                        clip_state
                            .lock()
                            .expect("lock poisoned")
                            .publication_failed();
                    }
                }
            }
            let request_remote = clip_state
                .lock()
                .expect("lock poisoned")
                .begin_remote_text();
            if request_remote {
                let result = est
                    .active_stage
                    .get_svc_processor_mut::<crate::ironrdp_cliprdr::CliprdrClient>()
                    .ok_or_else(|| "Clipboard processor unavailable".to_string())
                    .and_then(|processor| {
                        processor
                            .initiate_paste(crate::ironrdp_cliprdr::pdu::ClipboardFormatId::new(
                                clipboard::CF_UNICODETEXT,
                            ))
                            .map_err(|error| error.to_string())
                    })
                    .and_then(|messages| {
                        est.active_stage
                            .process_svc_processor_messages(messages)
                            .map_err(|error| error.to_string())
                    });
                match result {
                    Ok(data) if !data.is_empty() => {
                        if let Err(error) = write_and_flush(est.tls_framed.get_inner_mut().0, &data)
                        {
                            clip_state
                                .lock()
                                .expect("lock poisoned")
                                .publication_failed();
                            return SessionLoopExit::NetworkError(error.to_string());
                        }
                        stats
                            .bytes_sent
                            .fetch_add(data.len() as u64, Ordering::Relaxed);
                    }
                    _ => {
                        clip_state
                            .lock()
                            .expect("lock poisoned")
                            .remote_request_failed();
                    }
                }
            }
            loop {
                let pending = clip_state
                    .lock()
                    .expect("lock poisoned")
                    .pending_data_request
                    .pop_front();
                let Some(pending) = pending else {
                    break;
                };
                let allowed = {
                    let state = clip_state.lock().expect("lock poisoned");
                    state.allows_client_to_server() && pending.offer.epoch == state.offer_epoch
                };
                if let Some(processor) = est
                    .active_stage
                    .get_svc_processor_mut::<crate::ironrdp_cliprdr::CliprdrClient>()
                {
                    let response = clipboard::format_data_response(&pending, allowed);
                    let result = processor
                        .submit_format_data(response)
                        .map_err(|error| error.to_string())
                        .and_then(|messages| {
                            est.active_stage
                                .process_svc_processor_messages(messages)
                                .map_err(|error| error.to_string())
                        });
                    match result {
                        Ok(data) => {
                            if let Err(error) =
                                write_and_flush(est.tls_framed.get_inner_mut().0, &data)
                            {
                                clip_state
                                    .lock()
                                    .expect("lock poisoned")
                                    .publication_failed();
                                return SessionLoopExit::NetworkError(error.to_string());
                            }
                            stats
                                .bytes_sent
                                .fetch_add(data.len() as u64, Ordering::Relaxed);
                        }
                        Err(_) => {
                            clip_state
                                .lock()
                                .expect("lock poisoned")
                                .publication_failed();
                        }
                    }
                }
            }

            // -- Fulfil pending CLIPRDR file contents requests --
            loop {
                let pending_fcr = {
                    let mut state = clip_state.lock().expect("lock poisoned");
                    state.pending_file_contents_request.pop_front()
                };
                let Some(pending) = pending_fcr else {
                    break;
                };
                {
                    let request = pending.request;
                    let (staged_files, allowed) = {
                        let state = clip_state.lock().expect("lock poisoned");
                        (
                            pending.offer.files.clone(),
                            state.allows_client_to_server()
                                && pending.offer.epoch == state.offer_epoch,
                        )
                    };
                    if let Some(cliprdr) = est
                        .active_stage
                        .get_svc_processor_mut::<crate::ironrdp_cliprdr::CliprdrClient>()
                    {
                        use crate::ironrdp_cliprdr::pdu::FileContentsFlags;

                        let response = if !allowed
                            || staged_files.get(request.index as usize).is_none()
                        {
                            crate::ironrdp_cliprdr::pdu::FileContentsResponse::new_error(
                                request.stream_id,
                            )
                        } else {
                            let file = &staged_files[request.index as usize];
                            if request.flags == FileContentsFlags::SIZE {
                                crate::ironrdp_cliprdr::pdu::FileContentsResponse::new_size_response(
                                    request.stream_id,
                                    file.size,
                                )
                            } else if request.flags != FileContentsFlags::DATA {
                                crate::ironrdp_cliprdr::pdu::FileContentsResponse::new_error(
                                    request.stream_id,
                                )
                            } else if file.is_directory {
                                // Directory entries have no data
                                crate::ironrdp_cliprdr::pdu::FileContentsResponse::new_data_response(
                                    request.stream_id,
                                    Vec::<u8>::new(),
                                )
                            } else {
                                match std::fs::File::open(&file.path) {
                                    Ok(mut f) => {
                                        use std::io::{Read, Seek, SeekFrom};
                                        let _ = f.seek(SeekFrom::Start(request.position));
                                        let mut buf = vec![
                                            0u8;
                                            (request.requested_size as usize)
                                                .min(4 * 1024 * 1024)
                                        ];
                                        let n = f.read(&mut buf).unwrap_or(0);
                                        buf.truncate(n);

                                        // Update progress and emit event
                                        let (transferred, total_size, file_count, files_done) = {
                                            let mut state =
                                                clip_state.lock().expect("lock poisoned");
                                            state.file_bytes_transferred += n as u64;
                                            let total: u64 =
                                                state.staged_files.iter().map(|f| f.size).sum();
                                            let count = state
                                                .staged_files
                                                .iter()
                                                .filter(|f| !f.is_directory)
                                                .count();
                                            // A file is "done" when we've read past its end
                                            let done = state
                                                .staged_files
                                                .iter()
                                                .take(request.index as usize)
                                                .filter(|f| !f.is_directory)
                                                .count();
                                            (state.file_bytes_transferred, total, count, done)
                                        };
                                        let _ = event_emitter.emit_event(
                                            "rdp://file-transfer-progress",
                                            serde_json::json!({
                                                "session_id": session_id,
                                                "file_index": request.index,
                                                "file_name": file.name,
                                                "transferred": transferred,
                                                "total": total_size,
                                                "file_count": file_count,
                                                "files_done": files_done,
                                            }),
                                        );

                                        crate::ironrdp_cliprdr::pdu::FileContentsResponse::new_data_response(
                                        request.stream_id, buf,
                                    )
                                    }
                                    Err(e) => {
                                        log::error!(
                                            "CLIPRDR file read error for '{}': {e}",
                                            file.path
                                        );
                                        crate::ironrdp_cliprdr::pdu::FileContentsResponse::new_error(
                                            request.stream_id,
                                        )
                                    }
                                }
                            }
                        };
                        match cliprdr.submit_file_contents(response) {
                            Ok(messages) => {
                                match est.active_stage.process_svc_processor_messages(messages) {
                                    Ok(data) => {
                                        stats
                                            .bytes_sent
                                            .fetch_add(data.len() as u64, Ordering::Relaxed);
                                        if let Err(error) =
                                            write_and_flush(est.tls_framed.get_inner_mut().0, &data)
                                        {
                                            clip_state
                                                .lock()
                                                .expect("lock poisoned")
                                                .publication_failed();
                                            return SessionLoopExit::NetworkError(
                                                error.to_string(),
                                            );
                                        }
                                    }
                                    Err(e) => {
                                        log::warn!("CLIPRDR submit_file_contents encode error: {e}")
                                    }
                                }
                            }
                            Err(e) => log::warn!("CLIPRDR submit_file_contents error: {e}"),
                        }
                    }
                }
            }
        }

        // Snapshot maintenance for nonbatched mode. All output uses the same
        // credit/cap scheduler at the next loop turn, including this mode.
        if batch_had_graphics && !frame_batching {
            let fc = stats.frame_count.load(Ordering::Relaxed);
            if fc > 0 && (fc == 1 || fc.is_multiple_of(full_frame_sync_interval)) {
                frame_store.update_region(
                    session_id,
                    est.image.data(),
                    est.desktop_width,
                    &crate::ironrdp::pdu::geometry::InclusiveRectangle {
                        left: 0,
                        top: 0,
                        right: est.desktop_width.saturating_sub(1),
                        bottom: est.desktop_height.saturating_sub(1),
                    },
                );
            }
        }

        if batch_should_terminate {
            return SessionLoopExit::ServerClosed;
        }

        if let Some(cas) = batch_should_reactivate {
            log::info!("RDP session {session_id}: DeactivateAll received, running reactivation");
            stats.reactivations.fetch_add(1, Ordering::Relaxed);

            let _ = event_emitter.emit_event(
                "rdp://status",
                serde_json::to_value(&RdpStatusEvent {
                    session_id: session_id.to_string(),
                    status: "connecting".to_string(),
                    message: "Reactivating session...".to_string(),
                    desktop_width: None,
                    desktop_height: None,
                })
                .unwrap_or_default(),
            );

            // Switch back to blocking mode for reactivation (it uses
            // synchronous read_pdu calls that need to block).
            set_nonblocking_on_framed(&est.tls_framed, false);

            // Preserve static channels (SVCs) across reactivation — the
            // server does NOT re-negotiate channels, so the existing CLIPRDR,
            // DRDYNVC, RDPDR processors must survive into the new ActiveStage.
            let preserved_channels = est.active_stage.take_static_channels();

            match handle_reactivation(cas, &mut est.tls_framed, stats, Some(preserved_channels)) {
                Ok(new_result) => {
                    est.desktop_width = new_result.desktop_size.width;
                    est.desktop_height = new_result.desktop_size.height;
                    est.refresh_rectangle_support = new_result.refresh_rectangle_support;
                    est.suppress_output_support = new_result.suppress_output_support;
                    est.image = DecodedImage::new(
                        PixelFormat::RgbA32,
                        est.desktop_width,
                        est.desktop_height,
                    );
                    if let Some(compositor) = est.compositor.as_mut() {
                        compositor.resize_desktop(est.desktop_width, est.desktop_height);
                    }
                    dirty_regions.clear();
                    dirty_delivery.clear();
                    dirty_delivery_started = false;
                    dirty_sequence.reset();
                    pending_full_sync.clear();
                    full_sync_sequence.reset();
                    pending_gfx_delivery = None;
                    frame_pacer.last_started = None;
                    pdu_readiness.ready = true;
                    est.active_stage = ActiveStage::new(new_result);
                    if let Err(error) = reconcile_shared_activity_to_session(
                        activity_state,
                        activity_control,
                        est,
                        stats,
                    ) {
                        log::warn!(
                            "RDP session {session_id}: failed to restore activity state after reactivation: {error}"
                        );
                        return SessionLoopExit::NetworkError(error);
                    }
                    frame_store.reinit(session_id, est.desktop_width, est.desktop_height);
                    stats
                        .frame_count
                        .store(0, std::sync::atomic::Ordering::Relaxed);
                    set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "active");

                    log::info!(
                        "RDP session {session_id}: reactivated at {}x{}",
                        est.desktop_width,
                        est.desktop_height
                    );

                    let _ = event_emitter.emit_event(
                        "rdp://status",
                        serde_json::to_value(&RdpStatusEvent {
                            session_id: session_id.to_string(),
                            status: "connected".to_string(),
                            message: format!(
                                "Reconnected ({}x{})",
                                est.desktop_width, est.desktop_height
                            ),
                            desktop_width: Some(est.desktop_width),
                            desktop_height: Some(est.desktop_height),
                        })
                        .unwrap_or_default(),
                    );

                    // Back to non-blocking for the poller.
                    set_nonblocking_on_framed(&est.tls_framed, true);
                }
                Err(e) => {
                    log::error!("RDP session {session_id}: reactivation failed: {e}");
                    return SessionLoopExit::NetworkError(format!("Reactivation failed: {e}"));
                }
            }
        }
    }
}

// ---- Layer 3: Persistent Session Wrapper with Reconnection ----

#[allow(clippy::too_many_arguments)]
fn run_reconnect_loop<Session, Establish, RunActive, Sleep>(
    session_id: &str,
    settings: &ResolvedSettings,
    event_emitter: &DynEventEmitter,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    stats: &Arc<RdpSessionStats>,
    frame_store: &SharedFrameStoreState,
    log_sink: &LogSink,
    mut establish: Establish,
    mut run_active: RunActive,
    mut sleep: Sleep,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    Establish: FnMut(
        &mut crate::rdp::wake_channel::WakeReceiver,
    ) -> Result<Session, Box<dyn std::error::Error + Send + Sync>>,
    RunActive: FnMut(&mut Session, &mut crate::rdp::wake_channel::WakeReceiver) -> SessionLoopExit,
    Sleep: FnMut(
        &mut crate::rdp::wake_channel::WakeReceiver,
        Duration,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>,
{
    let mut reconnect_count: u32 = 0;
    let reconnect_enabled = settings.reconnect_on_network_loss;

    'session: loop {
        match preserve_at_transport_checkpoint(session_id, "reconnect preflight", cmd_rx) {
            CheckpointStatus::Shutdown | CheckpointStatus::Disconnected => {
                return Err("session_shutdown: cancelled before connect".into());
            }
            CheckpointStatus::Continue => {}
        }

        let mut established = match establish(cmd_rx) {
            Ok(established) => {
                if reconnect_count > 0 {
                    log::info!(
                        "RDP session {session_id}: reconnected successfully after {reconnect_count} attempts"
                    );
                }
                reconnect_count = 0;
                established
            }
            Err(error) => {
                let message = format!("{error}");

                if message.contains("session_shutdown") {
                    return Err(error);
                }

                if !reconnect_enabled {
                    return Err(error);
                }

                if reconnect_count == 0 {
                    return Err(error);
                }

                reconnect_count += 1;
                log::warn!(
                    "RDP session {session_id}: reconnect attempt {reconnect_count} failed: {message}"
                );

                // A reconnect attempt failed — the session is in a transient
                // network-loss recovery loop. Stamp NetworkTransient so the
                // diagnostics row reflects the real class (the Reconnecting
                // state carries no class of its own). (plan §3)
                set_reconnecting_and_emit_lifecycle(
                    stats,
                    event_emitter,
                    session_id,
                    FailureClass::NetworkTransient,
                );
                let _ = event_emitter.emit_event(
                    "rdp://status",
                    serde_json::to_value(&RdpStatusEvent {
                        session_id: session_id.to_string(),
                        status: "reconnecting".to_string(),
                        message: format!("Reconnecting ({reconnect_count})... {message}"),
                        desktop_width: None,
                        desktop_height: None,
                    })
                    .unwrap_or_default(),
                );

                sleep(
                    cmd_rx,
                    compute_backoff_delay(
                        reconnect_count,
                        settings.reconnect_base_delay,
                        settings.reconnect_max_delay,
                    ),
                )?;
                continue 'session;
            }
        };

        // The final CredSSP/activation phase can block after the last internal
        // handshake checkpoint. Fence that tail before entering the live loop
        // so keys/clicks accepted against an earlier screen are never replayed
        // after activation or reconnect; durable admin work remains deferred.
        match preserve_at_transport_checkpoint(session_id, "after handshake", cmd_rx) {
            CheckpointStatus::Shutdown | CheckpointStatus::Disconnected => {
                return Err("session_shutdown: cancelled after handshake".into());
            }
            CheckpointStatus::Continue => {}
        }

        stats
            .frame_count
            .store(0, std::sync::atomic::Ordering::Relaxed);

        let exit = run_active(&mut established, cmd_rx);
        drop(established);

        match exit {
            SessionLoopExit::Shutdown => {
                emit_log(
                    event_emitter,
                    log_sink,
                    "info",
                    "Session shut down".to_string(),
                    session_id,
                );
                return Ok(());
            }
            SessionLoopExit::ServerClosed => {
                emit_log(
                    event_emitter,
                    log_sink,
                    "info",
                    "Server closed connection".to_string(),
                    session_id,
                );
                return Ok(());
            }
            SessionLoopExit::ProtocolError(message) => {
                emit_log(
                    event_emitter,
                    log_sink,
                    "error",
                    format!("Fatal protocol error: {message}"),
                    session_id,
                );
                return Err(message.into());
            }
            SessionLoopExit::NetworkError(message) => {
                if !reconnect_enabled {
                    emit_log(
                        event_emitter,
                        log_sink,
                        "error",
                        format!("Network error (reconnect disabled): {message}"),
                        session_id,
                    );
                    return Err(message.into());
                }
                reconnect_count += 1;
                log::info!(
                    "RDP session {session_id}: will reconnect ({reconnect_count}): {message}"
                );
                emit_log(
                    event_emitter,
                    log_sink,
                    "warn",
                    format!("Reconnecting ({reconnect_count}): {message}"),
                    session_id,
                );
                // Network-loss-driven reconnect → transient network class.
                set_reconnecting_and_emit_lifecycle(
                    stats,
                    event_emitter,
                    session_id,
                    FailureClass::NetworkTransient,
                );
            }
            SessionLoopExit::ReconnectRequested => {
                reconnect_count += 1;
                log::info!(
                    "RDP session {session_id}: will reconnect ({reconnect_count}): manual reconnect"
                );
                emit_log(
                    event_emitter,
                    log_sink,
                    "info",
                    format!("Manual reconnect ({reconnect_count})"),
                    session_id,
                );
                // Manual reconnect is not a failure — leave the class untouched.
                set_phase_and_emit_lifecycle(stats, event_emitter, session_id, "reconnecting");
            }
        }

        let _ = event_emitter.emit_event(
            "rdp://status",
            serde_json::to_value(&RdpStatusEvent {
                session_id: session_id.to_string(),
                status: "reconnecting".to_string(),
                message: format!("Reconnecting ({reconnect_count})..."),
                desktop_width: None,
                desktop_height: None,
            })
            .unwrap_or_default(),
        );

        frame_store.reinit(session_id, 0, 0);
        sleep(
            cmd_rx,
            compute_backoff_delay(
                reconnect_count,
                settings.reconnect_base_delay,
                settings.reconnect_max_delay,
            ),
        )?;
    }
}

#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub fn run_reconnect_loop_for_test<Session, Establish, RunActive, Sleep>(
    session_id: &str,
    password: &str,
    settings: &ResolvedSettings,
    event_emitter: &DynEventEmitter,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    stats: &Arc<RdpSessionStats>,
    frame_store: &SharedFrameStoreState,
    log_sink: &LogSink,
    mut establish: Establish,
    run_active: RunActive,
    sleep: Sleep,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    Establish: FnMut(
        &str,
        &mut crate::rdp::wake_channel::WakeReceiver,
    ) -> Result<Session, Box<dyn std::error::Error + Send + Sync>>,
    RunActive: FnMut(&mut Session, &mut crate::rdp::wake_channel::WakeReceiver) -> SessionLoopExit,
    Sleep: FnMut(
        &mut crate::rdp::wake_channel::WakeReceiver,
        Duration,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>,
{
    run_reconnect_loop(
        session_id,
        settings,
        event_emitter,
        cmd_rx,
        stats,
        frame_store,
        log_sink,
        move |cmd_rx| establish(password, cmd_rx),
        run_active,
        sleep,
    )
}

/// The main session function with automatic reconnection on network errors.
/// This function **never returns** on network errors — it loops indefinitely,
/// reconnecting with exponential backoff, until a `Shutdown` command arrives
/// or an unrecoverable protocol error occurs.
#[allow(clippy::too_many_arguments)]
fn run_rdp_session_inner(
    session_id: &str,
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    domain: Option<&str>,
    settings: &ResolvedSettings,
    event_emitter: &DynEventEmitter,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    stats: &Arc<RdpSessionStats>,
    cached_tls_connector: Option<RdpTlsConfig>,
    cached_http_client: Option<Arc<reqwest::blocking::Client>>,
    frame_store: &SharedFrameStoreState,
    frame_channel: &DynFrameChannel,
    log_sink: &LogSink,
    activity_control: &SharedRdpSessionActivityControl,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut activity_state = RdpActivityState::default();
    run_reconnect_loop(
        session_id,
        settings,
        event_emitter,
        cmd_rx,
        stats,
        frame_store,
        log_sink,
        |cmd_rx| {
            establish_rdp_connection(
                session_id,
                host,
                port,
                username,
                password,
                domain,
                settings,
                event_emitter,
                cmd_rx,
                stats,
                cached_tls_connector.clone(),
                cached_http_client.clone(),
                frame_store,
                log_sink,
            )
        },
        |established, cmd_rx| {
            run_active_session_loop(
                session_id,
                established,
                settings,
                event_emitter,
                cmd_rx,
                stats,
                frame_store,
                frame_channel,
                log_sink,
                &mut activity_state,
                activity_control,
            )
        },
        |cmd_rx, delay| sleep_with_shutdown_check(session_id, cmd_rx, delay),
    )
}

// ---- Helper functions ----

/// Compute exponential backoff delay: base * 2^(attempt-1), capped at max.
fn compute_backoff_delay(attempt: u32, base: Duration, max: Duration) -> Duration {
    let factor = 2u64.pow((attempt - 1).min(10));
    let delay = base.saturating_mul(factor as u32);
    delay.min(max)
}

/// Sleep for the given duration, but check for shutdown commands periodically.
/// Returns Err if shutdown was requested during the sleep.
fn sleep_with_shutdown_check(
    session_id: &str,
    cmd_rx: &mut crate::rdp::wake_channel::WakeReceiver,
    total: Duration,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let check_interval = Duration::from_millis(500);
    let start = Instant::now();

    while start.elapsed() < total {
        match preserve_at_transport_checkpoint(session_id, "reconnect backoff", cmd_rx) {
            CheckpointStatus::Shutdown | CheckpointStatus::Disconnected => {
                return Err("session_shutdown: cancelled during reconnect wait".into());
            }
            CheckpointStatus::Continue => {}
        }
        let remaining = total.saturating_sub(start.elapsed());
        std::thread::sleep(remaining.min(check_interval));
    }
    Ok(())
}

/// Check if an io::Error represents a network-level failure (recoverable).
fn is_network_error(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::BrokenPipe
            | io::ErrorKind::TimedOut
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::NotConnected
    )
}

/// Check if an error message string indicates a network-level failure.
fn is_network_error_str(s: &str) -> bool {
    s.contains("10054")           // WSAECONNRESET (Windows)
        || s.contains("10053")    // WSAECONNABORTED (Windows)
        || s.contains("os error 997")  // ERROR_IO_PENDING — overlapped I/O on Windows
        || s.contains("Overlapped I/O")
        || s.contains("forcibly closed")
        || s.contains("connection reset")
        || s.contains("broken pipe")
        || s.contains("Connection reset")
        || s.contains("Write failed")
        || s.contains("Failed to send response frame")
        || s.contains("InternalError")   // TLS fatal alert (transient)
        || s.contains("received fatal alert")
}

#[cfg(test)]
mod runner_tests {
    use super::*;
    use crate::gfx::processor::{bounded_gfx_frame_channel, GfxFrame, GfxOutput};
    use crate::rdp::frame_channel::FrameChannel;
    use crate::rdp::frame_flow_control::{FrameDisposition, FramePressureState};
    use crate::rdp::input::{
        credential_input_request, credential_text_input, CredentialInputFailure,
        CredentialInputReceipt,
    };
    use sorng_core::events::{AppEventEmitter, DynEventEmitter};
    use std::sync::atomic::{AtomicBool, Ordering as AtomicBoolOrdering};

    #[derive(Default)]
    struct RecordingEmitter {
        events: Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl AppEventEmitter for RecordingEmitter {
        fn emit_event(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
            self.events
                .lock()
                .expect("recording emitter lock poisoned")
                .push((event.to_string(), payload));
            Ok(())
        }
    }

    struct CreditGateChannel {
        available: AtomicBool,
    }

    impl FrameChannel for CreditGateChannel {
        fn send_raw(&self, _data: Vec<u8>) -> Result<(), String> {
            self.available.store(false, AtomicBoolOrdering::Release);
            Ok(())
        }

        fn can_send_payload(&self, _bytes: usize) -> bool {
            self.available.load(AtomicBoolOrdering::Acquire)
        }
    }

    #[test]
    fn pending_frames_wait_for_credit_and_ack_resumes_without_an_extra_timer() {
        let base = Duration::from_secs(5);
        let gate = Arc::new(CreditGateChannel {
            available: AtomicBool::new(false),
        });
        let channel: DynFrameChannel = gate.clone();
        assert_eq!(
            pending_frame_poll_timeout(base, Some(4096), &channel, Duration::ZERO),
            base
        );
        let (_peer, tcp) = crate::rdp::wake_channel::create_wake_pair().expect("TCP pair");
        let (sender, receiver) =
            crate::rdp::wake_channel::create_wake_channel().expect("wake channel");
        let mut poller =
            crate::rdp::session_poller::SessionPoller::new(&tcp, &receiver.wake_reader)
                .expect("poller");
        let idle = poller
            .wait(Some(Duration::from_millis(10)))
            .expect("idle wait");
        assert!(idle.timed_out);
        gate.available.store(true, AtomicBoolOrdering::Release);
        sender.wake_session_loop();
        assert!(poller.wait(Some(base)).expect("ACK wake").wake_ready);
        assert_eq!(
            pending_frame_poll_timeout(base, Some(4096), &channel, Duration::ZERO),
            Duration::ZERO
        );
        assert_eq!(
            pending_frame_poll_timeout(base, Some(4096), &channel, Duration::from_millis(7)),
            Duration::from_millis(7)
        );
        assert_eq!(
            pending_frame_poll_timeout(base, None, &channel, Duration::ZERO),
            base
        );
    }

    #[test]
    fn frame_pacing_is_uncapped_by_default_and_limits_only_successful_new_frames() {
        let start = Instant::now();
        let mut uncapped = FramePacer::default();
        uncapped.record_progress(start, 1, false);
        assert_eq!(uncapped.delay(start, false), Duration::ZERO);

        let mut capped = FramePacer {
            interval: Some(Duration::from_millis(100)),
            last_started: None,
        };
        assert_eq!(
            capped.delay(start, false),
            Duration::ZERO,
            "first frame never waits"
        );
        capped.record_progress(start, 0, false);
        assert_eq!(
            capped.last_started, None,
            "no credit does not consume an FPS slot"
        );
        capped.record_progress(start, 1, false);
        assert_eq!(
            capped.delay(start + Duration::from_millis(10), false),
            Duration::from_millis(90)
        );
        assert_eq!(
            capped.delay(start + Duration::from_millis(10), true),
            Duration::ZERO
        );
        capped.record_progress(start + Duration::from_millis(20), 1, true);
        capped.record_progress(start + Duration::from_millis(40), 0, false);
        assert_eq!(
            capped.last_started,
            Some(start),
            "continuations and retries never reset the cap"
        );
        assert_eq!(
            capped.delay(start + Duration::from_millis(100), false),
            Duration::ZERO
        );
    }

    #[test]
    fn partial_framed_pdu_waits_for_socket_readiness_without_repeated_reads() {
        #[derive(Default)]
        struct PartialReader {
            bytes: std::collections::VecDeque<u8>,
            reads: usize,
        }
        impl io::Read for PartialReader {
            fn read(&mut self, target: &mut [u8]) -> io::Result<usize> {
                self.reads += 1;
                if self.bytes.is_empty() {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                let count = target.len().min(self.bytes.len());
                for target in &mut target[..count] {
                    *target = self.bytes.pop_front().unwrap();
                }
                Ok(count)
            }
        }
        let mut framed = Framed::new(PartialReader {
            bytes: [0, 6, 1].into(),
            reads: 0,
        });
        let mut readiness = PduReadiness { ready: true };
        assert!(readiness
            .read_pdu(&mut framed)
            .unwrap()
            .is_err_and(|error| is_timeout_error(&error)));
        assert_eq!(framed.peek(), &[0, 6, 1]);
        let reads = framed.get_inner().0.reads;
        for _ in 0..10_000 {
            assert!(readiness.read_pdu(&mut framed).is_none());
        }
        assert_eq!(
            framed.get_inner().0.reads,
            reads,
            "partial bytes cannot cause a CPU spin"
        );
        framed.get_inner_mut().0.bytes.extend([2, 3, 4, 0, 3, 9]);
        readiness.ready = true;
        assert_eq!(
            readiness.read_pdu(&mut framed).unwrap().unwrap().1.as_ref(),
            &[0, 6, 1, 2, 3, 4]
        );
        assert_eq!(
            readiness.read_pdu(&mut framed).unwrap().unwrap().1.as_ref(),
            &[0, 3, 9]
        );
    }

    #[test]
    fn final_isolated_gfx_output_is_ready_before_the_next_poll() {
        let (sender, receiver) = bounded_gfx_frame_channel();
        let gate = Arc::new(CreditGateChannel {
            available: AtomicBool::new(true),
        });
        let channel: DynFrameChannel = gate;
        let mut pending = None;
        sender
            .send(GfxOutput::Rgba(GfxFrame {
                screen_x: 0,
                screen_y: 0,
                width: 1,
                height: 1,
                rgba: vec![1, 2, 3, 4],
            }))
            .expect("last PDU produced output");
        assert!(stage_next_gfx_delivery(&receiver, &mut pending));
        let output = pending.as_ref().unwrap();
        assert!(gfx_delivery_has_priority(
            &[],
            false,
            true,
            Some(output),
            false,
            Duration::ZERO,
        ));
        assert_eq!(
            pending_frame_poll_timeout(
                Duration::from_secs(5),
                output.next_payload_bytes(),
                &channel,
                FramePacer::default().delay(Instant::now(), false)
            ),
            Duration::ZERO,
        );
    }

    #[test]
    fn arriving_updates_cannot_extend_a_started_dirty_delivery() {
        let mut dirty = vec![(0, 0, 10, 10)];
        let mut current = Vec::new();
        let mut started = false;
        let mut full = Vec::new();
        prepare_dirty_delivery(&mut dirty, &mut current, &mut started, &mut full, 100, 100);
        assert!(dirty.is_empty());
        started = true;
        for x in 1..100 {
            accumulate_dirty_region(&mut dirty, (x, 50, 1, 1), 100, 100);
            prepare_dirty_delivery(&mut dirty, &mut current, &mut started, &mut full, 100, 100);
        }
        assert_eq!(current, vec![(0, 0, 10, 10)]);
        assert!(!dirty.is_empty());
        current.clear();
        started = false;
        prepare_dirty_delivery(&mut dirty, &mut current, &mut started, &mut full, 100, 100);
        assert!(!started, "new update batch must obey the next FPS slot");
        assert!(!current.is_empty());
    }

    #[test]
    fn gfx_and_dirty_outputs_alternate_without_interrupting_rgba_tiles() {
        let mut pending = PendingGfxDelivery::new(GfxOutput::Rgba(GfxFrame {
            screen_x: 0,
            screen_y: 0,
            width: 2,
            height: 2,
            rgba: vec![0; 16],
        }));
        assert!(gfx_delivery_has_priority(
            &[],
            false,
            false,
            Some(&pending),
            true,
            Duration::ZERO,
        ));
        assert!(!gfx_delivery_has_priority(
            &[],
            false,
            false,
            Some(&pending),
            false,
            Duration::ZERO,
        ));
        pending.next_rgba_row = 1;
        assert!(gfx_delivery_has_priority(
            &[],
            false,
            false,
            Some(&pending),
            false,
            Duration::ZERO,
        ));
        assert!(!gfx_delivery_has_priority(
            &[(0, 0, 10, 10)],
            false,
            false,
            Some(&pending),
            true,
            Duration::ZERO,
        ));
        assert!(!gfx_delivery_has_priority(
            &[],
            true,
            false,
            Some(&pending),
            true,
            Duration::ZERO,
        ));
    }

    #[test]
    fn nal_references_drain_while_rgba_waits_for_an_explicit_fps_slot() {
        let pending = PendingGfxDelivery::new(GfxOutput::Nal(crate::gfx::processor::GfxNalFrame {
            surface_id: 0,
            screen_x: 0,
            screen_y: 0,
            dest_w: 10,
            dest_h: 10,
            nal_data: vec![0, 0, 0, 1, 0x65, 1, 2, 3],
            ..crate::gfx::processor::GfxNalFrame::default()
        }));
        let now = Instant::now();
        let mut pacer = FramePacer {
            interval: Some(Duration::from_secs(1)),
            last_started: Some(now),
        };
        assert!(gfx_delivery_has_priority(
            &[],
            false,
            false,
            Some(&pending),
            false,
            pacer.delay(now, false)
        ));
        assert!(gfx_delivery_has_priority(
            &[(0, 0, 10, 10)],
            false,
            true,
            Some(&pending),
            false,
            pacer.delay(now, false)
        ));
        assert!(!gfx_delivery_has_priority(
            &[(0, 5, 10, 5)],
            false,
            true,
            Some(&pending),
            true,
            pacer.delay(now, false)
        ));
        assert_eq!(pacer.delay(now, pending.is_nal()), Duration::ZERO);
        pacer.record_progress(now + Duration::from_millis(100), 1, pending.is_nal());
        assert_eq!(
            pacer.last_started,
            Some(now),
            "NAL transport never consumes a presentation slot"
        );
    }

    #[test]
    fn compositor_bounding_gaps_use_live_pixels_after_direct_delivery() {
        let mut compositor = native_renderer::SoftbufferCompositor::new(3, 1);
        let pixels = [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255];
        // The middle pixel arrived through direct streaming. Only the outer
        // pixels are dirty now; a blank/stale compositor shadow must not erase it.
        let region = bounding_dirty_region(&[(0, 0, 1, 1), (2, 0, 1, 1)], 3, 1).unwrap();
        let frame = flush_current_framebuffer_region(&mut compositor, &pixels, 3, region).unwrap();
        assert_eq!((frame.x, frame.y, frame.width, frame.height), (0, 0, 3, 1));
        assert_eq!(&frame.rgba[8..], &pixels);
    }

    #[test]
    fn touching_uhd_damage_strips_do_not_promote_to_full_sync() {
        let mut dirty = vec![(0, 64, 64, 2096), (0, 0, 3840, 64)];
        let mut pending_full = Vec::new();
        assert!(!promote_full_dirty_marker(
            &mut dirty,
            &mut pending_full,
            3840,
            2160,
        ));
        assert_eq!(dirty, vec![(0, 0, 3840, 64), (0, 64, 64, 2096)]);
        assert!(pending_full.is_empty());
    }

    #[test]
    fn collapsed_dirty_full_marker_moves_to_non_interleaved_sync_cursor() {
        let mut dirty = vec![(0, 0, 4096, 2160)];
        let mut pending_full = Vec::new();
        assert!(promote_full_dirty_marker(
            &mut dirty,
            &mut pending_full,
            4096,
            2160
        ));
        assert!(dirty.is_empty());
        assert_eq!(pending_full, vec![(0, 0, 4096, 2160)]);

        // Once a full sequence is in progress, a correction remains separate
        // and cannot restart or reorder the unsent full-width tail.
        pending_full[0] = (0, 1023, 4096, 1137);
        dirty.push((4, 4, 10, 10));
        assert!(!promote_full_dirty_marker(
            &mut dirty,
            &mut pending_full,
            4096,
            2160
        ));
        assert_eq!(pending_full, vec![(0, 1023, 4096, 1137)]);
        assert_eq!(dirty, vec![(4, 4, 10, 10)]);
    }

    #[test]
    fn gfx_consumer_retains_current_output_until_credit_before_dequeueing_next() {
        let (sender, receiver) = bounded_gfx_frame_channel();
        for marker in [0x11, 0x22] {
            sender
                .send(GfxOutput::Rgba(GfxFrame {
                    screen_x: 0,
                    screen_y: 0,
                    width: 2,
                    height: 2,
                    rgba: vec![marker; 16],
                }))
                .expect("queue GFX frame");
        }

        let gate = Arc::new(CreditGateChannel {
            available: AtomicBool::new(false),
        });
        let channel: DynFrameChannel = gate.clone();
        let accounting = FrameDeliveryAccounting::new();
        let mut pending = None;
        assert!(stage_next_gfx_delivery(&receiver, &mut pending));
        let first_marker = match &pending.as_ref().expect("first pending").output {
            GfxOutput::Rgba(frame) => frame.rgba[0],
            GfxOutput::Nal(_) => panic!("expected RGBA"),
        };
        assert_eq!(first_marker, 0x11);
        assert!(!channel.can_send_payload(
            pending
                .as_ref()
                .and_then(PendingGfxDelivery::next_payload_bytes)
                .expect("first payload size")
        ));

        // Re-staging while credit is unavailable leaves the first frame in
        // place; the second remains in the bounded producer mailbox.
        assert!(stage_next_gfx_delivery(&receiver, &mut pending));
        let still_first = match &pending.as_ref().expect("still pending").output {
            GfxOutput::Rgba(frame) => frame.rgba[0],
            GfxOutput::Nal(_) => panic!("expected RGBA"),
        };
        assert_eq!(still_first, 0x11);

        gate.available.store(true, AtomicBoolOrdering::Release);
        let first_progress = match pending.as_mut().expect("first pending") {
            PendingGfxDelivery {
                output: GfxOutput::Rgba(frame),
                next_rgba_row,
                ..
            } => push_tiled_local_rgba_via_channel(
                &frame.rgba,
                frame.width,
                frame.height,
                frame.screen_x,
                frame.screen_y,
                next_rgba_row,
                &channel,
                &accounting,
            )
            .expect("deliver first after credit"),
            _ => panic!("expected RGBA"),
        };
        assert!(first_progress.complete);
        assert!(!gate.available.load(AtomicBoolOrdering::Acquire));
        pending = None;

        assert!(stage_next_gfx_delivery(&receiver, &mut pending));
        let second_marker = match &pending.as_ref().expect("second pending").output {
            GfxOutput::Rgba(frame) => frame.rgba[0],
            GfxOutput::Nal(_) => panic!("expected RGBA"),
        };
        assert_eq!(second_marker, 0x22);
        assert!(!channel.can_send_payload(
            pending
                .as_ref()
                .and_then(PendingGfxDelivery::next_payload_bytes)
                .expect("second payload size")
        ));

        // The consumer ACK replenishes credit; only then can the retained
        // second output be delivered.
        gate.available.store(true, AtomicBoolOrdering::Release);
        let second_progress = match pending.as_mut().expect("second pending") {
            PendingGfxDelivery {
                output: GfxOutput::Rgba(frame),
                next_rgba_row,
                ..
            } => push_tiled_local_rgba_via_channel(
                &frame.rgba,
                frame.width,
                frame.height,
                frame.screen_x,
                frame.screen_y,
                next_rgba_row,
                &channel,
                &accounting,
            )
            .expect("deliver second after ACK credit"),
            _ => panic!("expected RGBA"),
        };
        assert!(second_progress.complete);
        assert_eq!(receiver.take_pressure().dropped_frames, 0);
        assert_eq!(accounting.snapshot().delivered_frames, 2);
    }

    /// The runner-private `merge_channel_summary` accumulates per-channel
    /// enabled/ready/failed counts. This drives the REAL merge the stats emitter
    /// uses (session_runner.rs), not a reimplemented helper.
    #[test]
    fn merge_channel_summary_accumulates_across_channels() {
        let mut acc = ChannelSummary::default();
        merge_channel_summary(
            &mut acc,
            ChannelSummary {
                enabled_count: 2,
                ready_count: 1,
                failed_count: 0,
            },
        );
        merge_channel_summary(
            &mut acc,
            ChannelSummary {
                enabled_count: 1,
                ready_count: 1,
                failed_count: 1,
            },
        );
        assert_eq!(acc.enabled_count, 3);
        assert_eq!(acc.ready_count, 2);
        assert_eq!(acc.failed_count, 1);
    }

    #[test]
    fn load_balancing_log_message_never_exposes_routing_metadata() {
        let sensitive = "Cookie: msts=highly-secret-routing-token";
        let message = redacted_load_balancing_log_message("session-x", sensitive, true)
            .expect("non-empty metadata should produce a diagnostic");

        assert_eq!(
            message,
            "RDP session session-x: load-balancing metadata present (routing_token=true)"
        );
        assert!(!message.contains(sensitive));
        assert!(!message.contains("highly-secret-routing-token"));
        assert!(redacted_load_balancing_log_message("session-x", "", false).is_none());
    }

    /// classify-then-stamp ordering (plan R1): `set_phase("error")` first stamps
    /// the default `ProtocolViolation`, then `set_failure_class` must correct it
    /// to the real class BEFORE the snapshot is emitted. This drives the real
    /// runner call site `set_failure_and_emit_lifecycle`, so an ordering
    /// regression there is caught (not just in a helper reproduction).
    #[test]
    fn classify_then_stamp_emits_real_failure_class() {
        let stats = RdpSessionStats::new();
        let emitter: DynEventEmitter = Arc::new(RecordingEmitter::default());

        // "access denied" classifies to AuthRejected, distinct from the default
        // ProtocolViolation the error-phase projection would otherwise stamp.
        set_failure_and_emit_lifecycle(&stats, &emitter, "session-x", "access denied by server");

        let snapshot = stats.lifecycle_snapshot("session-x");
        // The `error` phase projects to the terminal state (R1 contract).
        assert_eq!(snapshot.state, "terminated");
        assert_eq!(
            snapshot.last_failure_class.as_deref(),
            Some("auth_rejected"),
            "the classified auth failure must win over the default protocol-violation clobber",
        );
    }

    /// Reproduces the exact per-frame accounting sequence the active session
    /// loop runs on the batched RGBA path: N graphics updates arrive during a
    /// batch window (each via `account_batched_update`), then one flush
    /// (`record_delivered`). Proves the wired controller reports a real,
    /// non-zero coalesced count — the previously hard-wired-0 field.
    #[test]
    fn runner_batched_frame_path_reports_real_coalesced_count() {
        let mut frame_flow = FrameFlowController::new(FrameFlowBudget::default());

        // Two batch windows, 4 then 3 updates, each collapsing to one frame.
        for burst in [4u16, 3u16] {
            for pending_before in 0..burst {
                let disposition = frame_flow.account_batched_update(pending_before);
                if pending_before == 0 {
                    assert_eq!(disposition, FrameDisposition::Deliver);
                } else {
                    assert_eq!(disposition, FrameDisposition::Coalesce);
                }
            }
            frame_flow.record_delivered();
        }

        let summary = frame_flow.snapshot().summary();
        // (4-1) + (3-1) = 5 frames coalesced into the two delivered batches.
        assert_eq!(summary.coalesced_frames, 5);
        assert_eq!(summary.delivered_frames, 2);
        // Neither burst crossed the default high watermark (6), so healthy.
        assert_eq!(frame_flow.pressure_state(), FramePressureState::Healthy);
    }

    /// A sustained backlog beyond the high watermark flips the controller into
    /// backpressure — the same `observe_queue_depth` signal the runner feeds it
    /// per graphics update.
    #[test]
    fn runner_frame_path_enters_backpressure_under_sustained_backlog() {
        let mut frame_flow = FrameFlowController::new(FrameFlowBudget::default());
        // Default budget high watermark is 6.
        for pending_before in 0..8 {
            frame_flow.account_batched_update(pending_before);
        }
        assert_eq!(
            frame_flow.pressure_state(),
            FramePressureState::Backpressured
        );
    }

    #[test]
    fn transport_checkpoints_drop_input_and_execute_durable_commands_fifo_once() {
        use crate::ironrdp::pdu::input::fast_path::KeyboardFlags;
        use crate::rdp::frame_store::SharedFrameStore;
        use crate::rdp::wake_channel::create_wake_channel;

        fn input(scancode: u8) -> RdpCommand {
            RdpCommand::Input(vec![FastPathInputEvent::KeyboardEvent(
                KeyboardFlags::empty(),
                scancode,
            )])
        }

        let session_id = "checkpoint-session";
        let mut settings =
            ResolvedSettings::from_payload(&crate::rdp::RdpSettingsPayload::default(), 4, 4);
        settings.reconnect_on_network_loss = true;
        settings.reconnect_base_delay = Duration::ZERO;
        settings.reconnect_max_delay = Duration::ZERO;
        let emitter: DynEventEmitter = Arc::new(RecordingEmitter::default());
        let stats = Arc::new(RdpSessionStats::new());
        let frame_store = SharedFrameStore::new();
        let (sender, mut receiver) = create_wake_channel().expect("wake channel");
        let (log_tx, _log_rx) = std::sync::mpsc::sync_channel(RDP_LOG_CHANNEL_CAPACITY);

        sender
            .send(RdpCommand::SignOut)
            .expect("before TCP durable");
        sender.send(input(1)).expect("before TCP input");

        let establish_sender = sender.clone();
        let backoff_sender = sender.clone();
        let mut establish_attempt = 0usize;
        let mut active_attempt = 0usize;
        let mut backoff_attempt = 0usize;
        let mut executed = Vec::new();

        let result = run_reconnect_loop(
            session_id,
            &settings,
            &emitter,
            &mut receiver,
            &stats,
            &frame_store,
            &log_tx,
            |cmd_rx| {
                establish_attempt += 1;
                if establish_attempt == 1 {
                    establish_sender
                        .send(RdpCommand::ClipboardPaste)
                        .expect("after TCP durable");
                    establish_sender.send(input(2)).expect("after TCP input");
                    assert_eq!(
                        preserve_at_transport_checkpoint(session_id, "after TCP", cmd_rx),
                        CheckpointStatus::Continue
                    );

                    establish_sender
                        .send(RdpCommand::ToggleFeature {
                            feature: "clipboard".to_string(),
                            enabled: false,
                        })
                        .expect("before CredSSP durable");
                    establish_sender
                        .send(input(3))
                        .expect("before CredSSP input");
                    assert_eq!(
                        preserve_at_transport_checkpoint(session_id, "before CredSSP", cmd_rx),
                        CheckpointStatus::Continue
                    );

                    // This input lands after the final internal handshake
                    // checkpoint. The loop's post-establish fence must drop it.
                    establish_sender
                        .send(RdpCommand::DetachViewer)
                        .expect("handshake-tail durable");
                    establish_sender
                        .send(input(4))
                        .expect("handshake-tail input");
                }
                Ok(establish_attempt)
            },
            |_session, cmd_rx| {
                active_attempt += 1;
                loop {
                    match cmd_rx.try_recv() {
                        Ok(RdpCommand::SignOut) => executed.push("before_tcp"),
                        Ok(RdpCommand::ClipboardPaste) => executed.push(if active_attempt == 1 {
                            "after_tcp"
                        } else {
                            "backoff"
                        }),
                        Ok(RdpCommand::ToggleFeature {
                            feature,
                            enabled: false,
                        }) if feature == "clipboard" => executed.push("before_credssp"),
                        Ok(RdpCommand::DetachViewer) => executed.push("handshake_tail"),
                        Ok(RdpCommand::Input(_)) => panic!("checkpoint input must never replay"),
                        Ok(other) => panic!(
                            "unexpected command at active checkpoint test: {}",
                            std::mem::discriminant(&other)
                                == std::mem::discriminant(&RdpCommand::Shutdown)
                        ),
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => {
                            panic!("sender remains live")
                        }
                    }
                }
                if active_attempt == 1 {
                    SessionLoopExit::NetworkError("test transport loss".to_string())
                } else {
                    SessionLoopExit::Shutdown
                }
            },
            |cmd_rx, _delay| {
                backoff_attempt += 1;
                backoff_sender
                    .send(RdpCommand::ClipboardPaste)
                    .expect("backoff durable");
                backoff_sender.send(input(5)).expect("backoff input");
                assert_eq!(
                    preserve_at_transport_checkpoint(session_id, "reconnect backoff", cmd_rx),
                    CheckpointStatus::Continue
                );
                Ok(())
            },
        );

        assert!(
            result.is_ok(),
            "checkpoint loop should stop cleanly: {result:?}"
        );
        assert_eq!(establish_attempt, 2);
        assert_eq!(active_attempt, 2);
        assert_eq!(backoff_attempt, 1);
        assert_eq!(
            executed,
            vec!["before_tcp", "before_credssp", "handshake_tail",]
        );
    }

    #[test]
    fn shutdown_preempts_durable_work_before_transport_establishment() {
        use crate::rdp::frame_store::SharedFrameStore;
        use crate::rdp::wake_channel::create_wake_channel;

        let settings =
            ResolvedSettings::from_payload(&crate::rdp::RdpSettingsPayload::default(), 4, 4);
        let emitter: DynEventEmitter = Arc::new(RecordingEmitter::default());
        let stats = Arc::new(RdpSessionStats::new());
        let frame_store = SharedFrameStore::new();
        let (sender, mut receiver) = create_wake_channel().expect("wake channel");
        let (log_tx, _log_rx) = std::sync::mpsc::sync_channel(RDP_LOG_CHANNEL_CAPACITY);
        sender.send(RdpCommand::SignOut).expect("durable work");
        sender
            .send(RdpCommand::Shutdown)
            .expect("shutdown bypasses queue");
        let mut establish_called = false;

        let result = run_reconnect_loop(
            "shutdown-checkpoint",
            &settings,
            &emitter,
            &mut receiver,
            &stats,
            &frame_store,
            &log_tx,
            |_cmd_rx| {
                establish_called = true;
                Ok(())
            },
            |_session, _cmd_rx| SessionLoopExit::Shutdown,
            |_cmd_rx, _delay| Ok(()),
        );

        assert!(result
            .expect_err("shutdown checkpoint should cancel establishment")
            .to_string()
            .contains("session_shutdown"));
        assert!(!establish_called);
    }

    fn key(scancode: u8) -> FastPathInputEvent {
        FastPathInputEvent::KeyboardEvent(
            crate::ironrdp::pdu::input::fast_path::KeyboardFlags::empty(),
            scancode,
        )
    }

    fn credential(units: usize) -> (CredentialInputRequest, CredentialInputReceipt) {
        let text = credential_text_input(&"s".repeat(units)).expect("synthetic credential text");
        credential_input_request(text)
    }

    /// What reached the wire, in order: the scancodes of one ordinary PDU, or
    /// the number of PDUs one credential was typed in.
    #[derive(Debug, PartialEq)]
    enum Sent {
        Events(Vec<u8>),
        Credential { pdus: usize },
    }

    fn send_all(input: &mut DrainedInput) -> Vec<Sent> {
        input
            .in_arrival_order()
            .map(|queued| match queued {
                QueuedInput::Events(events) => {
                    // The session's encoder refuses a run it cannot put in one PDU.
                    crate::ironrdp::pdu::input::fast_path::FastPathInput::new(events.to_vec())
                        .expect("one fast-path input PDU");
                    Sent::Events(
                        events
                            .iter()
                            .map(|event| match event {
                                FastPathInputEvent::KeyboardEvent(_, scancode) => *scancode,
                                _ => panic!("ordinary test input is scancodes"),
                            })
                            .collect(),
                    )
                }
                QueuedInput::Credential(request) => {
                    let mut pdus = 0;
                    let written = request.write(|_| {
                        pdus += 1;
                        Ok(())
                    });
                    assert!(matches!(written, CredentialInputWrite::Complete { .. }));
                    Sent::Credential { pdus }
                }
            })
            .collect()
    }

    #[test]
    fn ordinary_input_that_fits_one_pdu_is_still_sent_as_one_batch() {
        let mut input = DrainedInput::default();
        input.push_events(vec![key(1), key(2)]);
        input.push_events(vec![key(3)]);
        input.push_events((4..=255).map(key).collect());

        assert_eq!(send_all(&mut input), [Sent::Events((1..=255).collect())]);
        assert_eq!(input.dropped_events, 0);
    }

    #[test]
    fn ordinary_input_over_the_pdu_limit_goes_out_as_consecutive_pdus() {
        let scancodes: Vec<u8> = (0..600u32).map(|index| (index % 251) as u8).collect();
        let mut input = DrainedInput::default();
        // One command may carry any number of events while the backlog has room.
        input.push_events(scancodes.iter().copied().map(key).collect());

        assert_eq!(
            send_all(&mut input),
            [
                Sent::Events(scancodes[..255].to_vec()),
                Sent::Events(scancodes[255..510].to_vec()),
                Sent::Events(scancodes[510..].to_vec()),
            ]
        );
    }

    #[tokio::test]
    async fn the_backlog_limit_sheds_ordinary_input_but_never_a_credential() {
        let mut input = DrainedInput::default();
        for index in 0..INPUT_BACKLOG_LIMIT {
            input.push_events(vec![key((index % 251) as u8)]);
        }
        let (request, receipt) = credential(300);
        input.push_credential(request);
        input.push_events(vec![key(7), key(8)]);
        assert_eq!(
            input.dropped_events, 2,
            "ordinary input past the limit is still shed"
        );

        let sent = send_all(&mut input);
        assert_eq!(
            sent.iter()
                .map(|sent| match sent {
                    Sent::Events(events) => events.len(),
                    Sent::Credential { .. } => 0,
                })
                .collect::<Vec<_>>(),
            [255, 255, 2, 0]
        );
        assert_eq!(sent[3], Sent::Credential { pdus: 3 });
        assert_eq!(receipt.wait(Duration::from_secs(5)).await, Ok(()));
    }

    #[tokio::test]
    async fn a_credential_is_typed_whole_between_the_input_around_it() {
        let mut input = DrainedInput::default();
        input.push_events(vec![key(1), key(2)]);
        let (first, first_receipt) = credential(300);
        input.push_credential(first);
        input.push_events(vec![key(3)]);
        let (second, second_receipt) = credential(128);
        input.push_credential(second);
        // Back to back with the one before it: two typing operations never mix.
        let (third, third_receipt) = credential(1);
        input.push_credential(third);
        input.push_events(vec![key(4), key(5)]);

        assert_eq!(
            send_all(&mut input),
            [
                Sent::Events(vec![1, 2]),
                Sent::Credential { pdus: 3 },
                Sent::Events(vec![3]),
                Sent::Credential { pdus: 2 },
                Sent::Credential { pdus: 1 },
                Sent::Events(vec![4, 5]),
            ]
        );
        for receipt in [first_receipt, second_receipt, third_receipt] {
            assert_eq!(receipt.wait(Duration::from_secs(5)).await, Ok(()));
        }
    }

    #[tokio::test]
    async fn a_send_that_stops_early_leaves_later_credentials_untyped_and_their_senders_told() {
        let mut input = DrainedInput::default();
        let (first, first_receipt) = credential(300);
        input.push_credential(first);
        input.push_events(vec![key(1)]);
        let (second, second_receipt) = credential(300);
        input.push_credential(second);

        // The session loop returns as soon as the transport fails.
        let mut offered = 0;
        let mut order = input.in_arrival_order();
        let Some(QueuedInput::Credential(request)) = order.next() else {
            panic!("the first credential comes first");
        };
        let written = request.write(|_| {
            offered += 1;
            if offered == 2 {
                return Err(io::ErrorKind::ConnectionReset.into());
            }
            Ok(())
        });
        assert!(matches!(written, CredentialInputWrite::TransportFailed(_)));
        drop(order);

        assert_eq!(offered, 2, "nothing is retried or sent after the failure");
        assert_eq!(
            first_receipt.wait(Duration::from_secs(5)).await,
            Err(CredentialInputFailure::Incomplete {
                written_units: 127,
                total_units: 300,
            })
        );
        let unsent = tokio::time::timeout(
            Duration::from_secs(5),
            second_receipt.wait(Duration::from_secs(600)),
        )
        .await
        .expect("its sender is answered without waiting for the pickup timeout");
        assert_eq!(unsent, Err(CredentialInputFailure::NotSent));
    }

    #[tokio::test]
    async fn input_handed_to_a_dead_transport_is_not_taken_for_sent() {
        /// Like rustls: accepts the bytes, reports the socket's verdict later.
        #[derive(Default)]
        struct Deferred {
            written: Vec<u8>,
            flushes: usize,
            verdict: Option<io::ErrorKind>,
        }
        impl io::Write for Deferred {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.written.extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                self.flushes += 1;
                self.verdict.map_or(Ok(()), |kind| Err(kind.into()))
            }
        }

        let mut healthy = Deferred::default();
        assert!(write_and_flush(&mut healthy, &[1, 2, 3]).is_ok());
        assert_eq!(healthy.written, [1, 2, 3]);
        assert_eq!(healthy.flushes, 1);

        let mut dead = Deferred {
            verdict: Some(io::ErrorKind::ConnectionReset),
            ..Deferred::default()
        };
        assert_eq!(
            write_and_flush(&mut dead, &[1]).unwrap_err().kind(),
            io::ErrorKind::ConnectionReset
        );

        // Back-pressure keeps the bytes queued in order; it is not a failure.
        for kind in [io::ErrorKind::WouldBlock, io::ErrorKind::TimedOut] {
            let mut congested = Deferred {
                verdict: Some(kind),
                ..Deferred::default()
            };
            assert!(write_and_flush(&mut congested, &[1]).is_ok());
        }

        // The first complete PDU was accepted by write_all before flush
        // failed. Delivery is unknown, even with zero completed PDUs; never
        // tell the caller that nothing was typed, and never try it again.
        let mut uncertain = Deferred {
            verdict: Some(io::ErrorKind::ConnectionReset),
            ..Deferred::default()
        };
        let (request, receipt) = credential(300);
        assert!(matches!(
            request.write(|pdu| write_and_flush(&mut uncertain, pdu)),
            CredentialInputWrite::TransportFailed(_)
        ));
        let _: crate::ironrdp::pdu::input::fast_path::FastPathInput =
            crate::ironrdp_core::decode(&uncertain.written).expect("one complete accepted PDU");
        assert_eq!(uncertain.flushes, 1, "no retry or subsequent PDU");
        let outcome = receipt.wait(Duration::from_secs(5)).await;
        assert_eq!(
            outcome,
            Err(CredentialInputFailure::Incomplete {
                written_units: 0,
                total_units: 300,
            })
        );
        let message = outcome.unwrap_err().to_string();
        assert!(message.contains("delivery of the interrupted PDU is unknown"));
        assert!(!message.contains("nothing was typed"));
    }

    #[tokio::test]
    async fn a_credential_accepted_during_the_handshake_is_never_typed_after_it() {
        use crate::rdp::frame_store::SharedFrameStore;
        use crate::rdp::wake_channel::create_wake_channel;

        let settings =
            ResolvedSettings::from_payload(&crate::rdp::RdpSettingsPayload::default(), 4, 4);
        let emitter: DynEventEmitter = Arc::new(RecordingEmitter::default());
        let stats = Arc::new(RdpSessionStats::new());
        let frame_store = SharedFrameStore::new();
        let (sender, mut receiver) = create_wake_channel().expect("wake channel");
        let (log_tx, _log_rx) = std::sync::mpsc::sync_channel(RDP_LOG_CHANNEL_CAPACITY);
        let (request, receipt) = credential(300);
        let mut accepted_mid_handshake = Some(request);

        let result = run_reconnect_loop(
            "credential-checkpoint",
            &settings,
            &emitter,
            &mut receiver,
            &stats,
            &frame_store,
            &log_tx,
            |_cmd_rx| {
                // Accepted after the handshake's last internal checkpoint.
                if let Some(request) = accepted_mid_handshake.take() {
                    sender
                        .send(RdpCommand::CredentialInput(request))
                        .expect("the queue accepts it");
                }
                Ok(())
            },
            |_session, cmd_rx| {
                loop {
                    match cmd_rx.try_recv() {
                        Ok(RdpCommand::CredentialInput(_)) => {
                            panic!("a credential aimed at an earlier screen must never replay")
                        }
                        Ok(_) => {}
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => {
                            panic!("sender remains live")
                        }
                    }
                }
                SessionLoopExit::Shutdown
            },
            |_cmd_rx, _delay| Ok(()),
        );

        assert!(result.is_ok(), "the loop should stop cleanly: {result:?}");
        let reported = tokio::time::timeout(
            Duration::from_secs(5),
            receipt.wait(Duration::from_secs(600)),
        )
        .await
        .expect("the sender is answered at the fence, not at its timeout");
        assert_eq!(reported, Err(CredentialInputFailure::NotSent));
    }
}

#[cfg(test)]
mod clipboard_order_tests {
    use super::*;
    #[test]
    fn queued_paste_input_reaches_transport_before_next_clipboard_offer() {
        let mut input = DrainedInput::default();
        input.push_events(vec![FastPathInputEvent::KeyboardEvent(
            crate::ironrdp::pdu::input::fast_path::KeyboardFlags::empty(),
            0x2f,
        )]);
        let (sender, _receipt) = tokio::sync::oneshot::channel();
        let next = RdpCommand::ClipboardPublish(clipboard::ClipboardPublication::new(
            "second".into(),
            sender,
        ));
        assert!(input.blocks_clipboard_replacement(&next));
        let delivered = input.in_arrival_order().count();
        assert_eq!(delivered, 1);
        input.clear();
        assert!(!input.blocks_clipboard_replacement(&next));
    }
}
