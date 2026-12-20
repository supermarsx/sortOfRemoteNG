use chrono::Utc;
use secrecy::{ExposeSecret, SecretString};
use socket2::{SockRef, TcpKeepalive};
use sorng_core::events::DynEventEmitter;
use ssh2::{ErrorCode as SshErrorCode, KeyboardInteractivePrompt, MethodType, Prompt, Session};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
#[cfg(windows)]
use std::os::windows::io::AsRawSocket;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream as AsyncTcpStream;
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use super::automation::process_automation_output;
use super::highlighting::process_highlight_output;
use super::output_state::{
    append_terminal_output, cleanup_session_output_state, ensure_terminal_buffer,
    StreamingUtf8Decoder,
};
use super::recording::{record_input, record_output, record_resize};
#[cfg(test)]
use super::shell_runtime::DEFAULT_MAX_ACTIVE_SSH_SHELLS;
use super::shell_runtime::{
    process_shell_admission, shell_mailbox, ShellAdmission, ShellCleanupTarget, ShellCompletion,
    ShellMailboxLimits, ShellWorkerCompletionGuard, ShellWorkerOutcome,
};
use super::types::*;
use super::PENDING_HOST_KEY_PROMPTS;

#[cfg(test)]
#[path = "proxy_chain_contract_tests.rs"]
mod proxy_chain_contract_tests;

#[path = "establishment_diagnostics.rs"]
mod establishment_diagnostics;
pub use establishment_diagnostics::SshEstablishmentOrigin;

#[path = "transport_resilience.rs"]
mod transport_resilience;
use transport_resilience::{
    classify_io_error, classify_ssh2_error, keepalive_step, FailureTracker, KeepaliveAction,
    RetryDecision, SshErrorClass, KEEPALIVE_RETRY, SHELL_READ_RETRY,
};

#[path = "forward_relay.rs"]
mod forward_relay;
pub(crate) use forward_relay::ChannelOpenGate;
use forward_relay::{relay_nonblocking, ForwardChannel, RelayOwner, SessionOperation};

/// Bounded capacity, in 32 KiB relay chunks, for each direction of an SSH
/// port-forward / tunnel byte relay. 32 * 32 KiB = 1 MiB in flight per direction
/// per forward: large enough to keep the SSH channel and TCP window busy, but a
/// hard ceiling so a fast producer with a slow consumer applies backpressure
/// instead of growing process memory without bound (see t40-e7 F1).
const RELAY_CHANNEL_CAPACITY: usize = 32;
const DEFAULT_TCP_KEEPALIVE_INTERVAL_SECS: u64 = 60;
const MAX_TCP_KEEPALIVE_PROBES: u32 = 255;
const LIBSSH2_ERROR_EAGAIN: i32 = -37;
const SHELL_STOP_TIMEOUT: Duration = Duration::from_secs(5);
const SHELL_INPUT_COMMANDS_PER_TICK: usize = 64;
const SHELL_INPUT_BYTES_PER_TICK: usize = 64 * 1024;
const SCRIPT_EXECUTION_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS: u32 = 5_000;
const SCRIPT_OUTPUT_LIMIT_BYTES: usize = 4 * 1024 * 1024;
const SCRIPT_OUTPUT_LIMIT_ERROR: &str = "Remote script output exceeded the 4 MiB safety limit";
const SCRIPT_OUTPUT_READ_POLL_INTERVAL: Duration = Duration::from_millis(2);

fn establishment_transport_cause(error: &std::io::Error) -> &'static str {
    // Preserve the application's Rust 1.77 source compatibility: these two
    // ErrorKind variants were stabilized later. Match only known OS codes.
    #[cfg(windows)]
    let unreachable = (10051, 10065);
    #[cfg(target_os = "linux")]
    let unreachable = (101, 113);
    #[cfg(target_os = "macos")]
    let unreachable = (51, 65);
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    if let Some(code) = error.raw_os_error() {
        if code == unreachable.0 {
            return "network-unreachable";
        }
        if code == unreachable.1 {
            return "host-unreachable";
        }
    }
    match error.kind() {
        ErrorKind::ConnectionRefused => "connection-refused",
        ErrorKind::PermissionDenied => "permission-denied",
        ErrorKind::TimedOut => "timed-out",
        ErrorKind::AddrNotAvailable => "address-unavailable",
        _ => "other",
    }
}

fn establishment_transport_error(error: &std::io::Error) -> String {
    format!(
        "Failed to connect to SSH establishment endpoint: [{}] {error}",
        establishment_transport_cause(error)
    )
}

/// Hard process-wide ceiling for SSH sessions that are either establishing or
/// retained. This is intentionally aligned with the native shell ceiling: a
/// connection without a shell is cheaper, but it still owns sockets, libssh2
/// state, credentials, tunnel metadata, and keepalive work.
pub const MAX_ACTIVE_OR_PENDING_SSH_SESSIONS: usize = 128;

/// Hard process-wide ceiling for concurrent DNS/TCP/proxy/libssh2 connection
/// workers. Establishment can block in native libraries, so this is
/// deliberately smaller than the retained-session ceiling.
pub const MAX_CONCURRENT_SSH_HANDSHAKES: usize = 16;

/// Maximum retained configuration payload for one active or pending SSH
/// connection. Public JSON plus serde-skipped secret bytes are both counted.
pub const MAX_SSH_RETAINED_CONFIG_BYTES: usize = 256 * 1024;

/// Aggregate retained SSH configuration budget across the process.
pub const MAX_SSH_RETAINED_CONFIG_BUDGET_BYTES: usize =
    MAX_ACTIVE_OR_PENDING_SSH_SESSIONS * MAX_SSH_RETAINED_CONFIG_BYTES;

const DEFAULT_SSH_ESTABLISHMENT_TIMEOUT: Duration = Duration::from_secs(15);
const MIN_SSH_ESTABLISHMENT_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_SSH_ESTABLISHMENT_TIMEOUT: Duration = Duration::from_secs(120);
const MIN_SSH_HOP_TIMEOUT: Duration = Duration::from_millis(100);
const MAX_SSH_HOP_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CONCURRENT_SSH_LOCAL_PHASES: usize = 4;
const MAX_HTTP_PROXY_RESPONSE_LINE_BYTES: usize = 8 * 1024;
const MAX_HTTP_PROXY_RESPONSE_HEADER_BYTES: usize = 64 * 1024;
const HTTP_PROXY_RESPONSE_LIMIT_ERROR: &str =
    "HTTP proxy response headers exceeded the bounded parsing limit";

static SSH_LOCAL_PHASE_ADMISSION: OnceLock<Arc<Semaphore>> = OnceLock::new();

fn ssh_local_phase_admission() -> Arc<Semaphore> {
    Arc::clone(
        SSH_LOCAL_PHASE_ADMISSION
            .get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_SSH_LOCAL_PHASES))),
    )
}

async fn read_bounded_http_proxy_line<R>(
    reader: &mut R,
    consumed_header_bytes: &mut usize,
) -> Result<Vec<u8>, String>
where
    R: AsyncBufRead + Unpin,
{
    let mut line = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| "Failed to read HTTP proxy response".to_string())?;
        if available.is_empty() {
            return Err("HTTP proxy response ended before headers completed".to_string());
        }
        let take = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |index| index + 1);
        if line.len().saturating_add(take) > MAX_HTTP_PROXY_RESPONSE_LINE_BYTES
            || consumed_header_bytes.saturating_add(take) > MAX_HTTP_PROXY_RESPONSE_HEADER_BYTES
        {
            return Err(HTTP_PROXY_RESPONSE_LIMIT_ERROR.to_string());
        }
        line.extend_from_slice(&available[..take]);
        reader.consume(take);
        *consumed_header_bytes += take;
        if line.last() == Some(&b'\n') {
            return Ok(line);
        }
    }
}

pub(crate) struct ZeroingCommandInput(Vec<u8>);

const HTTPS_SSH_PROXY_UNSUPPORTED: &str =
    "HTTPS proxy TLS transport is not supported for this SSH route";

fn require_supported_ssh_proxy(proxy: &ProxyConfig) -> Result<(), String> {
    if matches!(proxy.proxy_type, ProxyType::Https) {
        return Err(HTTPS_SSH_PROXY_UNSUPPORTED.into());
    }
    Ok(())
}

fn split_ssh_proxy_target(target: &str) -> Result<(String, u16), String> {
    let (host, port) = target.rsplit_once(':').ok_or("Invalid proxy target")?;
    let host = if host.starts_with('[') || host.ends_with(']') {
        host.strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .ok_or("Invalid proxy target")?
    } else {
        host
    };
    let port: u16 = port.parse().map_err(|_| "Invalid proxy target port")?;
    if host.is_empty()
        || host.len() > 255
        || port == 0
        || host.chars().any(|c| c.is_control() || c.is_whitespace())
        || host.contains(['/', '\\', '@', '?', '#', '[', ']', '"', '\''])
        || (host.contains(':') && host.parse::<std::net::Ipv6Addr>().is_err())
    {
        return Err("Invalid proxy target".into());
    }
    Ok((host.into(), port))
}

fn async_proxy_stream(stream: TcpStream) -> Result<AsyncTcpStream, String> {
    stream
        .set_nonblocking(true)
        .map_err(|_| "Failed to configure proxy stream")?;
    AsyncTcpStream::from_std(stream).map_err(|_| "Failed to configure proxy stream".into())
}

impl Drop for ZeroingCommandInput {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

fn remote_environment_set_failure_message(key: &str, error: &impl std::fmt::Display) -> String {
    format!(
        "Failed to set remote environment variable '{}': {} (value omitted)",
        key, error
    )
}

#[cfg(test)]
mod secret_logging_tests {
    use super::remote_environment_set_failure_message;

    #[test]
    fn remote_environment_failure_diagnostic_omits_the_value() {
        let secret_value = "remote-env-secret-that-must-not-be-logged";
        let message =
            remote_environment_set_failure_message("DEPLOY_TOKEN", &"server rejected setenv");

        assert!(message.contains("DEPLOY_TOKEN"));
        assert!(message.contains("server rejected setenv"));
        assert!(!message.contains(secret_value));
        assert!(message.contains("value omitted"));
    }
}

lazy_static::lazy_static! {
    /// `ssh2::KnownHosts::write_file` rewrites the complete file rather than
    /// merging with concurrent writers. Serialize every read/check and
    /// read-modify-write sequence across all retained integration services.
    static ref KNOWN_HOSTS_FILE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
}

fn lock_known_hosts_file() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    KNOWN_HOSTS_FILE_LOCK
        .lock()
        .map_err(|_| "Failed to lock known_hosts file access".to_string())
}

fn normalized_keepalive_interval(interval_secs: Option<u64>) -> Duration {
    Duration::from_secs(
        interval_secs
            .filter(|interval| *interval > 0)
            .unwrap_or(DEFAULT_TCP_KEEPALIVE_INTERVAL_SECS)
            .min(u32::MAX as u64),
    )
}

fn normalized_keepalive_probes(probes: u32) -> u32 {
    probes.clamp(1, MAX_TCP_KEEPALIVE_PROBES)
}

fn tcp_keepalive_parameters(interval: Duration, _probes: u32) -> TcpKeepalive {
    let keepalive = TcpKeepalive::new().with_time(interval);

    #[cfg(any(
        target_os = "android",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "fuchsia",
        target_os = "illumos",
        target_os = "ios",
        target_os = "visionos",
        target_os = "linux",
        target_os = "macos",
        target_os = "netbsd",
        target_os = "tvos",
        target_os = "watchos",
        target_os = "windows",
        target_os = "cygwin",
    ))]
    let keepalive = keepalive.with_interval(interval);

    #[cfg(any(
        target_os = "android",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "fuchsia",
        target_os = "illumos",
        target_os = "ios",
        target_os = "visionos",
        target_os = "linux",
        target_os = "macos",
        target_os = "netbsd",
        target_os = "tvos",
        target_os = "watchos",
        target_os = "cygwin",
    ))]
    let keepalive = keepalive.with_retries(normalized_keepalive_probes(_probes));

    keepalive
}

#[cfg(windows)]
fn configure_windows_keepalive_retries(stream: &TcpStream, probes: u32) -> std::io::Result<()> {
    use windows_sys::Win32::Networking::WinSock::{
        setsockopt, IPPROTO_TCP, SOCKET_ERROR, TCP_KEEPCNT,
    };

    let probes = normalized_keepalive_probes(probes);
    let result = unsafe {
        setsockopt(
            stream.as_raw_socket() as usize,
            IPPROTO_TCP,
            TCP_KEEPCNT,
            (&probes as *const u32).cast(),
            std::mem::size_of_val(&probes) as i32,
        )
    };
    if result == SOCKET_ERROR {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn configure_tcp_options(stream: &TcpStream, config: &SshConnectionConfig) {
    if let Err(error) = stream.set_nodelay(config.tcp_no_delay) {
        log::warn!(
            "Failed to configure TCP_NODELAY for {}:{}: {}",
            config.host,
            config.port,
            error
        );
    }

    let socket = SockRef::from(stream);
    if !config.tcp_keepalive {
        if let Err(error) = socket.set_keepalive(false) {
            log::warn!(
                "Failed to disable TCP keepalive for {}:{}: {}",
                config.host,
                config.port,
                error
            );
        }
        return;
    }

    if let Err(error) = socket.set_keepalive(true) {
        log::warn!(
            "Failed to enable TCP keepalive for {}:{}: {}",
            config.host,
            config.port,
            error
        );
        return;
    }

    let interval = normalized_keepalive_interval(config.keep_alive_interval);
    let keepalive = tcp_keepalive_parameters(interval, config.keepalive_probes);
    if let Err(error) = socket.set_tcp_keepalive(&keepalive) {
        // Keepalive tuning is an availability aid, not a prerequisite for a
        // secure SSH transport. Preserve connectivity on platforms that reject
        // one of the optional socket parameters, but make the degraded state
        // observable instead of silently ignoring it.
        log::warn!(
            "Failed to configure TCP keepalive for {}:{}: {}",
            config.host,
            config.port,
            error
        );
    }

    #[cfg(windows)]
    if let Err(error) = configure_windows_keepalive_retries(stream, config.keepalive_probes) {
        // socket2 0.5 configures Windows keepalive time/interval through
        // SIO_KEEPALIVE_VALS but does not expose TCP_KEEPCNT. Windows itself
        // supports TCP_KEEPCNT from Windows 10 version 1703. Older kernels keep
        // their system probe count, so state that limitation rather than
        // claiming the requested value was applied.
        log::warn!(
            "Windows could not apply TCP keepalive probe count {} for {}:{}; \
             the operating-system default remains active: {}",
            normalized_keepalive_probes(config.keepalive_probes),
            config.host,
            config.port,
            error
        );
    }
}

fn is_transient_keepalive_error(error: &ssh2::Error) -> bool {
    matches!(error.code(), SshErrorCode::Session(LIBSSH2_ERROR_EAGAIN))
}

fn host_key_type_label(host_key_type: ssh2::HostKeyType) -> &'static str {
    match host_key_type {
        ssh2::HostKeyType::Rsa => "ssh-rsa",
        ssh2::HostKeyType::Dss => "ssh-dss",
        ssh2::HostKeyType::Ecdsa256 => "ecdsa-sha2-nistp256",
        ssh2::HostKeyType::Ecdsa384 => "ecdsa-sha2-nistp384",
        ssh2::HostKeyType::Ecdsa521 => "ecdsa-sha2-nistp521",
        ssh2::HostKeyType::Ed25519 => "ssh-ed25519",
        _ => "unknown",
    }
}

fn host_key_bits(raw_key: &[u8], host_key_type: ssh2::HostKeyType) -> Option<u32> {
    match host_key_type {
        ssh2::HostKeyType::Rsa => Some((raw_key.len() as u32).saturating_mul(8)),
        ssh2::HostKeyType::Ed25519 => Some(256),
        ssh2::HostKeyType::Ecdsa256 => Some(256),
        ssh2::HostKeyType::Ecdsa384 => Some(384),
        ssh2::HostKeyType::Ecdsa521 => Some(521),
        _ => None,
    }
}

fn build_host_key_info(raw_key: &[u8], host_key_type: ssh2::HostKeyType) -> SshHostKeyInfo {
    use base64::Engine;
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    hasher.update(raw_key);

    SshHostKeyInfo {
        fingerprint: hex::encode(hasher.finalize()),
        key_type: Some(host_key_type_label(host_key_type).to_string()),
        key_bits: host_key_bits(raw_key, host_key_type),
        public_key: Some(base64::engine::general_purpose::STANDARD.encode(raw_key)),
    }
}

struct HostKeyPersistenceContext<'a> {
    config: &'a SshConnectionConfig,
    known_hosts_path: &'a str,
    host_key: &'a [u8],
    /// The same key, in the shape the Trust Center stores (t62).
    host_key_info: &'a SshHostKeyInfo,
    key_type: ssh2::HostKeyType,
    replace_existing: bool,
}

fn known_host_entry_name(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{}]:{}", host, port)
    }
}

fn known_host_cleanup_names(host: &str, port: u16) -> Vec<String> {
    if port == 22 {
        vec![host.to_string(), format!("[{}]:22", host)]
    } else {
        vec![format!("[{}]:{}", host, port)]
    }
}

pub(crate) fn known_host_key_format(host_key_type: ssh2::HostKeyType) -> ssh2::KnownHostKeyFormat {
    host_key_type.into()
}

fn read_known_hosts_if_present(
    known_hosts: &mut ssh2::KnownHosts,
    path: &Path,
) -> Result<(), String> {
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => known_hosts
            .read_file(path, ssh2::KnownHostFileKind::OpenSSH)
            .map(|_| ())
            .map_err(|error| {
                format!(
                    "Failed to read known_hosts file {}: {error}",
                    path.display()
                )
            }),
        Ok(_) => Err(format!(
            "Failed to read known_hosts file {}: path is not a regular file",
            path.display()
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Failed to inspect known_hosts file {}: {error}",
            path.display()
        )),
    }
}

// ── Trust Center integration for SSH host keys (t62) ────────────────────────
//
// The per-database Trust Center (`databases/<id>.trust.json`, written through
// the SDBF ladder and encrypted with the database) is the authority for SSH
// host keys. OpenSSH's `~/.ssh/known_hosts` keeps two jobs:
//
//   * it is an **import source** — a host the user already trusts in OpenSSH is
//     adopted into the Trust Center on first contact instead of prompting; and
//   * unless the connection sets `also_write_known_hosts = false`, it still
//     receives every accepted key, so the system `ssh` client keeps working
//     exactly as it did before this change.
//
// Every lookup fails closed: with no database open there is no answer, and the
// verifier refuses rather than silently falling back to `known_hosts`.
pub(crate) mod host_key_trust {
    use super::SshHostKeyInfo;
    use chrono::Utc;
    use sorng_storage::trust_store::{
        Identity, SshHostKeyIdentity, SyncTrustStore, TrustVerifyResult,
    };

    /// Trust Center record type for SSH host keys. Shared with the frontend
    /// (`useWebTerminal.ts` writes the same `"ssh"` records) and with SFTP/SCP,
    /// so one accepted key covers every SSH-family protocol for that endpoint.
    pub(crate) const RECORD_TYPE: &str = "ssh";

    /// What the Trust Center says about a presented host key.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum TrustState {
        /// A stored record matches — accept without prompting.
        Trusted,
        /// Nothing stored yet — fall through to `known_hosts`, then the prompt.
        Unknown,
        /// Stored and matching, but the policy wants the user to re-confirm
        /// (trust expired, threshold not met, out-of-band verification
        /// pending). Never auto-accepted, and deliberately *not* satisfiable by
        /// a `known_hosts` hit — that would defeat the policy.
        NeedsConfirmation,
        /// A stored record disagrees with the presented key. This outranks
        /// `known_hosts`: a match there does not clear an in-database mismatch.
        Changed,
        /// The record is revoked — refuse outright, with no prompt offered.
        Revoked,
    }

    /// Trust Center record key for an SSH endpoint.
    pub(crate) fn trust_host(host: &str, port: u16) -> String {
        format!("{host}:{port}")
    }

    /// Build the stored identity from the key libssh2 presented. The
    /// fingerprint is the SHA-256 of the raw key in hex, exactly as
    /// `build_host_key_info` computes it for the prompt payload, so the record
    /// the frontend writes and the record written here are the same record.
    pub(crate) fn identity(info: &SshHostKeyInfo) -> Identity {
        let now = Utc::now().to_rfc3339();
        Identity::Ssh(SshHostKeyIdentity {
            fingerprint: info.fingerprint.clone(),
            key_type: info.key_type.clone(),
            key_bits: info.key_bits,
            first_seen: now.clone(),
            last_seen: now,
            public_key: info.public_key.clone(),
            algorithms_offered: Vec::new(),
        })
    }

    /// Map a verify result onto the action the SSH verifier should take.
    /// Anything that is not an exact, live, unrevoked match is funnelled into a
    /// path that ends in a user decision or a refusal — never a silent accept.
    pub(crate) fn classify(result: &TrustVerifyResult) -> TrustState {
        match result {
            TrustVerifyResult::Trusted => TrustState::Trusted,
            TrustVerifyResult::FirstUse {
                requires_approval: true,
                ..
            } => TrustState::NeedsConfirmation,
            TrustVerifyResult::FirstUse { .. } => TrustState::Unknown,
            TrustVerifyResult::Revoked { .. } => TrustState::Revoked,
            TrustVerifyResult::Mismatch { .. }
            | TrustVerifyResult::ChainMismatch { .. }
            | TrustVerifyResult::RotationGrace { .. } => TrustState::Changed,
            TrustVerifyResult::Expired { .. }
            | TrustVerifyResult::PendingThreshold { .. }
            | TrustVerifyResult::PendingVerification { .. } => TrustState::NeedsConfirmation,
        }
    }

    /// Ask the Trust Center about this host key.
    pub(crate) fn verify(
        host: &str,
        port: u16,
        info: &SshHostKeyInfo,
    ) -> Result<TrustState, String> {
        SyncTrustStore::shared()
            .verify_identity_blocking(&trust_host(host, port), RECORD_TYPE, identity(info))
            .map(|result| classify(&result))
            .map_err(|error| unavailable_error(host, &error))
    }

    /// Memorize an accepted host key.
    ///
    /// `user_approved` is `false` for keys adopted from `known_hosts` (the user
    /// approved them in OpenSSH, not here) and `true` for keys the in-app
    /// prompt accepted. The distinction is what `TrustPolicy::TrustOnVerify`
    /// keys off, so an imported key still asks for confirmation under that
    /// policy while an explicitly accepted one does not.
    ///
    /// Note on `IdentityChangeReason`: a *new* record stores no reason at all
    /// (the field only ever lands in `history`, which starts empty), and both
    /// call sites here only run after the store reported `FirstUse` — i.e. when
    /// no record exists. `Imported` and `Initial` are therefore indistinguishable
    /// on disk, so the blocking API's `Initial` is used unchanged.
    pub(crate) fn record(
        host: &str,
        port: u16,
        info: &SshHostKeyInfo,
        user_approved: bool,
    ) -> Result<(), String> {
        SyncTrustStore::shared()
            .trust_identity_blocking(
                trust_host(host, port),
                RECORD_TYPE.to_string(),
                identity(info),
                user_approved,
            )
            .map_err(|error| unavailable_error(host, &error))
    }

    /// Keep trust unavailability distinct from a changed server key. This is
    /// still fail-closed; only an explicit retry performs verification again.
    /// Never include arbitrary storage errors (paths or damaged contents).
    pub(crate) fn unavailable_error(host: &str, error: &str) -> String {
        let lower = error.to_ascii_lowercase();
        let (reason, recovery) = if lower.contains("encryption storage transition in progress")
            || lower == "encryption key transition in progress"
        {
            ("transition", "Encryption storage is being updated. Wait for the operation to finish, then retry trust verification.")
        } else if lower.contains("requires recovery") || lower.contains("recovery required") {
            ("recovery_required", "Storage recovery is required. Open Settings > Security and complete recovery before retrying. Do not reset or delete trust records.")
        } else if lower.contains("encryption is locked")
            || lower.contains("encryption state is locked")
            || lower.contains("unlock the master key")
            || lower.contains("native storage is locked")
        {
            ("locked", "Encrypted storage is locked. Unlock it in Settings > Security, open or unlock the owning database, then retry trust verification.")
        } else if lower.contains("no active trust database") {
            (
                "database_required",
                "Open or unlock the owning database, then retry trust verification.",
            )
        } else {
            ("unavailable", "Check Settings > Security and the owning database. Retry after storage recovers; if this persists, restart the updated desktop app. Do not reset or delete trust records.")
        };
        format!(
            "SSH_TRUST_UNAVAILABLE[{reason}]: Host key verification stopped for {host}: the Trust Center is unavailable. {recovery} No server key was accepted."
        )
    }
}

/// Default OpenSSH `known_hosts` location, shared by SSH, SFTP and SCP.
///
/// Resolved under the profile-aware SSH home: the OS home in production, the
/// installed `ssh-home` of an isolated profile, which never falls back to the
/// OS home.
fn default_known_hosts_path() -> Result<String, String> {
    default_known_hosts_path_in(sorng_core::ssh_home::home_dir(dirs::home_dir)?)
}

fn default_known_hosts_path_in(home: Option<std::path::PathBuf>) -> Result<String, String> {
    Ok(home
        .ok_or_else(|| "Unable to determine the home directory for known_hosts".to_string())?
        .join(".ssh")
        .join("known_hosts")
        .to_string_lossy()
        .to_string())
}

/// `known_hosts` used by host-key verification when the connection names
/// none, under the same SSH home as [`default_known_hosts_path`].
fn verification_known_hosts_path_in(home: Option<std::path::PathBuf>) -> Result<String, String> {
    Ok(home
        .ok_or_else(|| {
            "Host key verification failed: unable to determine the home directory for known_hosts"
                .to_string()
        })?
        .join(".ssh")
        .join("known_hosts")
        .to_string_lossy()
        .to_string())
}

/// Split a `known_hosts` name field into the endpoints it covers.
///
/// OpenSSH allows a comma-separated pattern list (`host,1.2.3.4`) and brackets
/// the host when the port is not 22 (`[host]:2222`). Patterns (`*`, `?`) and
/// negations (`!host`) address a *set* of hosts, so there is no single endpoint
/// to key a trust record on and they are reported as skipped.
pub(crate) fn parse_known_hosts_name(name: &str) -> Vec<(String, u16)> {
    name.split(',')
        .filter_map(|entry| {
            let entry = entry.trim();
            if entry.is_empty()
                || entry.starts_with('!')
                || entry.contains('*')
                || entry.contains('?')
            {
                return None;
            }
            let (host, port) = match entry.strip_prefix('[') {
                Some(rest) => {
                    let (host, port) = rest.split_once("]:")?;
                    (host, port.parse::<u16>().ok()?)
                }
                None => (entry, 22_u16),
            };
            if host.is_empty() || host.chars().any(char::is_control) {
                return None;
            }
            Some((host.to_string(), port))
        })
        .collect()
}

/// Build the identity of a `known_hosts` entry from its base64 key blob.
///
/// The file records only the key itself, so `key_type`/`key_bits` stay unknown:
/// libssh2 does not surface the algorithm field through `Host`, and guessing it
/// from the blob would risk labelling a record wrongly. The fingerprint — the
/// only field trust decisions actually compare — is exact.
pub(crate) fn known_hosts_entry_info(encoded_key: &str) -> Option<SshHostKeyInfo> {
    use base64::Engine;
    use sha2::{Digest, Sha256};

    let raw = base64::engine::general_purpose::STANDARD
        .decode(encoded_key.trim())
        .ok()?;
    if raw.is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(&raw);
    Some(SshHostKeyInfo {
        fingerprint: hex::encode(hasher.finalize()),
        key_type: None,
        key_bits: None,
        public_key: Some(encoded_key.trim().to_string()),
    })
}

/// Import an OpenSSH `known_hosts` file into the active database's Trust
/// Center (t62, `trust_import_known_hosts`).
///
/// Entries the user already trusts in OpenSSH become Trust Center records so
/// they connect without a prompt. Existing records win: an endpoint that is
/// already in the Trust Center is left alone, so importing can never silently
/// re-trust a key the user revoked or replace one they confirmed in-app.
///
/// `known_hosts` itself is only read — never rewritten.
pub fn import_known_hosts(path: Option<String>) -> Result<KnownHostsImportOutcome, String> {
    let path = match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(path) => path.to_string(),
        None => default_known_hosts_path()?,
    };

    // Compatibility importer uses the same bounded, marker-aware parser as
    // preview. Revocations must never become newly trusted leaf identities.
    let parsed = read_known_hosts_preview_entries(Path::new(&path), true)?;

    let store = sorng_storage::trust_store::SyncTrustStore::shared();
    let mut outcome = KnownHostsImportOutcome {
        imported: 0,
        skipped: parsed.skipped,
        path,
    };

    for (name, key, revoked) in parsed.entries {
        if revoked {
            outcome.skipped += 1;
            continue;
        }
        // A hashed entry (`HashKnownHosts yes`) has no recoverable host name.
        let Some(name) = name else {
            outcome.skipped += 1;
            continue;
        };
        let Some(info) = known_hosts_entry_info(&key) else {
            outcome.skipped += 1;
            continue;
        };
        let endpoints = parse_known_hosts_name(&name);
        if endpoints.is_empty() {
            outcome.skipped += 1;
            continue;
        }
        for (host, port) in endpoints {
            let trust_host = host_key_trust::trust_host(&host, port);
            let existing = store
                .verify_identity_blocking(
                    &trust_host,
                    host_key_trust::RECORD_TYPE,
                    host_key_trust::identity(&info),
                )
                .map_err(|error| {
                    format!("Failed to read the Trust Center while importing known_hosts: {error}")
                })?;
            if !matches!(
                host_key_trust::classify(&existing),
                host_key_trust::TrustState::Unknown
            ) {
                outcome.skipped += 1;
                continue;
            }
            store
                .trust_identity_blocking(
                    trust_host,
                    host_key_trust::RECORD_TYPE.to_string(),
                    host_key_trust::identity(&info),
                    false,
                )
                .map_err(|error| {
                    format!("Failed to write the Trust Center while importing known_hosts: {error}")
                })?;
            outcome.imported += 1;
        }
    }

    log::info!(
        "Imported {} known_hosts entries into the Trust Center from {} ({} skipped)",
        outcome.imported,
        outcome.path,
        outcome.skipped
    );
    Ok(outcome)
}

const KNOWN_HOSTS_PREVIEW_MAX_BYTES: u64 = 4 * 1024 * 1024;
const KNOWN_HOSTS_PREVIEW_MAX_ENTRIES: usize = 10_000;

struct KnownHostsPreviewEntries {
    entries: Vec<(Option<String>, String, bool)>,
    skipped: u32,
}

/// Public data only. Import remains an explicit, separately reviewed action.
#[derive(serde::Serialize)]
pub struct KnownHostsPreview {
    #[serde(flatten)]
    pub document: sorng_storage::trust_store::TrustExportDocument,
    pub skipped: u32,
    pub warnings: Vec<String>,
}

fn read_known_hosts_preview_entries(
    path: &Path,
    missing_is_empty: bool,
) -> Result<KnownHostsPreviewEntries, String> {
    use std::io::Read;
    let _guard = lock_known_hosts_file()?;
    for ancestor in path.ancestors() {
        let metadata = match std::fs::symlink_metadata(ancestor) {
            Ok(metadata) => metadata,
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    && ancestor == path
                    && missing_is_empty =>
            {
                return Ok(KnownHostsPreviewEntries {
                    entries: vec![],
                    skipped: 0,
                })
            }
            Err(_) => return Err("known_hosts path is unavailable".into()),
        };
        #[cfg(windows)]
        let reparse = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let reparse = false;
        if metadata.file_type().is_symlink() || reparse {
            return Err("known_hosts symbolic links and reparse paths are not supported".into());
        }
    }
    let file = std::fs::File::open(path).map_err(|_| "known_hosts file is unavailable")?;
    let metadata = file
        .metadata()
        .map_err(|_| "could not inspect known_hosts")?;
    if !metadata.is_file() || metadata.len() > KNOWN_HOSTS_PREVIEW_MAX_BYTES {
        return Err("known_hosts must be a regular file of at most 4 MiB".into());
    }
    let mut bytes = Vec::new();
    file.take(KNOWN_HOSTS_PREVIEW_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "could not read known_hosts")?;
    if bytes.len() as u64 > KNOWN_HOSTS_PREVIEW_MAX_BYTES {
        return Err("known_hosts exceeded the 4 MiB limit while reading".into());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| "known_hosts is not valid UTF-8")?;
    let session = Session::new().map_err(|_| "could not create known_hosts parser")?;
    let mut output = KnownHostsPreviewEntries {
        entries: vec![],
        skipped: 0,
    };
    for (index, line) in text.lines().enumerate() {
        if index >= KNOWN_HOSTS_PREVIEW_MAX_ENTRIES {
            return Err("known_hosts exceeds the 10,000-line preview limit".into());
        }
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.len() > 16 * 1024 {
            return Err("known_hosts contains an oversized entry".into());
        }
        let (revoked, line) = if let Some(rest) = line
            .strip_prefix("@revoked ")
            .or_else(|| line.strip_prefix("@revoked\t"))
        {
            (true, rest.trim_start())
        } else {
            (false, line)
        };
        let name = line.split_whitespace().next().unwrap_or("");
        if name.starts_with('@') || name.contains(['*', '?', '!', '|']) {
            output.skipped += 1;
            continue;
        }
        let mut parser = session
            .known_hosts()
            .map_err(|_| "could not create known_hosts parser")?;
        if parser
            .read_str(line, ssh2::KnownHostFileKind::OpenSSH)
            .is_err()
        {
            output.skipped += 1;
            continue;
        }
        let entries = parser
            .hosts()
            .map_err(|_| "could not enumerate known_hosts")?;
        for entry in entries {
            output.entries.push((
                entry.name().map(str::to_owned),
                entry.key().to_owned(),
                revoked,
            ));
        }
    }
    Ok(output)
}

/// Read a selected/default known_hosts file without consulting or mutating the
/// active Trust Center. Callers must scope renderer-supplied paths natively.
pub fn preview_known_hosts(path: Option<String>) -> Result<KnownHostsPreview, String> {
    use sorng_storage::trust_store::{TrustExportDocument, TrustRecord};
    let path = path
        .filter(|value| !value.trim().is_empty())
        .map(Ok)
        .unwrap_or_else(default_known_hosts_path)?;
    let parsed = read_known_hosts_preview_entries(Path::new(&path), false)?;
    let mut skipped = parsed.skipped;
    let mut records = Vec::new();
    for (name, key, revoked) in parsed.entries {
        let Some((name, info)) = name.zip(known_hosts_entry_info(&key)) else {
            skipped += 1;
            continue;
        };
        let endpoints = parse_known_hosts_name(&name);
        if endpoints.is_empty() {
            skipped += 1;
            continue;
        }
        for (host, port) in endpoints {
            if records.len() >= KNOWN_HOSTS_PREVIEW_MAX_ENTRIES {
                return Err("too many known_hosts endpoints".into());
            }
            records.push(TrustRecord {
                host: host_key_trust::trust_host(&host, port),
                record_type: "ssh".into(),
                identity: host_key_trust::identity(&info),
                user_approved: false,
                nickname: None,
                description: None,
                history: vec![],
                host_policy: None,
                host_policy_config: None,
                stats: Default::default(),
                first_trusted: None,
                trust_expires: None,
                revoked,
                tags: vec![],
                timestamps: None,
            });
        }
    }
    // This Trust Center represents one current key per endpoint. Do not choose
    // one silently when known_hosts contains several algorithms/identities.
    let mut counts = std::collections::HashMap::new();
    for record in &records {
        *counts.entry(record.host.clone()).or_insert(0usize) += 1;
    }
    records.retain(|record| {
        if counts[&record.host] > 1 {
            skipped += 1;
            false
        } else {
            true
        }
    });
    let warnings = if skipped > 0 {
        vec![format!("Skipped {skipped} unsupported or ambiguous entries (hashed/pattern hosts, certificate authorities, malformed keys, or multiple keys per endpoint). No skipped entry will be trusted.")]
    } else {
        vec![]
    };
    Ok(KnownHostsPreview {
        document: TrustExportDocument {
            version: 1,
            records,
            policy: Default::default(),
            policy_config: Default::default(),
        },
        skipped,
        warnings,
    })
}

fn validate_vault_ssh_config(config: &SshConnectionConfig) -> Result<(), String> {
    if !matches!(config.ssh_version.as_str(), "auto" | "2") {
        return Err(format!("Unsupported SSH protocol version {}: this ssh2/libssh2 backend supports SSH-2 only. Choose Auto or SSH-2 in Protocol → Connection.", config.ssh_version));
    }
    if let Some(key) = &config.private_key_content {
        let value = key.expose_secret();
        if value.len() > 65_536
            || value.contains('\0')
            || !value.trim_start().starts_with("-----BEGIN ")
            || !value.contains("PRIVATE KEY-----")
            || config.private_key_path.is_some()
        {
            return Err("Invalid in-memory SSH key. Use bounded PEM/OpenSSH private-key material without a local key path.".into());
        }
    }
    if let Some(options) = &config.totp_options {
        if !["sha1", "sha256", "sha512"].contains(&options.algorithm.as_str())
            || ![6, 8].contains(&options.digits)
            || !(1..=3600).contains(&options.period)
            || config.totp_secret.is_none()
        {
            return Err("Invalid selected SSH authenticator parameters.".into());
        }
    }
    Ok(())
}

/// Generate a TOTP code from a secret
pub fn generate_totp_code(secret: &str) -> Result<String, String> {
    generate_configured_totp_code(secret, None)
}

fn generate_configured_totp_code(
    secret: &str,
    options: Option<&SshTotpOptions>,
) -> Result<String, String> {
    use totp_rs::{Algorithm, Builder};
    let (algorithm, digits, period) = match options {
        Some(options) => {
            let algorithm = match options.algorithm.as_str() {
                "sha1" => Algorithm::SHA1,
                "sha256" => Algorithm::SHA256,
                "sha512" => Algorithm::SHA512,
                _ => return Err("Unsupported SSH authenticator algorithm".into()),
            };
            if ![6, 8].contains(&options.digits) || !(1..=3600).contains(&options.period) {
                return Err("Invalid SSH authenticator parameters".into());
            }
            (algorithm, options.digits, options.period)
        }
        None => (Algorithm::SHA1, 6, 30),
    };

    // Try to decode the secret (it might be base32 encoded)
    let secret_bytes = if secret.chars().all(|c| c.is_ascii_alphanumeric()) {
        // Likely base32 encoded
        data_encoding::BASE32_NOPAD
            .decode(secret.to_uppercase().as_bytes())
            .unwrap_or_else(|_| secret.as_bytes().to_vec())
    } else {
        secret.as_bytes().to_vec()
    };

    let totp = Builder::new()
        .with_algorithm(algorithm)
        .with_digits(digits)
        .with_skew(1) // 1 step
        .with_step_duration(period)
        .with_secret(secret_bytes)
        .build()
        .map_err(|e| format!("Failed to create TOTP: {}", e))?;

    // totp-rs 6 returns a Token directly; Display zero-pads it to the
    // configured digit count, matching the old String return.
    Ok(totp.generate_current().to_string())
}

fn shebang_path_for_interpreter(interpreter: &str) -> &str {
    match interpreter {
        "bash" => "/usr/bin/env bash",
        "sh" => "/bin/sh",
        "python" | "python3" => "/usr/bin/env python3",
        "perl" => "/usr/bin/env perl",
        "powershell" => "/usr/bin/env pwsh",
        other => other,
    }
}

fn prepare_uploaded_script(script: &str, interpreter: &str) -> String {
    if script.starts_with("#!") {
        script.to_string()
    } else {
        format!(
            "#!{}\n{}",
            shebang_path_for_interpreter(interpreter),
            script
        )
    }
}

fn build_script_invocation(remote_path: &str, interpreter: &str) -> String {
    if is_windows_script_path(remote_path) {
        return powershell_encoded(&format!(
            "{}; exit $LASTEXITCODE",
            windows_script_command(remote_path, interpreter)
        ));
    }
    let quoted_path = shell_escape::escape(remote_path.into()).to_string();

    match interpreter {
        // BusyBox / Alpine-style systems often have `sh` but not `bash`.
        // Prefer bash when available, but transparently fall back to sh for
        // portable scripts such as the built-in Script Manager templates.
        "bash" => format!(
            "if command -v bash >/dev/null 2>&1; then bash {path}; elif [ -x /bin/bash ]; then /bin/bash {path}; elif command -v sh >/dev/null 2>&1; then sh {path}; elif [ -x /bin/sh ]; then /bin/sh {path}; else {path}; fi",
            path = quoted_path,
        ),
        "sh" => format!(
            "if command -v sh >/dev/null 2>&1; then sh {path}; elif [ -x /bin/sh ]; then /bin/sh {path}; else {path}; fi",
            path = quoted_path,
        ),
        "python" | "python3" => format!(
            "if command -v python3 >/dev/null 2>&1; then python3 {path}; elif command -v python >/dev/null 2>&1; then python {path}; else {path}; fi",
            path = quoted_path,
        ),
        "perl" => format!(
            "if command -v perl >/dev/null 2>&1; then perl {path}; else {path}; fi",
            path = quoted_path,
        ),
        "powershell" => format!(
            "if command -v pwsh >/dev/null 2>&1; then pwsh -File {path}; elif command -v powershell >/dev/null 2>&1; then powershell -File {path}; else {path}; fi",
            path = quoted_path,
        ),
        other => format!("{} {}", shell_escape::escape(other.into()), quoted_path),
    }
}

fn wrap_script_invocation_with_exit_sentinel(invocation: &str) -> String {
    if invocation.starts_with("powershell.exe -NoLogo -NoProfile -EncodedCommand ") {
        return invocation.to_owned(); // Exit status comes from the native channel.
    }
    format!(
        "{invocation}; __sorng_ec=$?; printf '\n__SORNG_EXIT:%s\n' \"$__sorng_ec\"; exit $__sorng_ec"
    )
}

fn parse_script_stdout_and_exit(raw_stdout: &str, raw_exit: i32) -> (String, i32) {
    if let Some(pos) = raw_stdout.rfind("__SORNG_EXIT:") {
        let before = raw_stdout[..pos].trim_end().to_string();
        let code_str = raw_stdout[pos + "__SORNG_EXIT:".len()..].trim();
        let code = code_str.parse::<i32>().unwrap_or(raw_exit);
        (before, code)
    } else {
        (raw_stdout.to_string(), raw_exit)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ScriptOutputReadError {
    OutputLimitExceeded,
    DeadlineExceeded,
    Cancelled,
    StdoutReadFailed,
    StderrReadFailed,
}

impl ScriptOutputReadError {
    fn user_message(self) -> &'static str {
        match self {
            Self::OutputLimitExceeded => SCRIPT_OUTPUT_LIMIT_ERROR,
            Self::DeadlineExceeded => "Remote script execution exceeded the five-minute deadline",
            Self::Cancelled => "Remote script output collection was cancelled",
            Self::StdoutReadFailed => "Failed to read remote script stdout",
            Self::StderrReadFailed => "Failed to read remote script stderr",
        }
    }

    fn priority(self) -> u8 {
        match self {
            Self::OutputLimitExceeded => 0,
            Self::DeadlineExceeded => 1,
            Self::StdoutReadFailed | Self::StderrReadFailed => 2,
            Self::Cancelled => 3,
        }
    }
}

#[derive(Clone, Copy)]
enum ScriptOutputStream {
    Stdout,
    Stderr,
}

impl ScriptOutputStream {
    fn read_error(self) -> ScriptOutputReadError {
        match self {
            Self::Stdout => ScriptOutputReadError::StdoutReadFailed,
            Self::Stderr => ScriptOutputReadError::StderrReadFailed,
        }
    }
}

fn read_script_stream_bounded<R: Read>(
    mut reader: R,
    stream: ScriptOutputStream,
    bytes_read: Arc<AtomicUsize>,
    byte_limit: usize,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
) -> Result<Vec<u8>, ScriptOutputReadError> {
    let mut output = Vec::new();
    let mut chunk = [0_u8; 8 * 1024];

    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err(ScriptOutputReadError::Cancelled);
        }
        if Instant::now() >= deadline {
            cancelled.store(true, Ordering::Release);
            return Err(ScriptOutputReadError::DeadlineExceeded);
        }

        match reader.read(&mut chunk) {
            Ok(0) => return Ok(output),
            Ok(count) => {
                if cancelled.load(Ordering::Acquire) {
                    return Err(ScriptOutputReadError::Cancelled);
                }

                let reserved = bytes_read
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                        current
                            .checked_add(count)
                            .filter(|next| *next <= byte_limit)
                    })
                    .is_ok();
                if !reserved {
                    cancelled.store(true, Ordering::Release);
                    return Err(ScriptOutputReadError::OutputLimitExceeded);
                }
                output.extend_from_slice(&chunk[..count]);
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                std::thread::sleep(SCRIPT_OUTPUT_READ_POLL_INTERVAL.min(remaining));
            }
            Err(_) => {
                cancelled.store(true, Ordering::Release);
                return Err(stream.read_error());
            }
        }
    }
}

fn read_script_output_bounded<Stdout, Stderr>(
    stdout: Stdout,
    stderr: Stderr,
    byte_limit: usize,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
) -> Result<(Vec<u8>, Vec<u8>), ScriptOutputReadError>
where
    Stdout: Read + Send,
    Stderr: Read + Send,
{
    let bytes_read = Arc::new(AtomicUsize::new(0));
    let (stdout_result, stderr_result) = std::thread::scope(|scope| {
        let stdout_bytes_read = Arc::clone(&bytes_read);
        let stdout_cancelled = Arc::clone(&cancelled);
        let stdout_task = scope.spawn(move || {
            read_script_stream_bounded(
                stdout,
                ScriptOutputStream::Stdout,
                stdout_bytes_read,
                byte_limit,
                deadline,
                stdout_cancelled,
            )
        });

        let stderr_bytes_read = Arc::clone(&bytes_read);
        let stderr_cancelled = Arc::clone(&cancelled);
        let stderr_task = scope.spawn(move || {
            read_script_stream_bounded(
                stderr,
                ScriptOutputStream::Stderr,
                stderr_bytes_read,
                byte_limit,
                deadline,
                stderr_cancelled,
            )
        });

        let stdout_result = stdout_task
            .join()
            .unwrap_or(Err(ScriptOutputReadError::StdoutReadFailed));
        let stderr_result = stderr_task
            .join()
            .unwrap_or(Err(ScriptOutputReadError::StderrReadFailed));
        (stdout_result, stderr_result)
    });

    if stdout_result.is_err() || stderr_result.is_err() {
        let error = [stdout_result.as_ref().err(), stderr_result.as_ref().err()]
            .into_iter()
            .flatten()
            .copied()
            .min_by_key(|error| error.priority())
            .unwrap_or(ScriptOutputReadError::Cancelled);
        return Err(error);
    }

    Ok((
        stdout_result.unwrap_or_default(),
        stderr_result.unwrap_or_default(),
    ))
}

// ── Streaming script execution ──────────────────────────────────────────────
//
// `execute_script_stream` keeps the SCP upload + `exec` under the service lock
// exactly like the blocking path, then moves the exec channel into a worker
// thread and releases the lock. The worker drains stdout/stderr concurrently
// under the same 5-minute deadline and 4 MiB combined budget, emitting
// `ssh-script-output` chunks (≤ 16 KiB, coalesced per ~16 ms) followed by one
// `ssh-script-finished` event. Temp-file cleanup and `resume_shell_io` run in
// the worker's guard so they happen on every exit path, including panics.
//
// Thread-safety invariant (libssh2): `ssh2::Session` serialises every call on
// a shared handle through its own internal mutex, so the worker and the
// keepalive task may hold clones safely. The interactive shell reader of the
// same session is paused (`pause_shell_io`) for the whole run because the
// worker flips the session between blocking and non-blocking mode; while a
// streamed run is in flight, other commands must not change that mode on the
// same session. Other sessions are independent and stay fully responsive.

/// Maximum decoded bytes carried by one `ssh-script-output` event.
const SCRIPT_STREAM_CHUNK_BYTES: usize = 16 * 1024;
/// Reads arriving within this window are coalesced into one event.
const SCRIPT_STREAM_COALESCE_WINDOW: Duration = Duration::from_millis(16);
const SCRIPT_EXIT_SENTINEL_PREFIX: &[u8] = b"__SORNG_EXIT:";
const SCRIPT_EXECUTION_ID_MAX_LEN: usize = 128;

/// Cancellation flags of in-flight streamed executions, keyed by execution id.
pub type ScriptExecutionRegistry = Arc<StdMutex<HashMap<String, Arc<AtomicBool>>>>;

fn new_script_execution_registry() -> ScriptExecutionRegistry {
    Arc::new(StdMutex::new(HashMap::new()))
}

fn registry_remove(registry: &ScriptExecutionRegistry, execution_id: &str) {
    if let Ok(mut executions) = registry.lock() {
        executions.remove(execution_id);
    }
}

/// Destination for streamed chunks. Abstracted so the reader can be unit
/// tested without an SSH channel or a Tauri event loop.
trait ScriptChunkSink: Sync {
    fn emit_chunk(&self, stream: ScriptOutputStreamKind, data: String);
}

/// Emits `ssh-script-output` events with a strictly increasing sequence.
/// The sequence is assigned and the event emitted under one lock so the
/// order observed by the consumer equals the sequence order.
struct ScriptEventSink {
    emitter: DynEventEmitter,
    execution_id: String,
    session_id: String,
    next_sequence: StdMutex<u64>,
}

impl ScriptEventSink {
    fn new(emitter: DynEventEmitter, execution_id: String, session_id: String) -> Self {
        Self {
            emitter,
            execution_id,
            session_id,
            next_sequence: StdMutex::new(0),
        }
    }
}

impl ScriptChunkSink for ScriptEventSink {
    fn emit_chunk(&self, stream: ScriptOutputStreamKind, data: String) {
        let mut next = match self.next_sequence.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let payload = ScriptOutputChunk {
            execution_id: self.execution_id.clone(),
            session_id: self.session_id.clone(),
            stream,
            data,
            sequence: *next,
        };
        *next += 1;
        let _ = self.emitter.emit_event(
            SSH_SCRIPT_OUTPUT_EVENT,
            serde_json::to_value(&payload).unwrap_or_default(),
        );
    }
}

/// Holds back the tail of stdout that could still turn out to be the exit
/// sentinel (`\n__SORNG_EXIT:<code>\n`) so it is never streamed to the
/// consumer even when it arrives split across reads. Everything that cannot
/// be part of the sentinel is released immediately.
#[derive(Default)]
struct ScriptSentinelFilter {
    held: Vec<u8>,
}

impl ScriptSentinelFilter {
    fn push(&mut self, bytes: &[u8]) -> Vec<u8> {
        self.held.extend_from_slice(bytes);
        let boundary = Self::release_boundary(&self.held);
        self.held.drain(..boundary).collect()
    }

    fn line_is_suspicious(line: &[u8], partial: bool) -> bool {
        if line.iter().all(u8::is_ascii_whitespace) {
            return true;
        }
        if line.starts_with(SCRIPT_EXIT_SENTINEL_PREFIX) {
            return true;
        }
        partial && SCRIPT_EXIT_SENTINEL_PREFIX.starts_with(line)
    }

    /// Index up to which `buffer` can be released. Walks back from the end
    /// over the partial trailing line and any complete lines that are blank
    /// or sentinel-shaped; the first ordinary line ends the walk.
    fn release_boundary(buffer: &[u8]) -> usize {
        let mut end = buffer.len();
        let mut partial = true;
        loop {
            // Complete lines end with the '\n' at `end - 1`; exclude it from
            // both the content and the search for the line's start.
            let line_end = if partial { end } else { end - 1 };
            let start = buffer[..line_end]
                .iter()
                .rposition(|byte| *byte == b'\n')
                .map(|pos| pos + 1)
                .unwrap_or(0);
            if !Self::line_is_suspicious(&buffer[start..line_end], partial) {
                return end;
            }
            if start == 0 {
                return 0;
            }
            end = start;
            partial = false;
        }
    }

    /// Releases the held tail at EOF with the sentinel stripped (mirrors
    /// `parse_script_stdout_and_exit`: trailing whitespace before the sentinel
    /// is trimmed). Returns the exit code carried by the sentinel, if any.
    fn finish(self) -> (Vec<u8>, Option<i32>) {
        let sentinel_at = self
            .held
            .windows(SCRIPT_EXIT_SENTINEL_PREFIX.len())
            .rposition(|window| window == SCRIPT_EXIT_SENTINEL_PREFIX);
        match sentinel_at {
            Some(pos) => {
                let code =
                    std::str::from_utf8(&self.held[pos + SCRIPT_EXIT_SENTINEL_PREFIX.len()..])
                        .ok()
                        .and_then(|rest| rest.trim().parse::<i32>().ok());
                let mut before = self.held[..pos].to_vec();
                while before.last().is_some_and(u8::is_ascii_whitespace) {
                    before.pop();
                }
                (before, code)
            }
            None => (self.held, None),
        }
    }
}

struct ScriptStreamReaderResult {
    delivered_bytes: u64,
    sentinel_exit_code: Option<i32>,
    error: Option<ScriptOutputReadError>,
}

/// Coalesces raw bytes into ≤ 16 KiB UTF-8 chunks and hands them to the sink.
struct ScriptChunkBatcher<'a, S: ScriptChunkSink> {
    sink: &'a S,
    stream: ScriptOutputStreamKind,
    decoder: StreamingUtf8Decoder,
    pending: Vec<u8>,
    pending_since: Option<Instant>,
    delivered_bytes: u64,
}

impl<'a, S: ScriptChunkSink> ScriptChunkBatcher<'a, S> {
    fn new(sink: &'a S, stream: ScriptOutputStreamKind) -> Self {
        Self {
            sink,
            stream,
            decoder: StreamingUtf8Decoder::new(),
            pending: Vec::new(),
            pending_since: None,
            delivered_bytes: 0,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.pending.extend_from_slice(bytes);
        if self.pending_since.is_none() {
            self.pending_since = Some(Instant::now());
        }
        if self.pending.len() >= SCRIPT_STREAM_CHUNK_BYTES {
            self.flush(false);
        } else if self.window_elapsed() {
            self.flush(true);
        }
    }

    fn window_elapsed(&self) -> bool {
        self.pending_since
            .is_some_and(|since| since.elapsed() >= SCRIPT_STREAM_COALESCE_WINDOW)
    }

    /// Flushes full chunks; with `force`, also the remaining partial chunk.
    fn flush(&mut self, force: bool) {
        while self.pending.len() >= SCRIPT_STREAM_CHUNK_BYTES || (force && !self.pending.is_empty())
        {
            let take = self.pending.len().min(SCRIPT_STREAM_CHUNK_BYTES);
            let chunk: Vec<u8> = self.pending.drain(..take).collect();
            let decoded = self.decoder.push(&chunk);
            self.emit(decoded);
        }
        self.pending_since = if self.pending.is_empty() {
            None
        } else {
            Some(Instant::now())
        };
    }

    fn flush_if_window_elapsed(&mut self) {
        if self.window_elapsed() {
            self.flush(true);
        }
    }

    fn finish(mut self) -> u64 {
        self.flush(true);
        let tail = self.decoder.finish();
        self.emit(tail);
        self.delivered_bytes
    }

    fn emit(&mut self, data: String) {
        if data.is_empty() {
            return;
        }
        self.delivered_bytes += data.len() as u64;
        self.sink.emit_chunk(self.stream, data);
    }
}

fn stream_script_stream_bounded<R: Read, S: ScriptChunkSink>(
    mut reader: R,
    stream: ScriptOutputStreamKind,
    bytes_read: Arc<AtomicUsize>,
    byte_limit: usize,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
    sink: &S,
) -> ScriptStreamReaderResult {
    let mut batcher = ScriptChunkBatcher::new(sink, stream);
    let mut sentinel_filter = match stream {
        ScriptOutputStreamKind::Stdout => Some(ScriptSentinelFilter::default()),
        ScriptOutputStreamKind::Stderr => None,
    };
    let mut chunk = [0_u8; 8 * 1024];

    let outcome: Result<(), ScriptOutputReadError> = loop {
        if cancelled.load(Ordering::Acquire) {
            break Err(ScriptOutputReadError::Cancelled);
        }
        if Instant::now() >= deadline {
            cancelled.store(true, Ordering::Release);
            break Err(ScriptOutputReadError::DeadlineExceeded);
        }

        match reader.read(&mut chunk) {
            Ok(0) => break Ok(()),
            Ok(count) => {
                if cancelled.load(Ordering::Acquire) {
                    break Err(ScriptOutputReadError::Cancelled);
                }
                let reserved = bytes_read
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                        current
                            .checked_add(count)
                            .filter(|next| *next <= byte_limit)
                    })
                    .is_ok();
                if !reserved {
                    cancelled.store(true, Ordering::Release);
                    break Err(ScriptOutputReadError::OutputLimitExceeded);
                }
                match sentinel_filter.as_mut() {
                    Some(filter) => {
                        let released = filter.push(&chunk[..count]);
                        batcher.push(&released);
                    }
                    None => batcher.push(&chunk[..count]),
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                batcher.flush_if_window_elapsed();
                let remaining = deadline.saturating_duration_since(Instant::now());
                std::thread::sleep(SCRIPT_OUTPUT_READ_POLL_INTERVAL.min(remaining));
            }
            Err(_) => {
                cancelled.store(true, Ordering::Release);
                break Err(match stream {
                    ScriptOutputStreamKind::Stdout => ScriptOutputReadError::StdoutReadFailed,
                    ScriptOutputStreamKind::Stderr => ScriptOutputReadError::StderrReadFailed,
                });
            }
        }
    };

    // Release whatever was already collected within budget, stripping the
    // sentinel when the stream completed normally.
    let sentinel_exit_code = match sentinel_filter.take() {
        Some(filter) => {
            let (tail, code) = filter.finish();
            batcher.push(&tail);
            code
        }
        None => None,
    };
    let delivered_bytes = batcher.finish();

    ScriptStreamReaderResult {
        delivered_bytes,
        sentinel_exit_code,
        error: outcome.err(),
    }
}

/// Summary of a streamed drain of both remote streams.
struct ScriptStreamOutcome {
    stdout_bytes: u64,
    stderr_bytes: u64,
    sentinel_exit_code: Option<i32>,
    error: Option<ScriptOutputReadError>,
}

fn stream_script_output_bounded<Stdout, Stderr, S>(
    stdout: Stdout,
    stderr: Stderr,
    byte_limit: usize,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
    sink: &S,
) -> ScriptStreamOutcome
where
    Stdout: Read + Send,
    Stderr: Read + Send,
    S: ScriptChunkSink,
{
    let bytes_read = Arc::new(AtomicUsize::new(0));
    let (stdout_result, stderr_result) = std::thread::scope(|scope| {
        let stdout_task = scope.spawn({
            let bytes_read = Arc::clone(&bytes_read);
            let cancelled = Arc::clone(&cancelled);
            move || {
                stream_script_stream_bounded(
                    stdout,
                    ScriptOutputStreamKind::Stdout,
                    bytes_read,
                    byte_limit,
                    deadline,
                    cancelled,
                    sink,
                )
            }
        });
        let stderr_task = scope.spawn({
            let bytes_read = Arc::clone(&bytes_read);
            let cancelled = Arc::clone(&cancelled);
            move || {
                stream_script_stream_bounded(
                    stderr,
                    ScriptOutputStreamKind::Stderr,
                    bytes_read,
                    byte_limit,
                    deadline,
                    cancelled,
                    sink,
                )
            }
        });
        let failed = |error: ScriptOutputReadError| ScriptStreamReaderResult {
            delivered_bytes: 0,
            sentinel_exit_code: None,
            error: Some(error),
        };
        (
            stdout_task
                .join()
                .unwrap_or_else(|_| failed(ScriptOutputReadError::StdoutReadFailed)),
            stderr_task
                .join()
                .unwrap_or_else(|_| failed(ScriptOutputReadError::StderrReadFailed)),
        )
    });

    let error = [stdout_result.error, stderr_result.error]
        .into_iter()
        .flatten()
        .min_by_key(|error| error.priority());

    ScriptStreamOutcome {
        stdout_bytes: stdout_result.delivered_bytes,
        stderr_bytes: stderr_result.delivered_bytes,
        sentinel_exit_code: stdout_result.sentinel_exit_code,
        error,
    }
}

/// RAII wrapper around `pause_shell_io` so the interactive shell reader is
/// resumed on every path, including a worker closure that is dropped unrun.
struct ShellIoPause(Option<Arc<AtomicUsize>>);

impl Drop for ShellIoPause {
    fn drop(&mut self) {
        SshService::resume_shell_io(self.0.take());
    }
}

/// Runs on every worker exit path (normal, error, panic): deregisters the
/// execution, resumes the paused shell reader, and emits the terminal event.
struct ScriptWorkerGuard {
    registry: ScriptExecutionRegistry,
    execution_id: String,
    session_id: String,
    emitter: DynEventEmitter,
    shell_pause: ShellIoPause,
    started: Instant,
    finished: Option<ScriptExecutionFinished>,
}

impl Drop for ScriptWorkerGuard {
    fn drop(&mut self) {
        registry_remove(&self.registry, &self.execution_id);
        SshService::resume_shell_io(self.shell_pause.0.take());
        let finished = self
            .finished
            .take()
            .unwrap_or_else(|| ScriptExecutionFinished {
                execution_id: self.execution_id.clone(),
                session_id: self.session_id.clone(),
                exit_code: None,
                stdout_bytes: 0,
                stderr_bytes: 0,
                truncated: false,
                duration_ms: self.started.elapsed().as_millis() as u64,
                error: Some("Remote script worker terminated unexpectedly".to_string()),
            });
        let _ = self.emitter.emit_event(
            SSH_SCRIPT_FINISHED_EVENT,
            serde_json::to_value(&finished).unwrap_or_default(),
        );
    }
}

fn validate_script_execution_id(execution_id: Option<String>) -> Result<String, String> {
    match execution_id.filter(|id| !id.is_empty()) {
        None => Ok(Uuid::new_v4().to_string()),
        Some(id) => {
            let valid = id.len() <= SCRIPT_EXECUTION_ID_MAX_LEN
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
            if valid {
                Ok(id)
            } else {
                Err("Invalid script execution id".to_string())
            }
        }
    }
}

enum ShellIoTick<'a> {
    Close,
    Paused,
    Ready(std::sync::MutexGuard<'a, ()>),
}
fn shell_io_tick<'a>(
    close: impl Fn() -> bool,
    suspended: &AtomicUsize,
    native_io: &'a StdMutex<()>,
) -> Result<ShellIoTick<'a>, String> {
    if close() {
        return Ok(ShellIoTick::Close);
    }
    if suspended.load(Ordering::Acquire) > 0 {
        return Ok(ShellIoTick::Paused);
    }
    let guard = match native_io.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::WouldBlock) => return Ok(ShellIoTick::Paused),
        Err(std::sync::TryLockError::Poisoned(_)) => {
            return Err("SSH shell I/O is unavailable; reconnect this session".into())
        }
    };
    if close() {
        return Ok(ShellIoTick::Close);
    }
    if suspended.load(Ordering::Acquire) > 0 {
        return Ok(ShellIoTick::Paused);
    }
    Ok(ShellIoTick::Ready(guard))
}

/// A one-shot `exec` on its own SSH channel. Holds no service guard: the
/// per-session pause keeps the shell reader off the session while it runs, and
/// `native_io` serialises against the reader's in-flight tick.
pub(crate) struct CommandExecutionJob {
    session: Session,
    operation: SessionOperation,
    #[allow(dead_code)]
    shell_pause: ShellIoPause,
    native_io: Arc<StdMutex<()>>,
    command: String,
    timeout: Option<u64>,
    max_output_bytes: usize,
    stdin_data: Option<ZeroingCommandInput>,
}

impl CommandExecutionJob {
    pub(crate) fn run(self) -> Result<super::integration::SshCommandOutput, String> {
        self.run_with_preview(|_| {})
    }

    fn run_with_preview(
        self,
        mut preview: impl FnMut(&[u8]),
    ) -> Result<super::integration::SshCommandOutput, String> {
        let Self {
            session,
            operation,
            shell_pause: _shell_pause,
            native_io,
            command,
            timeout,
            max_output_bytes,
            mut stdin_data,
        } = self;
        let _native_io = native_io
            .lock()
            .map_err(|_| "SSH shell I/O is unavailable; reconnect this session".to_string())?;
        // Temporarily switch to blocking mode for command execution.
        // The shell thread uses non-blocking mode, but exec channels
        // need blocking reads. Save and restore the previous state.
        let was_blocking = session.is_blocking();
        if !was_blocking {
            session.set_blocking(true);
        }

        let result = (|| -> Result<super::integration::SshCommandOutput, String> {
            let mut channel = operation
                .native_open_tolerating_refusal(|| session.channel_session())
                .map_err(|error| {
                    SshService::cap_command_error(format!("Failed to create channel: {error}"))
                })?;

            // Keep channel setup blocking, then alternate non-blocking reads
            // across both streams so neither stream can starve the other.
            let timeout_ms = timeout.unwrap_or(30_000).clamp(1, 300_000);
            session.set_timeout(timeout_ms.min(u32::MAX as u64) as u32);

            channel.exec(&command).map_err(|error| {
                SshService::cap_command_error(format!("Failed to execute command: {error}"))
            })?;

            if let Some(data) = stdin_data.as_mut() {
                channel.write_all(&data.0).map_err(|error| {
                    SshService::cap_command_error(format!(
                        "Failed to write SSH command input: {error}"
                    ))
                })?;
                channel.send_eof().map_err(|error| {
                    SshService::cap_command_error(format!(
                        "Failed to close SSH command input: {error}"
                    ))
                })?;
            }

            session.set_blocking(false);
            let deadline = std::time::Instant::now()
                .checked_add(std::time::Duration::from_millis(timeout_ms))
                .ok_or_else(|| "SSH command timeout is outside the supported range".to_string())?;
            let mut output = super::integration::SshCommandOutput {
                stdout: Vec::new(),
                stderr: Vec::new(),
                exit_status: -1,
                stdout_truncated: false,
                stderr_truncated: false,
                capture_limit_bytes: max_output_bytes,
            };
            let mut stdout_buffer = [0_u8; 16 * 1024];
            let mut stderr_buffer = [0_u8; 16 * 1024];

            loop {
                let mut made_progress = false;

                match channel.read(&mut stdout_buffer) {
                    Ok(0) => {}
                    Ok(bytes_read) => {
                        made_progress = true;
                        let remaining = max_output_bytes.saturating_sub(
                            output.stdout.len().saturating_add(output.stderr.len()),
                        );
                        preview(&stdout_buffer[..bytes_read.min(remaining)]);
                        SshService::append_captured_output(
                            &mut output.stdout,
                            &stdout_buffer[..bytes_read],
                            remaining,
                            &mut output.stdout_truncated,
                        );
                    }
                    Err(error) if is_transient_shell_io_error(&error) => {}
                    Err(error) => {
                        return Err(SshService::cap_command_error(format!(
                            "Failed to read SSH command stdout: {error}"
                        )));
                    }
                }

                {
                    let mut stderr_stream = channel.stderr();
                    match stderr_stream.read(&mut stderr_buffer) {
                        Ok(0) => {}
                        Ok(bytes_read) => {
                            made_progress = true;
                            let remaining = max_output_bytes.saturating_sub(
                                output.stdout.len().saturating_add(output.stderr.len()),
                            );
                            preview(&stderr_buffer[..bytes_read.min(remaining)]);
                            SshService::append_captured_output(
                                &mut output.stderr,
                                &stderr_buffer[..bytes_read],
                                remaining,
                                &mut output.stderr_truncated,
                            );
                        }
                        Err(error) if is_transient_shell_io_error(&error) => {}
                        Err(error) => {
                            return Err(SshService::cap_command_error(format!(
                                "Failed to read SSH command stderr: {error}"
                            )));
                        }
                    }
                }

                if channel.eof() {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    let _ = channel.close();
                    return Err(format!(
                        "SSH command timed out after {timeout_ms} ms; the retained session must be discarded"
                    ));
                }
                if !made_progress {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            }

            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                let _ = channel.close();
                return Err(format!(
                    "SSH command timed out after {timeout_ms} ms while awaiting channel close; the retained session must be discarded"
                ));
            }

            session.set_blocking(true);
            session.set_timeout(remaining.as_millis().clamp(1, u32::MAX as u128) as u32);
            channel.wait_close().map_err(|error| {
                SshService::cap_command_error(format!(
                    "Failed to close SSH command channel: {error}"
                ))
            })?;
            output.exit_status = channel.exit_status().unwrap_or(-1);
            Ok(output)
        })();

        // Restore the exact previous session mode even though the drain loop
        // deliberately switches between blocking setup and non-blocking I/O.
        session.set_blocking(was_blocking);
        // Reset timeout
        session.set_timeout(0);
        result
    }
}

/// Runs a one-shot command without holding the global service guard across
/// SSH I/O, so keystrokes (`send_ssh_input`) are never queued behind it.
pub async fn execute_command_on_state(
    state: &SshServiceState,
    session_id: &str,
    command: String,
    timeout: Option<u64>,
) -> Result<String, String> {
    execute_command_with_preview_on_state(state, session_id, command, timeout, |_| {}).await
}

/// Deliver a local preview while draining both streams. The final result still
/// uses the same exit-status, truncation and encoding checks as normal exec.
pub async fn execute_command_with_preview_on_state(
    state: &SshServiceState,
    session_id: &str,
    command: String,
    timeout: Option<u64>,
    preview: impl FnMut(&[u8]) + Send + 'static,
) -> Result<String, String> {
    let limit = super::integration::DEFAULT_COMMAND_OUTPUT_LIMIT_BYTES;
    let job = {
        let mut service = state.lock().await;
        service.prepare_command_execution(session_id, command, timeout, limit, None)?
    };
    let output = tokio::task::spawn_blocking(move || job.run_with_preview(preview))
        .await
        .map_err(|_| "SSH command worker ended unexpectedly".to_string())??;
    SshService::command_output_into_string(output)
}

/// An original-actor-bound script operation. Preparation performs no SSH I/O.
/// The per-session permit and shell pause remain owned until all worker cleanup.
pub(crate) struct ScriptExecutionJob {
    session: Session,
    operation: SessionOperation,
    shell_pause: ShellIoPause,
    native_io: Arc<StdMutex<()>>,
    script: String,
    interpreter: String,
    remote_path: String,
    deadline: Instant,
}

struct ScriptSessionMode {
    session: Session,
    blocking: bool,
    timeout: u32,
}
impl ScriptSessionMode {
    fn enter(session: &Session) -> Self {
        let restore = Self {
            session: session.clone(),
            blocking: session.is_blocking(),
            timeout: session.timeout(),
        };
        session.set_blocking(true);
        restore
    }
}
impl Drop for ScriptSessionMode {
    fn drop(&mut self) {
        self.session.set_timeout(self.timeout);
        self.session.set_blocking(self.blocking);
    }
}

struct ScriptRemoteCleanup<'a> {
    session: &'a Session,
    operation: &'a SessionOperation,
    path: String,
    armed: bool,
}
impl Drop for ScriptRemoteCleanup<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.session.set_blocking(true);
            remove_remote_script(self.session, self.operation, &self.path);
        }
    }
}

fn script_timeout_ms(deadline: Instant, now: Instant) -> Result<u32, String> {
    let remaining = deadline.saturating_duration_since(now);
    if remaining.is_zero() {
        return Err(
            "Remote script deployment timed out before execution; no automatic retry".into(),
        );
    }
    Ok(remaining.as_millis().clamp(1, u32::MAX as u128) as u32)
}
fn set_script_io_deadline(session: &Session, deadline: Instant) -> Result<(), String> {
    session.set_timeout(script_timeout_ms(deadline, Instant::now())?);
    Ok(())
}

impl ScriptExecutionJob {
    pub(crate) fn run(self) -> Result<super::types::ScriptExecutionResult, String> {
        let Self {
            session,
            operation,
            shell_pause: _shell_pause,
            native_io,
            script,
            interpreter,
            remote_path,
            deadline,
        } = self;
        let _native_io = native_io
            .lock()
            .map_err(|_| "SSH shell I/O is unavailable; reconnect this session".to_string())?;
        let _mode = ScriptSessionMode::enter(&session);
        set_script_io_deadline(&session, deadline)?;
        let mut cleanup = ScriptRemoteCleanup {
            session: &session,
            operation: &operation,
            path: remote_path.clone(),
            armed: true,
        };
        let result = (|| {
            let remote_path = upload_script_via_scp(
                &session,
                &operation,
                &remote_path,
                &script,
                &interpreter,
                deadline,
            )?;
            cleanup.path = remote_path.clone();
            // ── 2. Execute the script file ──────────────────────────────
            //   Run it and capture exit code separately so we always get
            //   the real exit code even if the script outputs nothing.
            let exec_command = wrap_script_invocation_with_exit_sentinel(&build_script_invocation(
                &remote_path,
                &interpreter,
            ));

            (|| -> Result<_, String> {
                set_script_io_deadline(&session, deadline)?;
                let mut exec_ch = operation
                    .native_open(|| session.channel_session())
                    .map_err(|e| format!("Failed to create exec channel: {}", e))?;

                set_script_io_deadline(&session, deadline)?;
                exec_ch
                    .exec(&exec_command)
                    .map_err(|e| format!("Failed to execute script: {}", e))?;
                let _ = exec_ch.send_eof();

                // A blocking read of stdout before stderr can deadlock when the
                // remote process fills its stderr window. Drain both SSH
                // streams concurrently in nonblocking mode under one atomic
                // byte budget instead.
                session.set_blocking(false);
                let cancellation = Arc::new(AtomicBool::new(false));
                let output_result = read_script_output_bounded(
                    exec_ch.stream(0),
                    exec_ch.stderr(),
                    SCRIPT_OUTPUT_LIMIT_BYTES,
                    deadline,
                    cancellation,
                );
                session.set_blocking(true);

                if output_result.is_err() || Instant::now() >= deadline {
                    session.set_timeout(SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS);
                    let _ = exec_ch.close();
                    let _ = exec_ch.wait_close();
                } else {
                    let remaining_ms = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .clamp(1, u32::MAX as u128) as u32;
                    session.set_timeout(remaining_ms);
                    if exec_ch.wait_close().is_err() {
                        let _ = exec_ch.close();
                        session.set_timeout(SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS);
                        let _ = exec_ch.wait_close();
                    }
                }

                let raw_exit = exec_ch.exit_status().unwrap_or(-1);
                let (stdout_buf, stderr_buf) =
                    output_result.map_err(|error| error.user_message().to_string())?;
                let raw_stdout = String::from_utf8_lossy(&stdout_buf).to_string();
                let stderr = String::from_utf8_lossy(&stderr_buf).to_string();

                // Parse the sentinel to extract the real exit code and clean stdout
                let (stdout, exit_code) = parse_script_stdout_and_exit(&raw_stdout, raw_exit);

                Ok(super::types::ScriptExecutionResult {
                    stdout,
                    stderr,
                    exit_code,
                    remote_path: remote_path.clone(),
                })
            })()
        })();
        drop(cleanup);
        result
    }
}

/// Upload under the original session lease, then queue one launch in its
/// existing PTY. Output, input, Ctrl+C and resize stay on the live shell actor.
/// Acknowledgement means queued, never confirmed completion.
pub async fn execute_script_in_terminal_on_state(
    state: &SshServiceState,
    session_id: &str,
    expected_shell_id: &str,
    script: &str,
    interpreter: Option<&str>,
) -> Result<(), String> {
    if script.len() > 256 * 1024 || script.contains('\0') {
        return Err("Script must be at most 256 KiB and contain no NUL bytes".into());
    }
    let (job, sender) = {
        let mut service = state.lock().await;
        let shell = service
            .shells
            .get(session_id)
            .ok_or("Interactive SSH shell is unavailable")?;
        if expected_shell_id.is_empty() || shell.id != expected_shell_id || shell.is_finished() {
            return Err("Interactive SSH shell changed; reopen the script picker".into());
        }
        let sender = shell.sender.clone();
        let normalized = script.replace("\r\n", "\n");
        (
            service.prepare_script_execution(session_id, &normalized, interpreter)?,
            sender,
        )
    };
    tokio::task::spawn_blocking(move || job.dispatch_to_terminal(sender))
        .await
        .map_err(|_| {
            "Script launch acknowledgement was lost; check the terminal before running it again"
                .to_string()
        })?
}
impl ScriptExecutionJob {
    fn dispatch_to_terminal(self, sender: ShellMailboxSender) -> Result<(), String> {
        let Self {
            session,
            operation,
            shell_pause: _pause,
            native_io,
            script,
            interpreter,
            remote_path,
            deadline,
        } = self;
        let _io = native_io
            .lock()
            .map_err(|_| "SSH shell I/O is unavailable".to_string())?;
        let _mode = ScriptSessionMode::enter(&session);
        let mut cleanup = ScriptRemoteCleanup {
            session: &session,
            operation: &operation,
            path: remote_path.clone(),
            armed: true,
        };
        let remote_path = upload_script_via_scp(
            &session,
            &operation,
            &remote_path,
            &script,
            &interpreter,
            deadline,
        )?;
        cleanup.path = remote_path.clone();
        let command =
            interactive_script_invocation(&remote_path, &interpreter, script.starts_with("#!"));
        sender.send(SshShellCommand::Input(command)).map_err(|error| format!("Script was uploaded but could not be queued in its original SSH terminal: {error}; no automatic retry"))?;
        cleanup.armed = false; // The queued subshell owns remote cleanup now.
        Ok(())
    }
}
fn interactive_script_invocation(path: &str, interpreter: &str, has_shebang: bool) -> String {
    if is_windows_script_path(path) {
        let quoted = path.replace('\'', "''");
        let command = windows_script_command(path, interpreter);
        return format!("{}\n", powershell_encoded(&format!("$sorngExit=1; try {{ {command}; $sorngExit=$LASTEXITCODE }} catch {{ Write-Error $_ }} finally {{ Remove-Item -LiteralPath '{quoted}' -Force -ErrorAction SilentlyContinue }}; Write-Host ('── Exit: {{0}} ──' -f $sorngExit); exit $sorngExit")));
    }
    let quoted = shell_escape::escape(path.into()).to_string();
    let invoke = if has_shebang {
        quoted.clone()
    } else {
        build_script_invocation(path, interpreter)
    };
    let cleanup = shell_escape::escape(format!("rm -f {quoted}").into()).to_string();
    // A subshell protects the parent login shell from exit/set/traps in scripts.
    // No pipe, redirected stdin or exec channel: the child inherits the PTY.
    format!("( trap {cleanup} 0; {invoke}; __sorng_script_exit=$?; printf '\\n── Exit: %s ──\\n' \"$__sorng_script_exit\"; exit \"$__sorng_script_exit\" )\n")
}

/// No SSH I/O or worker await may retain the global service registry guard.
pub async fn execute_script_on_state(
    state: &SshServiceState,
    session_id: &str,
    script: &str,
    interpreter: Option<&str>,
) -> Result<super::types::ScriptExecutionResult, String> {
    execute_script_with_worker(
        state,
        session_id,
        script,
        interpreter,
        ScriptExecutionJob::run,
    )
    .await
}

async fn execute_script_with_worker<F>(
    state: &SshServiceState,
    session_id: &str,
    script: &str,
    interpreter: Option<&str>,
    worker: F,
) -> Result<super::types::ScriptExecutionResult, String>
where
    F: FnOnce(ScriptExecutionJob) -> Result<super::types::ScriptExecutionResult, String>
        + Send
        + 'static,
{
    let job = {
        let mut service = state.lock().await;
        service.prepare_script_execution(session_id, script, interpreter)?
    };
    tokio::task::spawn_blocking(move || worker(job))
        .await
        .map_err(|_| {
            "Remote script worker ended unexpectedly; execution may have started".to_string()
        })?
}

fn upload_script_via_scp(
    session: &Session,
    operation: &SessionOperation,
    remote_path: &str,
    script: &str,
    interpreter: &str,
    deadline: Instant,
) -> Result<String, String> {
    set_script_io_deadline(session, deadline)?;
    let full_script = prepare_uploaded_script(script, interpreter);
    let script_bytes = full_script.as_bytes();
    let opened = operation.native_scp_upload_open(|| {
        session.scp_send(
            Path::new(remote_path),
            0o700,
            script_bytes.len() as u64,
            None,
        )
    });
    let mut channel = match opened {
        Ok(channel) => channel,
        Err(scp_error) if scp_error.starts_with("SCP upload rejected") =>
            return upload_script_via_sftp(session, operation, remote_path, script_bytes, interpreter, deadline)
                .map_err(|sftp_error| format!("Script upload failed before execution. {scp_error} SFTP fallback: {sftp_error}")),
        Err(error) => return Err(format!("Failed to open SCP channel for script upload: {error}")),
    };
    let mut remaining = script_bytes;
    while !remaining.is_empty() {
        set_script_io_deadline(session, deadline)?;
        match channel.write(remaining) {
            Ok(0) => return Err("SCP script upload stopped before all bytes were accepted".into()),
            Ok(count) => remaining = &remaining[count..],
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(format!("Failed to write script to remote: {error}")),
        }
    }
    set_script_io_deadline(session, deadline)?;
    channel
        .send_eof()
        .map_err(|e| format!("SCP send_eof: {}", e))?;
    set_script_io_deadline(session, deadline)?;
    channel
        .wait_eof()
        .map_err(|e| format!("SCP wait_eof: {}", e))?;
    set_script_io_deadline(session, deadline)?;
    channel.close().map_err(|e| format!("SCP close: {}", e))?;
    set_script_io_deadline(session, deadline)?;
    channel
        .wait_close()
        .map_err(|e| format!("SCP wait_close: {}", e))?;
    Ok(remote_path.to_owned())
}

fn is_windows_script_path(path: &str) -> bool {
    let path = path.strip_prefix('/').unwrap_or(path).as_bytes();
    path.len() >= 3
        && path[0].is_ascii_alphabetic()
        && path[1] == b':'
        && matches!(path[2], b'/' | b'\\')
}
fn powershell_encoded(command: &str) -> String {
    use base64::Engine;
    let bytes: Vec<u8> = command.encode_utf16().flat_map(u16::to_le_bytes).collect();
    format!(
        "powershell.exe -NoLogo -NoProfile -EncodedCommand {}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}
fn windows_script_command(path: &str, interpreter: &str) -> String {
    let path = path.replace('\'', "''");
    let program = match interpreter {
        "powershell" | "pwsh" => "powershell.exe",
        "sh" => "sh.exe",
        "bash" => "bash.exe",
        "python" | "python3" => "python.exe",
        other => other,
    }
    .replace('\'', "''");
    if matches!(interpreter, "powershell" | "pwsh") {
        format!("& '{program}' -NoLogo -NoProfile -File '{path}'")
    } else {
        format!("$sorngProgram = Get-Command -Name '{program}' -CommandType Application -ErrorAction Stop; & $sorngProgram.Source '{path}'")
    }
}
fn upload_script_via_sftp(
    session: &Session,
    operation: &SessionOperation,
    original: &str,
    bytes: &[u8],
    interpreter: &str,
    deadline: Instant,
) -> Result<String, String> {
    set_script_io_deadline(session, deadline)?;
    let sftp = operation
        .native_open_tolerating_refusal(|| session.sftp())
        .map_err(|_| {
            "The server's SFTP subsystem is unavailable; enable SFTP or repair SCP support."
                .to_owned()
        })?;
    set_script_io_deadline(session, deadline)?;
    let home = sftp
        .realpath(Path::new("."))
        .map_err(|_| "SFTP could not resolve the remote home directory.")?;
    let home = home
        .to_str()
        .ok_or("SFTP returned a non-UTF-8 home directory")?
        .replace('\\', "/");
    let home = if is_windows_script_path(&home) {
        home.trim_start_matches('/').to_owned()
    } else {
        home
    };
    let file = Path::new(original)
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid script upload name")?;
    let extension = if matches!(interpreter, "powershell" | "pwsh") {
        ".ps1"
    } else {
        ".sh"
    };
    let path = format!("{}/{file}{extension}", home.trim_end_matches('/'));
    if path.chars().any(char::is_control) {
        return Err("SFTP returned an invalid remote directory".into());
    }
    let mut created = false;
    let result = (|| {
        set_script_io_deadline(session, deadline)?;
        let mut file = sftp.open_mode(Path::new(&path), ssh2::OpenFlags::WRITE | ssh2::OpenFlags::CREATE | ssh2::OpenFlags::EXCLUSIVE, 0o700, ssh2::OpenType::File).map_err(|_| "SFTP could not create a private script file in the remote home directory. Check write permissions.")?;
        created = true;
        let mut remaining = bytes;
        while !remaining.is_empty() {
            set_script_io_deadline(session, deadline)?;
            let written = file
                .write(remaining)
                .map_err(|_| "SFTP script upload failed; the script was not executed.")?;
            if written == 0 {
                return Err("SFTP script upload stopped before completion.".to_owned());
            }
            remaining = &remaining[written..];
        }
        set_script_io_deadline(session, deadline)?;
        file.close()
            .map_err(|_| "SFTP did not acknowledge completion of the upload.".to_owned())?;
        Ok(())
    })();
    if let Err(error) = result {
        session.set_timeout(SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS);
        if created {
            let _ = sftp.unlink(Path::new(&path));
        }
        return Err(error);
    }
    Ok(path)
}

/// Best-effort removal of the uploaded temp script. Expects blocking mode.
fn remove_remote_script(session: &Session, operation: &SessionOperation, remote_path: &str) {
    session.set_timeout(SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS);
    if is_windows_script_path(remote_path) {
        if let Ok(sftp) = operation.native_open_tolerating_refusal(|| session.sftp()) {
            let _ = sftp.unlink(Path::new(remote_path));
        }
        return;
    }
    if let Ok(mut rm_ch) = operation.native_open(|| session.channel_session()) {
        let rm_cmd = format!(
            "rm -f {}",
            shell_escape::escape(remote_path.to_string().into())
        );
        let _ = rm_ch.exec(&rm_cmd);
        let _ = rm_ch.send_eof();
        let _ = rm_ch.close();
        let _ = rm_ch.wait_close();
    }
}

fn is_transient_shell_io_error(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
    ) || error
        .to_string()
        .to_ascii_lowercase()
        .contains("timed out waiting on socket")
}

fn shell_closed_event(
    session_id: String,
    reason: SshShellCloseReason,
    message: Option<String>,
) -> SshShellClosed {
    SshShellClosed {
        session_id,
        reason,
        recoverable: reason != SshShellCloseReason::Requested,
        message,
    }
}

fn prepare_shell_output(session_id: &str, raw_output: &str) -> Option<SshShellOutput> {
    if raw_output.is_empty() {
        return None;
    }

    // Recording and automation consume the unhighlighted terminal text.
    record_output(session_id, raw_output);
    process_automation_output(session_id, raw_output);

    // Replay and renderer delivery use the same highlighted UTF-8 stream, so
    // their sequence offsets describe the exact bytes the renderer receives.
    let output = process_highlight_output(session_id, raw_output);
    let replay = append_terminal_output(session_id, &output).ok();
    Some(SshShellOutput {
        session_id: session_id.to_string(),
        data: output,
        generation: replay.map(|metadata| metadata.generation),
        sequence_start: replay.map(|metadata| metadata.sequence_start),
        sequence_end: replay.map(|metadata| metadata.sequence_end),
        retained_start: replay.map(|metadata| metadata.retained_start),
        dropped_bytes: replay.map(|metadata| metadata.dropped_bytes),
    })
}

fn emit_shell_output(payload: SshShellOutput, emitter: &DynEventEmitter) {
    let _ = emitter.emit_event(
        "ssh-output",
        serde_json::to_value(&payload).unwrap_or_default(),
    );
}

/// Longest a shell write may make no progress. A closed remote window (a
/// paused terminal, a slow consumer) is back-pressure, not a dead transport.
const SHELL_WRITE_STALL_TIMEOUT: Duration = Duration::from_secs(15);

/// `write_all` for the non-blocking shell channel. libssh2 reports a full
/// socket as EAGAIN and a closed remote window as a zero-byte write; both are
/// retryable, so neither may end the shell the way `Write::write_all` would.
fn write_all_with_backpressure<W: Write>(
    writer: &mut W,
    mut data: &[u8],
    stall_timeout: Duration,
) -> std::io::Result<()> {
    let mut stalled_since = Instant::now();
    while !data.is_empty() {
        match writer.write(data) {
            Ok(0) => {}
            Ok(written) => {
                data = &data[written..];
                stalled_since = Instant::now();
                continue;
            }
            Err(error) if is_transient_shell_io_error(&error) => {}
            Err(error) => return Err(error),
        }
        if stalled_since.elapsed() >= stall_timeout {
            return Err(std::io::Error::other(format!(
                "the remote end accepted no input for {}s",
                stall_timeout.as_secs()
            )));
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    Ok(())
}

/// ssh2 turns a libssh2 failure into an `io::Error` carrying only the message,
/// so the numeric code (the actual cause) is recovered from the session.
fn libssh2_code_label(error: &ssh2::Error) -> String {
    let SshErrorCode::Session(code) = error.code() else {
        return error.to_string();
    };
    let name = match code {
        -1 => "SOCKET_NONE",
        -4 => "INVALID_MAC",
        -7 => "SOCKET_SEND",
        -9 => "TIMEOUT",
        -12 => "DECRYPT",
        -13 => "SOCKET_DISCONNECT",
        -14 => "PROTO",
        -26 => "CHANNEL_CLOSED",
        -27 => "CHANNEL_EOF_SENT",
        -30 => "SOCKET_TIMEOUT",
        -37 => "EAGAIN",
        -43 => "SOCKET_RECV",
        -44 => "ENCRYPT",
        -45 => "BAD_SOCKET",
        -47 => "CHANNEL_WINDOW_FULL",
        -52 => "MAC_FAILURE",
        _ => "unmapped",
    };
    format!("libssh2 code {code} LIBSSH2_ERROR_{name}")
}

fn describe_shell_io_error(session: &Session, error: &std::io::Error) -> String {
    match ssh2::Error::last_session_error(session) {
        Some(last) => format!("{error} ({})", libssh2_code_label(&last)),
        None => error.to_string(),
    }
}

fn write_shell_input(
    channel: &mut ssh2::Channel,
    session: &Session,
    data: &[u8],
) -> Result<(), String> {
    write_all_with_backpressure(channel, data, SHELL_WRITE_STALL_TIMEOUT)
        .map_err(|error| describe_shell_io_error(session, &error))?;
    match channel.flush() {
        Err(error) if !is_transient_shell_io_error(&error) => {
            Err(describe_shell_io_error(session, &error))
        }
        _ => Ok(()),
    }
}

fn emit_shell_error(session_id: &str, message: &str, emitter: &DynEventEmitter) {
    let payload = SshShellError {
        session_id: session_id.to_string(),
        message: message.to_string(),
        kind: None,
        attempt: None,
        max_attempts: None,
    };
    let _ = emitter.emit_event(
        "ssh-error",
        serde_json::to_value(&payload).unwrap_or_default(),
    );
}

/// Non-fatal transport state for the UI ("reconnecting" / "recovered").
fn emit_shell_transport_notice(
    session_id: &str,
    kind: &str,
    message: &str,
    attempt: u32,
    max_attempts: u32,
    emitter: &DynEventEmitter,
) {
    let payload = SshShellError {
        session_id: session_id.to_string(),
        message: message.to_string(),
        kind: Some(kind.to_string()),
        attempt: Some(attempt),
        max_attempts: Some(max_attempts),
    };
    let _ = emitter.emit_event(
        "ssh-error",
        serde_json::to_value(&payload).unwrap_or_default(),
    );
}

/// Last libssh2 session error code, used because `ssh2` flattens its error
/// into an `io::Error` that carries only the message.
fn last_session_code(session: &Session) -> Option<i32> {
    match ssh2::Error::last_session_error(session)?.code() {
        SshErrorCode::Session(code) => Some(code),
        _ => None,
    }
}

/// Outcome of one shell read failure after classification and retry policy.
#[derive(Debug, PartialEq, Eq)]
enum ShellReadFailureOutcome {
    /// Keep the shell; retry the read after `delay`.
    Retry { attempt: u32, delay: Duration },
    /// Declare the transport dead.
    Fatal { attempts: u32 },
}

fn shell_read_failure_outcome(
    tracker: &mut FailureTracker,
    class: SshErrorClass,
) -> ShellReadFailureOutcome {
    match tracker.on_failure(class) {
        RetryDecision::Retry { attempt, delay } => {
            ShellReadFailureOutcome::Retry { attempt, delay }
        }
        RetryDecision::GiveUp { attempts } => ShellReadFailureOutcome::Fatal { attempts },
    }
}

#[derive(Debug)]
struct PendingSshConnection {
    cancellation: tokio::sync::watch::Sender<bool>,
}

impl PendingSshConnection {
    fn new() -> Self {
        let (cancellation, _receiver) = tokio::sync::watch::channel(false);
        Self { cancellation }
    }

    fn cancel(&self) {
        self.cancellation.send_replace(true);
    }

    fn is_cancelled(&self) -> bool {
        *self.cancellation.borrow()
    }

    async fn cancelled(&self) {
        let mut cancellation = self.cancellation.subscribe();
        if *cancellation.borrow_and_update() {
            return;
        }
        while cancellation.changed().await.is_ok() {
            if *cancellation.borrow_and_update() {
                return;
            }
        }
    }
}

type PendingSshConnections =
    std::sync::Arc<StdMutex<HashMap<String, std::sync::Arc<PendingSshConnection>>>>;

pub const SSH_CONNECTION_TIMEOUT_ERROR_CODE: &str = "SSH_CONNECTION_TIMEOUT";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SshConnectionTimeoutError {
    Phase { phase: String, timeout_ms: u64 },
}

impl std::fmt::Display for SshConnectionTimeoutError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Phase { phase, timeout_ms } => write!(
                formatter,
                "{SSH_CONNECTION_TIMEOUT_ERROR_CODE}: SSH establishment phase '{phase}' exceeded its {timeout_ms} ms deadline"
            ),
        }
    }
}

impl std::error::Error for SshConnectionTimeoutError {}

fn contextualize_ssh_connection_error(context: &str, error: String) -> String {
    if let Some(detail) = error.strip_prefix(SSH_CONNECTION_TIMEOUT_ERROR_CODE) {
        let detail = detail.trim_start_matches(':').trim_start();
        format!("{SSH_CONNECTION_TIMEOUT_ERROR_CODE}: {context}: {detail}")
    } else {
        format!("{context}: {error}")
    }
}

const ESTABLISHMENT_ACTIVE: u8 = 0;
const ESTABLISHMENT_TIMED_OUT: u8 = 1;
const ESTABLISHMENT_CANCELLED: u8 = 2;
const ESTABLISHMENT_COMPLETED: u8 = 3;

fn clamped_ssh_establishment_timeout(configured_secs: Option<u64>) -> Duration {
    Duration::from_secs(configured_secs.unwrap_or(DEFAULT_SSH_ESTABLISHMENT_TIMEOUT.as_secs()))
        .clamp(MIN_SSH_ESTABLISHMENT_TIMEOUT, MAX_SSH_ESTABLISHMENT_TIMEOUT)
}

fn clamped_ssh_hop_timeout(configured_ms: u64) -> Duration {
    Duration::from_millis(configured_ms).clamp(MIN_SSH_HOP_TIMEOUT, MAX_SSH_HOP_TIMEOUT)
}

fn duration_millis_u64(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

fn is_native_ssh_socket_timeout(error: &str) -> bool {
    error.contains("[Session(-9)]") || error.contains("Timed out waiting on socket")
}

fn shutdown_establishment_sockets(sockets: &StdMutex<Vec<TcpStream>>) {
    let sockets = sockets
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for socket in sockets.iter() {
        let _ = socket.shutdown(Shutdown::Both);
    }
}

struct SshEstablishmentControl {
    diagnostics: OnceLock<establishment_diagnostics::Attempt>,
    health: sorng_core::route_health::RouteHealth,
    health_final_index: AtomicUsize,
    health_proxy_index: AtomicUsize,
    /// Overall establishment deadline. It moves only while a person is asked
    /// to decide (host-key confirmation): waiting for a human must not spend
    /// the network deadline. Every sleeper re-reads it on change.
    deadline: tokio::sync::watch::Sender<Instant>,
    overall_timeout: Duration,
    /// Fixed first-party phase names with elapsed time, in entry order. The
    /// last entry is the stage an overall deadline interrupted.
    stages: StdMutex<Vec<(String, Instant, Option<Duration>)>>,
    cancellation: Arc<PendingSshConnection>,
    sockets: Arc<StdMutex<Vec<TcpStream>>>,
    outcome: Arc<AtomicU8>,
    runtime: tokio::runtime::Handle,
    watchdog: StdMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl SshEstablishmentControl {
    fn new(
        config: &SshConnectionConfig,
        cancellation: Arc<PendingSshConnection>,
    ) -> Result<Arc<Self>, String> {
        let policy = establishment_diagnostics::IpPolicy::parse(&config.ip_protocol)?;
        let control = Self::new_with_timeout(
            clamped_ssh_establishment_timeout(config.connect_timeout),
            cancellation,
        )?;
        let _ = control
            .diagnostics
            .set(establishment_diagnostics::Attempt::new(
                &config.host,
                config.port,
                policy,
                control.overall_timeout,
            ));
        control.health_final_index.store(
            super::route_health::initialize(config, &control.health),
            Ordering::Relaxed,
        );
        Ok(control)
    }

    fn new_with_timeout(
        overall_timeout: Duration,
        cancellation: Arc<PendingSshConnection>,
    ) -> Result<Arc<Self>, String> {
        let overall_timeout = overall_timeout.clamp(
            #[cfg(not(test))]
            MIN_SSH_ESTABLISHMENT_TIMEOUT,
            #[cfg(test)]
            Duration::from_millis(10),
            MAX_SSH_ESTABLISHMENT_TIMEOUT,
        );
        let runtime = tokio::runtime::Handle::try_current()
            .map_err(|error| format!("SSH establishment requires a Tokio runtime: {error}"))?;
        let deadline = Instant::now() + overall_timeout;
        let sockets = Arc::new(StdMutex::new(Vec::new()));
        let outcome = Arc::new(AtomicU8::new(ESTABLISHMENT_ACTIVE));
        let watchdog_sockets = Arc::clone(&sockets);
        let watchdog_outcome = Arc::clone(&outcome);
        let watchdog_cancellation = Arc::clone(&cancellation);
        let (deadline_tx, mut watchdog_deadline) = tokio::sync::watch::channel(deadline);
        let watchdog = runtime.spawn(async move {
            tokio::select! {
                biased;
                _ = watchdog_cancellation.cancelled() => {
                    if watchdog_outcome.compare_exchange(
                        ESTABLISHMENT_ACTIVE,
                        ESTABLISHMENT_CANCELLED,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ).is_ok() {
                        shutdown_establishment_sockets(&watchdog_sockets);
                    }
                }
                _ = wait_for_establishment_deadline(&mut watchdog_deadline) => {
                    if watchdog_outcome.compare_exchange(
                        ESTABLISHMENT_ACTIVE,
                        ESTABLISHMENT_TIMED_OUT,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ).is_ok() {
                        shutdown_establishment_sockets(&watchdog_sockets);
                    }
                }
            }
        });

        Ok(Arc::new(Self {
            diagnostics: OnceLock::new(),
            health: Default::default(),
            health_final_index: AtomicUsize::new(0),
            health_proxy_index: AtomicUsize::new(0),
            deadline: deadline_tx,
            overall_timeout,
            stages: StdMutex::new(Vec::new()),
            cancellation,
            sockets,
            outcome,
            runtime,
            watchdog: StdMutex::new(Some(watchdog)),
        }))
    }

    fn timeout_error(&self, phase: &str, timeout: Duration) -> String {
        SshConnectionTimeoutError::Phase {
            phase: phase.to_string(),
            timeout_ms: duration_millis_u64(timeout),
        }
        .to_string()
    }

    fn trigger(&self, outcome: u8) {
        let transition = self.outcome.compare_exchange(
            ESTABLISHMENT_ACTIVE,
            outcome,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
        if transition.is_ok() || transition == Err(outcome) {
            shutdown_establishment_sockets(&self.sockets);
        }
    }

    fn deadline(&self) -> Instant {
        *self.deadline.borrow()
    }

    /// Completes when the overall deadline passes, following any extension.
    async fn overall_deadline_elapsed(&self) {
        let mut deadline = self.deadline.subscribe();
        wait_for_establishment_deadline(&mut deadline).await;
    }

    /// A phase that started on the overall deadline keeps following it, so a
    /// paused deadline also pauses the phase that is waiting for a person.
    async fn phase_deadline_elapsed(&self, deadline: Instant, follows_overall: bool) {
        if follows_overall {
            self.overall_deadline_elapsed().await;
        } else {
            tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await;
        }
    }

    /// Record entry into a fixed, first-party establishment phase.
    fn enter_stage(&self, phase: &str) {
        let now = Instant::now();
        let mut stages = self.stages.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(last) = stages.last_mut() {
            if last.0 == phase {
                return;
            }
            if last.2.is_none() {
                last.2 = Some(now.saturating_duration_since(last.1));
            }
        }
        if stages.len() < 64 {
            stages.push((phase.to_string(), now, None));
        }
    }

    /// The stage that was active when the establishment stopped.
    fn active_stage(&self) -> String {
        self.stages
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last()
            .map(|(phase, _, _)| phase.clone())
            .unwrap_or_else(|| "overall".to_string())
    }

    /// `phase=ms` pairs. Phase names are fixed literals; never endpoint data.
    fn stage_timings(&self) -> String {
        let now = Instant::now();
        self.stages
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(phase, started, elapsed)| {
                let elapsed = elapsed.unwrap_or_else(|| now.saturating_duration_since(*started));
                format!("{phase}={}ms", elapsed.as_millis())
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// The overall deadline fired: name the stage it interrupted.
    fn overall_timeout_error(&self) -> String {
        let phase = self.active_stage();
        log::warn!(
            target: "ssh::establishment",
            "SSH establishment deadline exceeded in phase '{phase}' after {} ms; stage timings: {}",
            self.overall_timeout.as_millis(),
            self.stage_timings()
        );
        self.timeout_error(&phase, self.overall_timeout)
    }

    /// Stop charging the network deadline while a person decides. The budget
    /// left when the question was asked is restored when the guard drops.
    fn suspend_for_user_decision(&self, decision_timeout: Duration) -> UserDecisionSuspension<'_> {
        let now = Instant::now();
        let remaining = self.deadline().saturating_duration_since(now);
        if self.outcome.load(Ordering::Acquire) == ESTABLISHMENT_ACTIVE && !remaining.is_zero() {
            self.deadline
                .send_replace(now + decision_timeout + remaining + Duration::from_secs(1));
        }
        UserDecisionSuspension {
            control: self,
            remaining,
        }
    }

    fn expire_phase(&self, deadline: Instant) {
        if deadline >= self.deadline() {
            self.trigger(ESTABLISHMENT_TIMED_OUT);
        } else {
            shutdown_establishment_sockets(&self.sockets);
        }
    }

    fn ensure_active(&self, phase: &str) -> Result<(), String> {
        if self.cancellation.is_cancelled()
            || self.outcome.load(Ordering::Acquire) == ESTABLISHMENT_CANCELLED
        {
            self.trigger(ESTABLISHMENT_CANCELLED);
            return Err("SSH connection cancelled".to_string());
        }
        if Instant::now() >= self.deadline()
            || self.outcome.load(Ordering::Acquire) == ESTABLISHMENT_TIMED_OUT
        {
            self.trigger(ESTABLISHMENT_TIMED_OUT);
            let phase = if phase == "overall" {
                self.active_stage()
            } else {
                phase.to_string()
            };
            return Err(self.timeout_error(&phase, self.overall_timeout));
        }
        Ok(())
    }

    fn effective_deadline(&self, requested: Duration) -> Result<(Instant, Duration), String> {
        self.ensure_active("overall")?;
        let now = Instant::now();
        let remaining = self.deadline().saturating_duration_since(now);
        let effective = requested.min(remaining);
        Ok((now + effective, effective))
    }

    async fn run_async_phase<T, F>(
        &self,
        phase: &str,
        requested: Duration,
        future: F,
    ) -> Result<T, String>
    where
        F: Future<Output = Result<T, String>>,
    {
        let (deadline, effective) = self.effective_deadline(requested)?;
        self.enter_stage(phase);
        self.run_async_until(phase, deadline, effective, future)
            .await
    }

    async fn run_async_until<T, F>(
        &self,
        phase: &str,
        deadline: Instant,
        effective: Duration,
        future: F,
    ) -> Result<T, String>
    where
        F: Future<Output = Result<T, String>>,
    {
        let observation = super::route_health::phase_operation(
            &self.health,
            phase,
            self.health_final_index.load(Ordering::Relaxed),
            self.health_proxy_index.load(Ordering::Relaxed),
        );
        let follows_overall = deadline >= self.deadline();
        tokio::pin!(future);
        let result = tokio::select! {
            biased;
            _ = self.cancellation.cancelled() => {
                self.trigger(ESTABLISHMENT_CANCELLED);
                Err("SSH connection cancelled".to_string())
            }
            _ = self.phase_deadline_elapsed(deadline, follows_overall) => {
                self.expire_phase(if follows_overall { self.deadline() } else { deadline });
                Err(self.timeout_error(phase, effective))
            }
            result = &mut future => result,
        };
        if let Some(observation) = observation {
            observation.finish(result.is_ok());
        }
        result
    }

    async fn run_isolated_local_phase<T, F>(
        self: &Arc<Self>,
        phase: &str,
        requested: Duration,
        session_lease: Option<Arc<SshSessionAdmissionLease>>,
        operation: F,
    ) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&SshIsolatedPhaseContext) -> Result<T, String> + Send + 'static,
    {
        self.run_isolated_local_phase_with_admission(
            phase,
            requested,
            session_lease,
            ssh_local_phase_admission(),
            operation,
        )
        .await
    }

    async fn run_isolated_local_phase_with_admission<T, F>(
        self: &Arc<Self>,
        phase: &str,
        requested: Duration,
        session_lease: Option<Arc<SshSessionAdmissionLease>>,
        admission: Arc<Semaphore>,
        operation: F,
    ) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&SshIsolatedPhaseContext) -> Result<T, String> + Send + 'static,
    {
        let (deadline, effective) = self.effective_deadline(requested)?;
        // Queueing for a local worker is its own stage: it is not the network.
        self.enter_stage(&format!("{phase}-admission"));
        let permit = self
            .run_async_until(phase, deadline, effective, async move {
                admission
                    .acquire_owned()
                    .await
                    .map_err(|_| "SSH local phase admission is closed".to_string())
            })
            .await?;
        self.enter_stage(phase);
        let follows_overall = deadline >= self.deadline();
        let context = SshIsolatedPhaseContext {
            control: Arc::clone(self),
            phase: phase.to_string(),
            deadline,
            follows_overall,
            effective,
        };
        let worker = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _session_lease = session_lease;
            operation(&context)
        });
        self.run_async_until(phase, deadline, effective, async move {
            worker
                .await
                .map_err(|error| format!("SSH local phase worker failed: {error}"))?
        })
        .await
    }

    fn track_blocking_socket(&self, stream: &TcpStream, phase: &str) -> Result<(), String> {
        self.ensure_active(phase)?;
        let remaining = self.deadline().saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            self.trigger(ESTABLISHMENT_TIMED_OUT);
            return Err(self.timeout_error(phase, self.overall_timeout));
        }
        // Windows socket clones do not reliably share SO_RCVTIMEO/SO_SNDTIMEO
        // resets with the retained handle. The watchdog's shutdown clone plus
        // libssh2's per-call timeout provide the deadline there without leaking
        // a one-shot establishment timeout into the live session.
        #[cfg(not(windows))]
        {
            let remaining = remaining.max(Duration::from_millis(1));
            stream.set_read_timeout(Some(remaining)).map_err(|error| {
                format!("Failed to configure SSH establishment read deadline: {error}")
            })?;
            stream.set_write_timeout(Some(remaining)).map_err(|error| {
                format!("Failed to configure SSH establishment write deadline: {error}")
            })?;
        }
        let tracked = stream
            .try_clone()
            .map_err(|error| format!("Failed to track SSH establishment socket: {error}"))?;
        self.sockets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(tracked);
        self.ensure_active(phase)
    }

    fn complete(&self) -> Result<(), String> {
        self.ensure_active("overall")?;
        if self
            .outcome
            .compare_exchange(
                ESTABLISHMENT_ACTIVE,
                ESTABLISHMENT_COMPLETED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_err()
        {
            self.ensure_active("overall")?;
            return Err("SSH establishment state transition failed".to_string());
        }
        if let Some(watchdog) = self
            .watchdog
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            watchdog.abort();
        }
        let mut sockets = self
            .sockets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        #[cfg(not(windows))]
        let reset_result = {
            let mut reset_error = None;
            for socket in sockets.iter() {
                if let Err(error) = socket.set_read_timeout(None) {
                    reset_error.get_or_insert_with(|| {
                        format!("Failed to clear SSH establishment read deadline: {error}")
                    });
                }
                if let Err(error) = socket.set_write_timeout(None) {
                    reset_error.get_or_insert_with(|| {
                        format!("Failed to clear SSH establishment write deadline: {error}")
                    });
                }
            }
            reset_error
        };
        #[cfg(not(windows))]
        if let Some(error) = reset_result {
            for socket in sockets.iter() {
                let _ = socket.shutdown(Shutdown::Both);
            }
            sockets.clear();
            return Err(error);
        }
        sockets.clear();
        Ok(())
    }

    fn arm_blocking_phase(
        self: &Arc<Self>,
        phase: &str,
        requested: Duration,
    ) -> Result<SshBlockingPhaseGuard, String> {
        let (deadline, effective) = self.effective_deadline(requested)?;
        self.enter_stage(phase);
        let cancellation = Arc::clone(&self.cancellation);
        let sockets = Arc::clone(&self.sockets);
        let outcome = Arc::clone(&self.outcome);
        let is_overall_deadline = deadline >= self.deadline();
        let task = self.runtime.spawn(async move {
            tokio::select! {
                biased;
                _ = cancellation.cancelled() => {
                    if outcome.compare_exchange(
                        ESTABLISHMENT_ACTIVE,
                        ESTABLISHMENT_CANCELLED,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ).is_ok() {
                        shutdown_establishment_sockets(&sockets);
                    }
                }
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                    if is_overall_deadline {
                        if outcome.compare_exchange(
                            ESTABLISHMENT_ACTIVE,
                            ESTABLISHMENT_TIMED_OUT,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        ).is_ok() {
                            shutdown_establishment_sockets(&sockets);
                        }
                    } else {
                        shutdown_establishment_sockets(&sockets);
                    }
                }
            }
        });
        Ok(SshBlockingPhaseGuard {
            control: Arc::clone(self),
            phase: phase.to_string(),
            deadline,
            effective,
            is_overall_deadline,
            task: Some(task),
        })
    }

    fn run_blocking_phase<T, F>(
        self: &Arc<Self>,
        phase: &str,
        requested: Duration,
        operation: F,
    ) -> Result<T, String>
    where
        F: FnOnce(&SshBlockingPhaseGuard) -> Result<T, String>,
    {
        let observation = super::route_health::phase_operation(
            &self.health,
            phase,
            self.health_final_index.load(Ordering::Relaxed),
            self.health_proxy_index.load(Ordering::Relaxed),
        );
        let guard = self.arm_blocking_phase(phase, requested)?;
        let result = operation(&guard);
        let result = guard.finish(result);
        if let Some(observation) = observation {
            observation.finish(result.is_ok());
        }
        result
    }
}

impl Drop for SshEstablishmentControl {
    fn drop(&mut self) {
        if let Ok(watchdog) = self.watchdog.get_mut() {
            if let Some(watchdog) = watchdog.take() {
                watchdog.abort();
            }
        }
        self.sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

struct SshBlockingPhaseGuard {
    control: Arc<SshEstablishmentControl>,
    phase: String,
    deadline: Instant,
    effective: Duration,
    is_overall_deadline: bool,
    task: Option<tokio::task::JoinHandle<()>>,
}

trait SshDeadlinePhase {
    fn ensure_active(&self) -> Result<(), String>;
    fn configure_session_timeout(&self, session: &Session) -> Result<(), String>;
}

struct SshIsolatedPhaseContext {
    control: Arc<SshEstablishmentControl>,
    phase: String,
    deadline: Instant,
    follows_overall: bool,
    effective: Duration,
}

/// Restores the network budget left when a person was asked to decide.
struct UserDecisionSuspension<'a> {
    control: &'a SshEstablishmentControl,
    remaining: Duration,
}

impl Drop for UserDecisionSuspension<'_> {
    fn drop(&mut self) {
        if self.control.outcome.load(Ordering::Acquire) == ESTABLISHMENT_ACTIVE
            && !self.remaining.is_zero()
        {
            self.control
                .deadline
                .send_replace(Instant::now() + self.remaining);
        }
    }
}

/// Completes once the watched deadline has passed, re-arming on every change.
async fn wait_for_establishment_deadline(deadline: &mut tokio::sync::watch::Receiver<Instant>) {
    loop {
        let current = *deadline.borrow_and_update();
        if Instant::now() >= current {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(current)) => {}
            changed = deadline.changed() => {
                if changed.is_err() {
                    // The control is gone; its last deadline still applies.
                    tokio::time::sleep_until(tokio::time::Instant::from_std(current)).await;
                    return;
                }
            }
        }
    }
}

impl SshIsolatedPhaseContext {
    fn current_deadline(&self) -> Instant {
        if self.follows_overall {
            self.control.deadline()
        } else {
            self.deadline
        }
    }

    async fn run_async<T, F>(&self, future: F) -> Result<T, String>
    where
        F: Future<Output = Result<T, String>>,
    {
        self.control
            .run_async_until(&self.phase, self.deadline, self.effective, future)
            .await
    }
}

impl SshDeadlinePhase for SshIsolatedPhaseContext {
    fn ensure_active(&self) -> Result<(), String> {
        self.control.ensure_active(&self.phase)?;
        let deadline = self.current_deadline();
        if Instant::now() >= deadline {
            self.control.expire_phase(deadline);
            return Err(self.control.timeout_error(&self.phase, self.effective));
        }
        Ok(())
    }

    fn configure_session_timeout(&self, session: &Session) -> Result<(), String> {
        self.ensure_active()?;
        let remaining = self
            .current_deadline()
            .saturating_duration_since(Instant::now());
        let timeout_ms = remaining
            .as_millis()
            .saturating_add(1)
            .clamp(1, u32::MAX as u128) as u32;
        session.set_timeout(timeout_ms);
        Ok(())
    }
}

impl SshDeadlinePhase for SshBlockingPhaseGuard {
    fn ensure_active(&self) -> Result<(), String> {
        self.control.ensure_active(&self.phase)?;
        if Instant::now() >= self.deadline {
            self.control.expire_phase(self.deadline);
            return Err(self.control.timeout_error(&self.phase, self.effective));
        }
        Ok(())
    }

    fn configure_session_timeout(&self, session: &Session) -> Result<(), String> {
        self.ensure_active()?;
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        let timeout_ms = remaining
            .as_millis()
            .saturating_add(1)
            .clamp(1, u32::MAX as u128) as u32;
        session.set_timeout(timeout_ms);
        Ok(())
    }
}

impl SshBlockingPhaseGuard {
    fn finish<T>(mut self, result: Result<T, String>) -> Result<T, String> {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if self.control.cancellation.is_cancelled()
            || self.control.outcome.load(Ordering::Acquire) == ESTABLISHMENT_CANCELLED
        {
            self.control.trigger(ESTABLISHMENT_CANCELLED);
            return Err("SSH connection cancelled".to_string());
        }
        let native_socket_timeout = result
            .as_ref()
            .is_err_and(|error| is_native_ssh_socket_timeout(error));
        if Instant::now() >= self.deadline
            || self.control.outcome.load(Ordering::Acquire) == ESTABLISHMENT_TIMED_OUT
            || native_socket_timeout
        {
            if self.is_overall_deadline {
                self.control.trigger(ESTABLISHMENT_TIMED_OUT);
            } else {
                shutdown_establishment_sockets(&self.control.sockets);
            }
            return Err(self.control.timeout_error(&self.phase, self.effective));
        }
        result
    }
}

impl Drop for SshBlockingPhaseGuard {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

pub const SSH_SESSION_CAPACITY_ERROR_CODE: &str = "SSH_SESSION_CAPACITY";
pub const SSH_HANDSHAKE_CAPACITY_ERROR_CODE: &str = "SSH_HANDSHAKE_CAPACITY";
pub const SSH_CONFIG_CAPACITY_ERROR_CODE: &str = "SSH_CONFIG_CAPACITY";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SshConnectionAdmissionError {
    SessionCapacity { limit: usize },
    HandshakeCapacity { limit: usize },
    ConfigTooLarge { bytes: usize, limit: usize },
    ConfigBudget { bytes: usize, limit: usize },
    ConfigAccounting,
}

impl std::fmt::Display for SshConnectionAdmissionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionCapacity { limit } => write!(
                formatter,
                "{SSH_SESSION_CAPACITY_ERROR_CODE}: active or pending SSH session limit reached ({limit})"
            ),
            Self::HandshakeCapacity { limit } => write!(
                formatter,
                "{SSH_HANDSHAKE_CAPACITY_ERROR_CODE}: concurrent SSH handshake limit reached ({limit})"
            ),
            Self::ConfigTooLarge { bytes, limit } => write!(
                formatter,
                "{SSH_CONFIG_CAPACITY_ERROR_CODE}: retained SSH connection configuration is {bytes} bytes; limit is {limit} bytes"
            ),
            Self::ConfigBudget { bytes, limit } => write!(
                formatter,
                "{SSH_CONFIG_CAPACITY_ERROR_CODE}: aggregate retained SSH configuration budget reached while reserving {bytes} bytes ({limit} byte limit)"
            ),
            Self::ConfigAccounting => write!(
                formatter,
                "{SSH_CONFIG_CAPACITY_ERROR_CODE}: SSH configuration size accounting overflowed"
            ),
        }
    }
}

impl std::error::Error for SshConnectionAdmissionError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SshConnectionAdmissionLimits {
    max_sessions: usize,
    max_handshakes: usize,
    max_config_bytes: usize,
    config_budget_bytes: usize,
}

impl Default for SshConnectionAdmissionLimits {
    fn default() -> Self {
        Self {
            max_sessions: MAX_ACTIVE_OR_PENDING_SSH_SESSIONS,
            max_handshakes: MAX_CONCURRENT_SSH_HANDSHAKES,
            max_config_bytes: MAX_SSH_RETAINED_CONFIG_BYTES,
            config_budget_bytes: MAX_SSH_RETAINED_CONFIG_BUDGET_BYTES,
        }
    }
}

#[derive(Debug)]
struct SshConnectionAdmission {
    session_slots: Arc<Semaphore>,
    handshake_slots: Arc<Semaphore>,
    config_bytes: Arc<Semaphore>,
    limits: SshConnectionAdmissionLimits,
}

impl SshConnectionAdmission {
    fn new(limits: SshConnectionAdmissionLimits) -> Arc<Self> {
        assert!(limits.max_sessions > 0);
        assert!(limits.max_handshakes > 0);
        assert!(limits.max_config_bytes > 0);
        assert!(limits.config_budget_bytes > 0);
        assert!(limits.max_handshakes < limits.max_sessions);
        assert!(u32::try_from(limits.config_budget_bytes).is_ok());
        Arc::new(Self {
            session_slots: Arc::new(Semaphore::new(limits.max_sessions)),
            handshake_slots: Arc::new(Semaphore::new(limits.max_handshakes)),
            config_bytes: Arc::new(Semaphore::new(limits.config_budget_bytes)),
            limits,
        })
    }

    fn reserve_session(
        self: &Arc<Self>,
        config: &SshConnectionConfig,
    ) -> Result<Arc<SshSessionAdmissionLease>, SshConnectionAdmissionError> {
        let payload_bytes = retained_ssh_config_bytes(config)?;
        if payload_bytes > self.limits.max_config_bytes {
            return Err(SshConnectionAdmissionError::ConfigTooLarge {
                bytes: payload_bytes,
                limit: self.limits.max_config_bytes,
            });
        }
        // Reserve the full per-session ceiling up front. Runtime auth updates
        // may replace serde-skipped secrets, so charging only the initial byte
        // count would let retained state grow beyond the aggregate budget.
        let reserved_bytes = self.limits.max_config_bytes;
        let payload_permits = u32::try_from(reserved_bytes)
            .map_err(|_| SshConnectionAdmissionError::ConfigAccounting)?;
        let session_slot = Arc::clone(&self.session_slots)
            .try_acquire_owned()
            .map_err(|_| SshConnectionAdmissionError::SessionCapacity {
                limit: self.limits.max_sessions,
            })?;
        let config_bytes =
            match Arc::clone(&self.config_bytes).try_acquire_many_owned(payload_permits) {
                Ok(permit) => permit,
                Err(_) => {
                    drop(session_slot);
                    return Err(SshConnectionAdmissionError::ConfigBudget {
                        bytes: reserved_bytes,
                        limit: self.limits.config_budget_bytes,
                    });
                }
            };
        Ok(Arc::new(SshSessionAdmissionLease {
            _session_slot: session_slot,
            _config_bytes: config_bytes,
            _retained_config_bytes: reserved_bytes,
        }))
    }

    fn reserve_handshake(
        self: &Arc<Self>,
    ) -> Result<OwnedSemaphorePermit, SshConnectionAdmissionError> {
        Arc::clone(&self.handshake_slots)
            .try_acquire_owned()
            .map_err(|_| SshConnectionAdmissionError::HandshakeCapacity {
                limit: self.limits.max_handshakes,
            })
    }

    #[cfg(test)]
    fn snapshot(&self) -> SshConnectionAdmissionSnapshot {
        SshConnectionAdmissionSnapshot {
            active_or_pending: self
                .limits
                .max_sessions
                .saturating_sub(self.session_slots.available_permits()),
            active_handshakes: self
                .limits
                .max_handshakes
                .saturating_sub(self.handshake_slots.available_permits()),
            retained_config_bytes: self
                .limits
                .config_budget_bytes
                .saturating_sub(self.config_bytes.available_permits()),
        }
    }
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SshConnectionAdmissionSnapshot {
    active_or_pending: usize,
    active_handshakes: usize,
    retained_config_bytes: usize,
}

#[derive(Debug)]
struct SshSessionAdmissionLease {
    _session_slot: OwnedSemaphorePermit,
    _config_bytes: OwnedSemaphorePermit,
    _retained_config_bytes: usize,
}

struct SshConnectionWorkerLease {
    _session: Arc<SshSessionAdmissionLease>,
    _handshake: OwnedSemaphorePermit,
    cleanup_key: PendingSshCleanupKey,
    _proxy_command_reservation: Option<super::proxy_command::ProxyCommandProducerReservation>,
}

static PROCESS_SSH_CONNECTION_ADMISSION: OnceLock<Arc<SshConnectionAdmission>> = OnceLock::new();

fn process_ssh_connection_admission() -> Arc<SshConnectionAdmission> {
    Arc::clone(
        PROCESS_SSH_CONNECTION_ADMISSION
            .get_or_init(|| SshConnectionAdmission::new(SshConnectionAdmissionLimits::default())),
    )
}

fn checked_add_retained_bytes(
    total: &mut usize,
    bytes: usize,
) -> Result<(), SshConnectionAdmissionError> {
    *total = total
        .checked_add(bytes)
        .ok_or(SshConnectionAdmissionError::ConfigAccounting)?;
    Ok(())
}

fn add_secret_bytes(
    total: &mut usize,
    secret: Option<&SecretString>,
) -> Result<(), SshConnectionAdmissionError> {
    if let Some(secret) = secret {
        checked_add_retained_bytes(total, secret.expose_secret().len())?;
    }
    Ok(())
}

fn add_secret_list_bytes(
    total: &mut usize,
    secrets: &[SecretString],
) -> Result<(), SshConnectionAdmissionError> {
    for secret in secrets {
        checked_add_retained_bytes(total, secret.expose_secret().len())?;
    }
    Ok(())
}

fn add_jump_secret_bytes(
    total: &mut usize,
    jump: &JumpHostConfig,
) -> Result<(), SshConnectionAdmissionError> {
    add_secret_bytes(total, jump.password.as_ref())?;
    add_secret_bytes(total, jump.private_key_passphrase.as_ref())?;
    add_secret_bytes(total, jump.totp_secret.as_ref())?;
    add_secret_list_bytes(total, &jump.keyboard_interactive_responses)
}

fn add_proxy_secret_bytes(
    total: &mut usize,
    proxy: &ProxyConfig,
) -> Result<(), SshConnectionAdmissionError> {
    add_secret_bytes(total, proxy.password.as_ref())
}

fn retained_ssh_config_bytes(
    config: &SshConnectionConfig,
) -> Result<usize, SshConnectionAdmissionError> {
    let mut total = serde_json::to_vec(config)
        .map_err(|_| SshConnectionAdmissionError::ConfigAccounting)?
        .len();
    add_secret_bytes(&mut total, config.password.as_ref())?;
    add_secret_bytes(&mut total, config.private_key_content.as_ref())?;
    add_secret_bytes(&mut total, config.private_key_passphrase.as_ref())?;
    add_secret_bytes(&mut total, config.totp_secret.as_ref())?;
    add_secret_list_bytes(&mut total, &config.keyboard_interactive_responses)?;
    add_secret_bytes(&mut total, config.sk_pin.as_ref())?;
    for jump in &config.jump_hosts {
        add_jump_secret_bytes(&mut total, jump)?;
    }
    if let Some(proxy) = &config.proxy_config {
        add_proxy_secret_bytes(&mut total, proxy)?;
    }
    if let Some(chain) = &config.proxy_chain {
        for proxy in &chain.proxies {
            add_proxy_secret_bytes(&mut total, proxy)?;
        }
    }
    if let Some(chain) = &config.mixed_chain {
        for hop in &chain.hops {
            match hop {
                ChainHop::SshJump(jump) => add_jump_secret_bytes(&mut total, jump)?,
                ChainHop::Proxy(proxy) => add_proxy_secret_bytes(&mut total, proxy)?,
            }
        }
    }
    if let Some(proxy_command) = &config.proxy_command {
        add_secret_bytes(&mut total, proxy_command.proxy_password.as_ref())?;
    }
    Ok(total.max(1))
}

const MAX_DETACHED_SSH_CLEANUP_WORKERS: usize = 4;
static NEXT_SSH_CLEANUP_GENERATION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct PendingSshCleanupKey {
    session_id: String,
    generation: u64,
}

impl PendingSshCleanupKey {
    fn new(session_id: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            generation: NEXT_SSH_CLEANUP_GENERATION.fetch_add(1, Ordering::AcqRel),
        }
    }
}

static PENDING_SSH_ARTIFACT_CLEANUPS: OnceLock<StdMutex<HashSet<PendingSshCleanupKey>>> =
    OnceLock::new();

fn pending_ssh_artifact_cleanups_lock(
) -> std::sync::MutexGuard<'static, HashSet<PendingSshCleanupKey>> {
    PENDING_SSH_ARTIFACT_CLEANUPS
        .get_or_init(|| StdMutex::new(HashSet::new()))
        .lock()
        .unwrap_or_else(|poisoned| {
            log::error!("Pending SSH artifact-cleanup registry was poisoned; recovering");
            poisoned.into_inner()
        })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DetachedSshCleanupOutcome {
    Complete,
    Retry,
}

type DetachedSshCleanupTask = Box<dyn FnMut() -> DetachedSshCleanupOutcome + Send + 'static>;
type DetachedSshCleanupSlot = Arc<StdMutex<Option<DetachedSshCleanupTask>>>;

struct DetachedSshCleanupQueueState {
    tasks: VecDeque<DetachedSshCleanupSlot>,
    in_flight: usize,
    shutting_down: bool,
}

struct DetachedSshCleanupShared {
    state: StdMutex<DetachedSshCleanupQueueState>,
    changed: std::sync::Condvar,
}

struct DetachedSshCleanupExecutor {
    shared: Arc<DetachedSshCleanupShared>,
    _workers: Vec<std::thread::JoinHandle<()>>,
}

static DETACHED_SSH_CLEANUP_EXECUTOR: OnceLock<Result<DetachedSshCleanupExecutor, String>> =
    OnceLock::new();

fn run_detached_ssh_cleanup_slot(slot: &DetachedSshCleanupSlot) -> DetachedSshCleanupOutcome {
    let mut task = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let outcome = match task.as_mut() {
        Some(task) => task(),
        None => DetachedSshCleanupOutcome::Complete,
    };
    if outcome == DetachedSshCleanupOutcome::Complete {
        task.take();
    }
    outcome
}

fn attempt_detached_ssh_cleanup(slot: &DetachedSshCleanupSlot) -> DetachedSshCleanupOutcome {
    let attempt_slot = Arc::clone(slot);
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        run_detached_ssh_cleanup_slot(&attempt_slot)
    })) {
        Ok(outcome) => outcome,
        Err(_) => {
            log::error!("Detached SSH cleanup task panicked; retaining task for retry");
            DetachedSshCleanupOutcome::Retry
        }
    }
}

fn run_detached_ssh_cleanup_until_complete(slot: &DetachedSshCleanupSlot) {
    while attempt_detached_ssh_cleanup(slot) == DetachedSshCleanupOutcome::Retry {
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn detached_ssh_cleanup_worker(shared: Arc<DetachedSshCleanupShared>) {
    loop {
        let slot = {
            let mut state = shared
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while state.tasks.is_empty() && !state.shutting_down {
                state = shared
                    .changed
                    .wait(state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            if state.shutting_down {
                return;
            }
            let Some(slot) = state.tasks.pop_front() else {
                continue;
            };
            state.in_flight += 1;
            slot
        };
        let outcome = attempt_detached_ssh_cleanup(&slot);
        if outcome == DetachedSshCleanupOutcome::Retry {
            std::thread::sleep(Duration::from_millis(10));
        }
        let mut state = shared
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        debug_assert!(state.in_flight > 0);
        state.in_flight -= 1;
        let retry_synchronously =
            outcome == DetachedSshCleanupOutcome::Retry && state.shutting_down;
        if outcome == DetachedSshCleanupOutcome::Retry && !state.shutting_down {
            state.tasks.push_back(Arc::clone(&slot));
        }
        drop(state);
        shared.changed.notify_all();
        if retry_synchronously {
            run_detached_ssh_cleanup_until_complete(&slot);
        }
    }
}

fn build_detached_ssh_cleanup_executor(
    mut spawn_worker: impl FnMut(
        usize,
        Arc<DetachedSshCleanupShared>,
    ) -> std::io::Result<std::thread::JoinHandle<()>>,
) -> Result<DetachedSshCleanupExecutor, String> {
    let shared = Arc::new(DetachedSshCleanupShared {
        state: StdMutex::new(DetachedSshCleanupQueueState {
            tasks: VecDeque::new(),
            in_flight: 0,
            shutting_down: false,
        }),
        changed: std::sync::Condvar::new(),
    });
    let mut workers = Vec::with_capacity(MAX_DETACHED_SSH_CLEANUP_WORKERS);
    for index in 0..MAX_DETACHED_SSH_CLEANUP_WORKERS {
        match spawn_worker(index, Arc::clone(&shared)) {
            Ok(worker) => workers.push(worker),
            Err(error) => {
                shared
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .shutting_down = true;
                shared.changed.notify_all();
                for worker in workers {
                    let _ = worker.join();
                }
                return Err(format!(
                    "Failed to initialize detached SSH cleanup worker {index}: {error}"
                ));
            }
        }
    }
    Ok(DetachedSshCleanupExecutor {
        shared,
        _workers: workers,
    })
}

fn initialize_detached_ssh_cleanup_executor() -> Result<DetachedSshCleanupExecutor, String> {
    build_detached_ssh_cleanup_executor(|index, shared| {
        std::thread::Builder::new()
            .name(format!("ssh-cleanup-reaper-{index}"))
            .spawn(move || detached_ssh_cleanup_worker(shared))
    })
}

fn detached_ssh_cleanup_executor() -> Result<&'static DetachedSshCleanupExecutor, String> {
    match DETACHED_SSH_CLEANUP_EXECUTOR.get_or_init(initialize_detached_ssh_cleanup_executor) {
        Ok(executor) => Ok(executor),
        Err(error) => Err(error.clone()),
    }
}

impl DetachedSshCleanupExecutor {
    fn enqueue(&self, slot: DetachedSshCleanupSlot) -> Result<(), String> {
        let mut state = self
            .shared
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.shutting_down {
            return Err("Detached SSH cleanup executor is shutting down".to_string());
        }
        while state.tasks.len().saturating_add(state.in_flight)
            >= MAX_ACTIVE_OR_PENDING_SSH_SESSIONS
            && !state.shutting_down
        {
            state = self
                .shared
                .changed
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        if state.shutting_down {
            return Err("Detached SSH cleanup executor is shutting down".to_string());
        }
        state.tasks.push_back(slot);
        drop(state);
        self.shared.changed.notify_all();
        Ok(())
    }
}

fn dispatch_detached_ssh_cleanup_with(
    task: impl FnMut() -> DetachedSshCleanupOutcome + Send + 'static,
    enqueue: impl FnOnce(DetachedSshCleanupSlot) -> Result<(), String>,
) {
    let slot: DetachedSshCleanupSlot = Arc::new(StdMutex::new(Some(Box::new(task))));
    let queued = enqueue(Arc::clone(&slot));
    if let Err(error) = queued {
        log::error!("{error}");
        // The original slot still owns the closure whenever initialization or
        // enqueue fails, so exceptional fallback cannot detach native handles.
        run_detached_ssh_cleanup_until_complete(&slot);
    }
}

fn dispatch_detached_ssh_cleanup(task: impl FnMut() -> DetachedSshCleanupOutcome + Send + 'static) {
    dispatch_detached_ssh_cleanup_with(task, |slot| detached_ssh_cleanup_executor()?.enqueue(slot));
}

fn dispatch_deduplicated_pending_ssh_cleanup(
    cleanup_key: &PendingSshCleanupKey,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
    mut cleanup_native: impl FnMut() -> Result<(), String> + Send + 'static,
    enqueue: impl FnOnce(DetachedSshCleanupSlot) -> Result<(), String>,
) {
    if !pending_ssh_artifact_cleanups_lock().insert(cleanup_key.clone()) {
        // The first cleanup owns an equivalent Arc admission lease and retains
        // the key through every retry. A duplicate Attempt/SetupGuard request
        // can return without consuming another bounded executor slot.
        return;
    }
    let cleanup_key = cleanup_key.clone();
    let mut admission_lease = admission_lease;
    let cleanup = move || {
        if cleanup_native().is_ok() {
            drop(admission_lease.take());
            pending_ssh_artifact_cleanups_lock().remove(&cleanup_key);
            DetachedSshCleanupOutcome::Complete
        } else {
            DetachedSshCleanupOutcome::Retry
        }
    };
    dispatch_detached_ssh_cleanup_with(cleanup, enqueue);
}

fn cleanup_pending_connection_artifacts_with(
    cleanup_key: &PendingSshCleanupKey,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
    enqueue: impl FnOnce(DetachedSshCleanupSlot) -> Result<(), String>,
) {
    if let Ok(mut pending_prompts) = PENDING_HOST_KEY_PROMPTS.lock() {
        pending_prompts.remove(&cleanup_key.session_id);
    }
    let session_id = cleanup_key.session_id.clone();
    dispatch_deduplicated_pending_ssh_cleanup(
        cleanup_key,
        admission_lease,
        move || super::proxy_command::stop_proxy_command_and_wait(&session_id),
        enqueue,
    );
}

fn cleanup_pending_connection_artifacts(
    cleanup_key: &PendingSshCleanupKey,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
) {
    cleanup_pending_connection_artifacts_with(cleanup_key, admission_lease, |slot| {
        detached_ssh_cleanup_executor()?.enqueue(slot)
    });
}

struct SshConnectionAttempt {
    session_id: String,
    cancellation: std::sync::Arc<PendingSshConnection>,
    pending_connections: PendingSshConnections,
    session_lease: Arc<SshSessionAdmissionLease>,
    handshake_lease: Option<OwnedSemaphorePermit>,
    cleanup_key: PendingSshCleanupKey,
    proxy_command_reservation: Option<super::proxy_command::ProxyCommandProducerReservation>,
    registered: bool,
}

impl SshConnectionAttempt {
    fn unregister(&mut self) {
        if let Ok(mut pending) = self.pending_connections.lock() {
            let owns_entry = pending
                .get(&self.session_id)
                .is_some_and(|current| std::sync::Arc::ptr_eq(current, &self.cancellation));
            if owns_entry {
                pending.remove(&self.session_id);
            }
        }
        self.registered = false;
    }

    fn take_worker_lease(&mut self) -> SshConnectionWorkerLease {
        SshConnectionWorkerLease {
            _session: Arc::clone(&self.session_lease),
            _handshake: self
                .handshake_lease
                .take()
                .expect("SSH connection attempt owns one handshake permit"),
            cleanup_key: self.cleanup_key.clone(),
            _proxy_command_reservation: self.proxy_command_reservation.take(),
        }
    }

    fn finish(mut self) -> (bool, Arc<SshSessionAdmissionLease>) {
        let cancelled = self.cancellation.is_cancelled();
        let session_lease = Arc::clone(&self.session_lease);
        self.unregister();
        (cancelled, session_lease)
    }
}

impl Drop for SshConnectionAttempt {
    fn drop(&mut self) {
        if self.registered {
            self.cancellation.cancel();
            self.unregister();
            // Producer acknowledgement must precede any cleanup dispatch that
            // can backpressure on the bounded queue. Otherwise a queued stop
            // can wait for this guard while this same Drop waits for capacity.
            drop(self.proxy_command_reservation.take());
            cleanup_pending_connection_artifacts(
                &self.cleanup_key,
                Some(Arc::clone(&self.session_lease)),
            );
        }
    }
}

struct SshConnectionSetupGuard {
    cleanup_key: PendingSshCleanupKey,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
    proxy_command_reservation: Option<super::proxy_command::ProxyCommandProducerReservation>,
    armed: bool,
}

impl SshConnectionSetupGuard {
    fn new(
        cleanup_key: PendingSshCleanupKey,
        admission_lease: Option<Arc<SshSessionAdmissionLease>>,
        proxy_command_reservation: Option<super::proxy_command::ProxyCommandProducerReservation>,
    ) -> Self {
        Self {
            cleanup_key,
            admission_lease,
            proxy_command_reservation,
            armed: true,
        }
    }

    fn proxy_command_reservation(
        &self,
    ) -> Option<&super::proxy_command::ProxyCommandProducerReservation> {
        self.proxy_command_reservation.as_ref()
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for SshConnectionSetupGuard {
    fn drop(&mut self) {
        // Release the exact producer generation before cleanup can wait for it
        // or backpressure on a queue filled with older cleanup requests.
        drop(self.proxy_command_reservation.take());
        if self.armed {
            cleanup_pending_connection_artifacts(&self.cleanup_key, self.admission_lease.take());
        }
    }
}

struct EstablishmentBridgeCleanup {
    intermediate_sessions: Vec<Session>,
    bridge_handles: Vec<std::thread::JoinHandle<()>>,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
}

impl EstablishmentBridgeCleanup {
    fn new(admission_lease: Option<Arc<SshSessionAdmissionLease>>) -> Result<Self, String> {
        detached_ssh_cleanup_executor()?;
        Ok(Self {
            intermediate_sessions: Vec::new(),
            bridge_handles: Vec::new(),
            admission_lease,
        })
    }

    fn from_parts(
        intermediate_sessions: Vec<Session>,
        bridge_handles: Vec<std::thread::JoinHandle<()>>,
        admission_lease: Option<Arc<SshSessionAdmissionLease>>,
    ) -> Self {
        Self {
            intermediate_sessions,
            bridge_handles,
            admission_lease,
        }
    }

    fn take_parts(&mut self) -> (Vec<Session>, Vec<std::thread::JoinHandle<()>>) {
        (
            std::mem::take(&mut self.intermediate_sessions),
            std::mem::take(&mut self.bridge_handles),
        )
    }
}

impl Drop for EstablishmentBridgeCleanup {
    fn drop(&mut self) {
        if self.intermediate_sessions.is_empty() && self.bridge_handles.is_empty() {
            return;
        }
        let mut intermediate_sessions = Some(std::mem::take(&mut self.intermediate_sessions));
        let mut bridge_handles = std::mem::take(&mut self.bridge_handles);
        let mut admission_lease = self.admission_lease.take();
        dispatch_detached_ssh_cleanup(move || {
            drop(intermediate_sessions.take());
            while let Some(handle) = bridge_handles.pop() {
                let _ = handle.join();
            }
            drop(admission_lease.take());
            DetachedSshCleanupOutcome::Complete
        });
    }
}

struct EstablishedSshConnection {
    session_id: String,
    session: Option<SshSession>,
    cleanup_session_lease: Option<Arc<SshSessionAdmissionLease>>,
}

impl Drop for EstablishedSshConnection {
    fn drop(&mut self) {
        let Some(session) = self.session.take() else {
            return;
        };
        let session_id = self.session_id.clone();
        let cleanup = DetachedSessionCleanup {
            session,
            admission_lease: self.cleanup_session_lease.take(),
        };
        if let Ok(mut pending_prompts) = PENDING_HOST_KEY_PROMPTS.lock() {
            pending_prompts.remove(&session_id);
        }

        let mut proxy_cleaned = false;
        let mut cleanup = Some(cleanup);
        let reap = move || {
            // Keep the session lease inside `cleanup` until ProxyCommand and
            // every native bridge worker have actually exited.
            if !proxy_cleaned {
                if super::proxy_command::stop_proxy_command_and_wait(&session_id).is_err() {
                    return DetachedSshCleanupOutcome::Retry;
                }
                proxy_cleaned = true;
            }
            if let Some(cleanup) = cleanup.take() {
                let _ = cleanup.finish_bridges(Instant::now() + SHELL_STOP_TIMEOUT);
            }
            DetachedSshCleanupOutcome::Complete
        };
        dispatch_detached_ssh_cleanup(reap);
    }
}

struct DetachedShellCleanup {
    session_id: String,
    target: ShellCleanupTarget,
    sender: Option<ShellMailboxSender>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl DetachedShellCleanup {
    fn request_shutdown(&self) {
        self.target.cancellation.store(true, Ordering::Release);
        if let Some(sender) = &self.sender {
            sender.request_close();
        }
    }

    async fn finish(mut self, deadline: tokio::time::Instant) -> Result<(), String> {
        let outcome = self
            .target
            .completion
            .wait_until(deadline)
            .await
            .map_err(|_| {
                format!(
                    "Timed out waiting for SSH shell generation {} to stop for session {}; worker detached safely",
                    self.target.generation, self.session_id
                )
            })?;

        if let Some(thread) = self.thread.take() {
            while !thread.is_finished() {
                if tokio::time::Instant::now() >= deadline {
                    return Err(format!(
                        "Timed out joining SSH shell generation {} for session {}; worker detached safely",
                        self.target.generation, self.session_id
                    ));
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            if thread.join().is_err() || outcome == ShellWorkerOutcome::Panicked {
                return Err(format!(
                    "SSH shell generation {} panicked for session {}",
                    self.target.generation, self.session_id
                ));
            }
        } else if outcome == ShellWorkerOutcome::Panicked {
            return Err(format!(
                "Detached SSH shell generation {} panicked for session {}",
                self.target.generation, self.session_id
            ));
        }
        Ok(())
    }
}

struct DetachedSessionCleanup {
    session: SshSession,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
}

impl DetachedSessionCleanup {
    fn finish_bridges(self, deadline: Instant) -> Result<(), String> {
        let DetachedSessionCleanup {
            session,
            admission_lease,
        } = self;
        let SshSession {
            id: session_id,
            session,
            mut port_forwards,
            keep_alive_handle,
            mut intermediate_sessions,
            mut bridge_handles,
            ..
        } = session;

        if let Some(handle) = keep_alive_handle {
            handle.abort();
        }
        for (_, forward) in port_forwards.drain() {
            forward.handle.abort();
        }

        // These potentially expensive native drops intentionally happen after
        // the service mutex has been released.
        drop(session);
        while let Some(intermediate) = intermediate_sessions.pop() {
            drop(intermediate);
        }
        let mut errors = Vec::new();
        let mut deadline_exceeded = false;
        for (index, handle) in bridge_handles.drain(..).enumerate() {
            while !handle.is_finished() {
                if Instant::now() >= deadline {
                    deadline_exceeded = true;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            if handle.join().is_err() {
                errors.push(format!(
                    "SSH bridge {} panicked while disconnecting session {}",
                    index, session_id
                ));
            }
        }
        if deadline_exceeded {
            errors.push(format!(
                "Timed out waiting for SSH bridges to stop for session {}; cleanup completed after the deadline",
                session_id
            ));
        }
        // Explicitly retain admission until all bridge joins above complete.
        drop(admission_lease);
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

struct SshDisconnectPlan {
    session_id: String,
    pending_connection: Option<Arc<PendingSshConnection>>,
    shell: Option<DetachedShellCleanup>,
    session: Option<DetachedSessionCleanup>,
}

fn dispatch_proxy_command_disconnect_cleanup(
    session_id: String,
    admission_lease: Option<Arc<SshSessionAdmissionLease>>,
) -> Option<tokio::task::JoinHandle<Result<(), String>>> {
    // `begin_connection_attempt` reserves every service-owned ProxyCommand
    // before its native worker can launch. A confirmed-absent registry entry
    // therefore cannot late-register for this attempt, and avoiding a needless
    // blocking-pool job keeps non-ProxyCommand disconnects responsive at scale.
    if !super::proxy_command::has_proxy_command_lifecycle(&session_id) {
        return None;
    }
    Some(tokio::task::spawn_blocking(move || {
        let _admission_lease = admission_lease;
        super::proxy_command::stop_proxy_command_and_wait(&session_id)
    }))
}

impl SshDisconnectPlan {
    async fn execute(self, timeout: Duration) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut errors = Vec::new();
        let SshDisconnectPlan {
            session_id,
            pending_connection,
            shell,
            session,
        } = self;
        let shell_publication = shell
            .as_ref()
            .map(|cleanup| Arc::clone(&cleanup.target.publication));

        if let Some(pending) = pending_connection {
            pending.cancel();
        }
        if let Ok(mut pending_prompts) = PENDING_HOST_KEY_PROMPTS.lock() {
            pending_prompts.remove(&session_id);
        }
        if let Some(shell) = &shell {
            shell.request_shutdown();
        }
        if let Err(error) = super::x11::stop_x11_forwarding(&session_id) {
            errors.push(error);
        }

        let proxy_admission_lease = session
            .as_ref()
            .and_then(|cleanup| cleanup.admission_lease.clone());
        let proxy_cleanup =
            dispatch_proxy_command_disconnect_cleanup(session_id.clone(), proxy_admission_lease);
        let session_cleanup = async move {
            let Some(session) = session else {
                return Ok(());
            };
            let worker_deadline = Instant::now() + timeout;
            let cleanup =
                tokio::task::spawn_blocking(move || session.finish_bridges(worker_deadline));
            match tokio::time::timeout_at(deadline, cleanup).await {
                Ok(Ok(result)) => result,
                Ok(Err(error)) => Err(format!("SSH transport cleanup task failed: {error}")),
                Err(_) => Err(
                    "Timed out cleaning SSH transports; cleanup worker detached safely".to_string(),
                ),
            }
        };
        let shell_cleanup = async move {
            match shell {
                Some(shell) => shell.finish(deadline).await,
                None => Ok(()),
            }
        };
        let proxy_cleanup = async move {
            let Some(proxy_cleanup) = proxy_cleanup else {
                return Ok(());
            };
            match tokio::time::timeout_at(deadline, proxy_cleanup).await {
                Ok(Ok(result)) => result,
                Ok(Err(error)) => Err(format!("ProxyCommand cleanup task failed: {error}")),
                Err(_) => Err(
                    "Timed out cleaning ProxyCommand; cleanup worker detached safely".to_string(),
                ),
            }
        };

        let (proxy_result, session_result, shell_result) =
            tokio::join!(proxy_cleanup, session_cleanup, shell_cleanup);
        for result in [proxy_result, session_result, shell_result] {
            if let Err(error) = result {
                errors.push(error);
            }
        }

        let publication_drained = match shell_publication {
            Some(publication) => match publication.wait_until_drained(deadline).await {
                Ok(()) => true,
                Err(()) => {
                    errors.push(format!(
                        "Timed out waiting for SSH shell output publication for session {}; output state retained for cleanup retry",
                        session_id
                    ));
                    false
                }
            },
            None => true,
        };
        if publication_drained {
            if let Err(error) = cleanup_session_output_state(&session_id) {
                errors.push(error);
            }
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

pub struct SshService {
    pub sessions: HashMap<String, SshSession>,
    session_admission_leases: HashMap<String, Arc<SshSessionAdmissionLease>>,
    #[allow(dead_code)]
    connection_pool: HashMap<String, Vec<SshSession>>,
    #[allow(dead_code)]
    known_hosts: HashMap<String, String>,
    pub shells: HashMap<String, SshShellHandle>,
    pub event_emitter: Option<DynEventEmitter>,
    pending_connections: PendingSshConnections,
    connection_admission: Arc<SshConnectionAdmission>,
    establishment_control: Option<Arc<SshEstablishmentControl>>,
    establishment_session_lease: Option<Arc<SshSessionAdmissionLease>>,
    shell_admission: Arc<ShellAdmission>,
    /// In-flight streamed script executions keyed by execution id. Shared with
    /// each worker thread so it can deregister itself without the service lock.
    script_executions: ScriptExecutionRegistry,
}

impl SshService {
    pub fn new() -> SshServiceState {
        std::sync::Arc::new(tokio::sync::Mutex::new(SshService {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: HashMap::new(),
            shells: HashMap::new(),
            event_emitter: None,
            pending_connections: std::sync::Arc::new(StdMutex::new(HashMap::new())),
            connection_admission: process_ssh_connection_admission(),
            establishment_control: None,
            establishment_session_lease: None,
            shell_admission: process_shell_admission(),
            script_executions: new_script_execution_registry(),
        }))
    }

    pub fn new_with_emitter(emitter: DynEventEmitter) -> SshServiceState {
        std::sync::Arc::new(tokio::sync::Mutex::new(SshService {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: HashMap::new(),
            shells: HashMap::new(),
            event_emitter: Some(emitter),
            pending_connections: std::sync::Arc::new(StdMutex::new(HashMap::new())),
            connection_admission: process_ssh_connection_admission(),
            establishment_control: None,
            establishment_session_lease: None,
            shell_admission: process_shell_admission(),
            script_executions: new_script_execution_registry(),
        }))
    }

    #[cfg(test)]
    fn new_with_connection_limits(limits: SshConnectionAdmissionLimits) -> SshServiceState {
        std::sync::Arc::new(tokio::sync::Mutex::new(SshService {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: HashMap::new(),
            shells: HashMap::new(),
            event_emitter: None,
            pending_connections: std::sync::Arc::new(StdMutex::new(HashMap::new())),
            connection_admission: SshConnectionAdmission::new(limits),
            establishment_control: None,
            establishment_session_lease: None,
            shell_admission: Arc::new(ShellAdmission::new(DEFAULT_MAX_ACTIVE_SSH_SHELLS)),
            script_executions: new_script_execution_registry(),
        }))
    }

    fn begin_connection_attempt(
        &self,
        config: &SshConnectionConfig,
    ) -> Result<(Self, SshConnectionAttempt), String> {
        validate_vault_ssh_config(config)?;
        // Establish cleanup capacity before leases, sessions, or native bridge
        // handles can exist for this attempt.
        detached_ssh_cleanup_executor()?;
        let session_lease = self
            .connection_admission
            .reserve_session(config)
            .map_err(|error| error.to_string())?;
        let handshake_lease = self
            .connection_admission
            .reserve_handshake()
            .map_err(|error| error.to_string())?;
        let mut pending = self
            .pending_connections
            .lock()
            .map_err(|_| "Failed to lock pending SSH connections".to_string())?;

        let session_id = loop {
            let candidate = Uuid::new_v4().to_string();
            if !self.sessions.contains_key(&candidate) && !pending.contains_key(&candidate) {
                break candidate;
            }
        };
        let cleanup_key = PendingSshCleanupKey::new(&session_id);
        let proxy_command_reservation = config
            .proxy_command
            .as_ref()
            .filter(|proxy| proxy.command.is_some() || proxy.template.is_some())
            .map(|_| super::proxy_command::reserve_proxy_command_session(&session_id))
            .transpose()?;
        let cancellation = std::sync::Arc::new(PendingSshConnection::new());
        let establishment_control =
            SshEstablishmentControl::new(config, Arc::clone(&cancellation))?;
        pending.insert(session_id.clone(), cancellation.clone());
        drop(pending);

        let connector = Self {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: self.known_hosts.clone(),
            shells: HashMap::new(),
            event_emitter: self.event_emitter.clone(),
            pending_connections: self.pending_connections.clone(),
            connection_admission: Arc::clone(&self.connection_admission),
            establishment_control: Some(establishment_control),
            establishment_session_lease: Some(Arc::clone(&session_lease)),
            shell_admission: Arc::clone(&self.shell_admission),
            script_executions: Arc::clone(&self.script_executions),
        };
        let attempt = SshConnectionAttempt {
            session_id,
            cancellation,
            pending_connections: self.pending_connections.clone(),
            session_lease,
            handshake_lease: Some(handshake_lease),
            cleanup_key,
            proxy_command_reservation,
            registered: true,
        };

        Ok((connector, attempt))
    }

    fn establishment_control(
        &self,
        config: &SshConnectionConfig,
    ) -> Result<Arc<SshEstablishmentControl>, String> {
        match &self.establishment_control {
            Some(control) => Ok(Arc::clone(control)),
            None => SshEstablishmentControl::new(config, Arc::new(PendingSshConnection::new())),
        }
    }

    fn local_phase_worker(&self) -> Self {
        Self {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: self.known_hosts.clone(),
            shells: HashMap::new(),
            event_emitter: self.event_emitter.clone(),
            pending_connections: Arc::clone(&self.pending_connections),
            connection_admission: Arc::clone(&self.connection_admission),
            establishment_control: self.establishment_control.clone(),
            establishment_session_lease: self.establishment_session_lease.clone(),
            shell_admission: Arc::clone(&self.shell_admission),
            script_executions: Arc::clone(&self.script_executions),
        }
    }

    async fn resolve_establishment_addresses(
        &self,
        host: String,
        port: u16,
        control: &Arc<SshEstablishmentControl>,
        phase: &str,
        timeout: Duration,
    ) -> Result<Vec<SocketAddr>, String> {
        let diagnostics = control.diagnostics.get_or_init(Default::default);
        let mut observation = diagnostics.resolve(&host, port);
        let resolved = if let Ok(address) = host.parse::<IpAddr>() {
            Ok(vec![SocketAddr::new(address, port)])
        } else {
            control
                .run_isolated_local_phase(
                    phase,
                    timeout,
                    self.establishment_session_lease.clone(),
                    move |context| {
                        context.ensure_active()?;
                        let rows = (host.as_str(), port)
                            .to_socket_addrs()
                            .map_err(|_| {
                                "Failed to resolve SSH establishment endpoint".to_string()
                            })?
                            .take(64)
                            .collect::<Vec<_>>();
                        context.ensure_active()?;
                        Ok(rows)
                    },
                )
                .await
        };
        match resolved {
            Ok(rows) => {
                let rows = diagnostics.policy().select(rows);
                if rows.is_empty() {
                    observation.finish("no-compatible-address", &[]);
                    Err("Failed to resolve SSH establishment endpoint".into())
                } else {
                    observation.finish("resolved", &rows);
                    Ok(rows)
                }
            }
            Err(error) => {
                observation.finish("failed", &[]);
                Err(error)
            }
        }
    }

    async fn connect_establishment_addresses(
        &self,
        addresses: Vec<SocketAddr>,
        control: &Arc<SshEstablishmentControl>,
        phase: &str,
        timeout: Duration,
    ) -> Result<AsyncTcpStream, String> {
        let diagnostics = control.diagnostics.get_or_init(Default::default);
        let mut observation = diagnostics.connecting();
        control
            .run_async_phase(phase, timeout, async {
                establishment_diagnostics::connect_candidates(
                    addresses,
                    AsyncTcpStream::connect,
                    &mut observation,
                    Duration::from_millis(250),
                )
                .await
                .map_err(|error| establishment_transport_error(&error))
            })
            .await
    }

    async fn authenticate_session_isolated(
        &self,
        mut session: Session,
        config: SshConnectionConfig,
        control: &Arc<SshEstablishmentControl>,
        phase: &str,
        timeout: Duration,
    ) -> Result<Session, String> {
        control
            .run_isolated_local_phase(
                phase,
                timeout,
                self.establishment_session_lease.clone(),
                move |context| {
                    Self::authenticate_session(&mut session, &config, context)?;
                    Ok(session)
                },
            )
            .await
    }

    async fn authenticate_jump_session_isolated(
        &self,
        mut session: Session,
        jump: JumpHostConfig,
        control: &Arc<SshEstablishmentControl>,
        phase: &str,
        timeout: Duration,
    ) -> Result<Session, String> {
        control
            .run_isolated_local_phase(
                phase,
                timeout,
                self.establishment_session_lease.clone(),
                move |context| {
                    Self::authenticate_jump_session(&mut session, &jump, context)?;
                    Ok(session)
                },
            )
            .await
    }

    async fn verify_host_key_isolated(
        &self,
        mut session: Session,
        session_id: String,
        config: SshConnectionConfig,
        control: &Arc<SshEstablishmentControl>,
    ) -> Result<Session, String> {
        let worker = self.local_phase_worker();
        let runtime = tokio::runtime::Handle::current();
        control
            .run_isolated_local_phase(
                "host-key-verification",
                control.overall_timeout,
                self.establishment_session_lease.clone(),
                move |context| {
                    runtime.block_on(context.run_async(worker.verify_host_key(
                        &session_id,
                        &mut session,
                        &config,
                    )))?;
                    Ok(session)
                },
            )
            .await
    }

    fn pending_connection(
        &self,
        session_id: &str,
    ) -> Result<Option<Arc<PendingSshConnection>>, String> {
        let pending = self
            .pending_connections
            .lock()
            .map_err(|_| "Failed to lock pending SSH connections".to_string())?
            .get(session_id)
            .cloned();
        Ok(pending)
    }

    fn adopt_connection(
        &mut self,
        mut connection: EstablishedSshConnection,
        admission_lease: Arc<SshSessionAdmissionLease>,
    ) -> Result<String, String> {
        if self.sessions.contains_key(&connection.session_id)
            || self
                .session_admission_leases
                .contains_key(&connection.session_id)
        {
            return Err(format!(
                "SSH session id collision while adopting {}",
                connection.session_id
            ));
        }

        let session_id = connection.session_id.clone();
        let session = connection
            .session
            .take()
            .ok_or_else(|| "Established SSH connection has no session".to_string())?;
        self.sessions.insert(session_id.clone(), session);
        self.session_admission_leases
            .insert(session_id.clone(), admission_lease);
        Ok(session_id)
    }

    fn pause_shell_io(
        &self,
        session_id: &str,
    ) -> Option<std::sync::Arc<std::sync::atomic::AtomicUsize>> {
        self.shells.get(session_id).map(|shell| {
            shell
                .suspend_count
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            std::sync::Arc::clone(&shell.suspend_count)
        })
    }

    fn resume_shell_io(pause_handle: Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>) {
        if let Some(counter) = pause_handle {
            let _ = counter.fetch_update(
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
                |value| value.checked_sub(1),
            );
        }
    }

    fn prune_finished_shell(&mut self, session_id: &str) {
        let is_finished = self
            .shells
            .get(session_id)
            .is_some_and(SshShellHandle::is_finished);
        if !is_finished {
            return;
        }

        if let Some(shell) = self.shells.remove(session_id) {
            if shell.thread.join().is_err() {
                log::warn!("SSH shell thread panicked for session {}", session_id);
            }
        }
    }

    fn detach_shell_cleanup(
        &mut self,
        session_id: &str,
    ) -> Result<Option<DetachedShellCleanup>, String> {
        let shell = self.shells.remove(session_id);
        let target = self
            .shell_admission
            .tombstone(session_id, shell.as_ref().map(|handle| handle.generation))?;

        match (shell, target) {
            (Some(shell), Some(target)) => Ok(Some(DetachedShellCleanup {
                session_id: session_id.to_string(),
                target,
                sender: Some(shell.sender),
                thread: Some(shell.thread),
            })),
            (Some(shell), None) => {
                // The worker may have completed between handle removal and the
                // registry lookup. Its completion signal and finished handle
                // still provide an observable, bounded join.
                let target = ShellCleanupTarget::completed_without_registry(
                    shell.generation,
                    shell.sender.cancellation(),
                    Arc::clone(&shell.completion),
                );
                Ok(Some(DetachedShellCleanup {
                    session_id: session_id.to_string(),
                    target,
                    sender: Some(shell.sender),
                    thread: Some(shell.thread),
                }))
            }
            (None, Some(target)) => Ok(Some(DetachedShellCleanup {
                session_id: session_id.to_string(),
                target,
                sender: None,
                thread: None,
            })),
            (None, None) => Ok(None),
        }
    }

    fn detach_disconnect(&mut self, session_id: &str) -> Result<SshDisconnectPlan, String> {
        let pending_connection = self.pending_connection(session_id)?;
        let shell = self.detach_shell_cleanup(session_id)?;

        let admission_lease = self.session_admission_leases.remove(session_id);
        let session = self
            .sessions
            .remove(session_id)
            .map(|session| DetachedSessionCleanup {
                session,
                admission_lease,
            });

        Ok(SshDisconnectPlan {
            session_id: session_id.to_string(),
            pending_connection,
            shell,
            session,
        })
    }

    pub fn is_session_alive(&self, session_id: &str) -> bool {
        if !self
            .sessions
            .get(session_id)
            .is_some_and(|session| session.channel_open.ensure_healthy().is_ok())
        {
            return false;
        }
        match self.shells.get(session_id) {
            Some(shell) => !shell.is_finished(),
            None => true,
        }
    }

    pub fn active_shell_id(&self, session_id: &str) -> Option<String> {
        self.shells
            .get(session_id)
            .filter(|shell| !shell.is_finished())
            .map(|shell| shell.id.clone())
    }

    async fn establish_ssh_connection(
        &mut self,
        session_id: String,
        config: SshConnectionConfig,
        cleanup_key: PendingSshCleanupKey,
        proxy_command_reservation: Option<super::proxy_command::ProxyCommandProducerReservation>,
    ) -> Result<EstablishedSshConnection, String> {
        let mut setup_guard = SshConnectionSetupGuard::new(
            cleanup_key,
            self.establishment_session_lease.clone(),
            proxy_command_reservation,
        );
        let control = self.establishment_control(&config)?;
        control.ensure_active("overall")?;

        // Connection method priority:
        // 0. ProxyCommand (spawns external command whose stdio IS the transport)
        // 1. Mixed chain  (SSH jumps + proxy hops interleaved)
        // 2. Proxy chain  (multiple proxies)
        // 3. Single proxy
        // 4. Jump hosts   (pure SSH multi-hop)
        // 5. Direct
        //
        // Note: OpenVPN/VPN is a pre-connection layer handled by the frontend.
        // When openvpn_config is present, the VPN is assumed to already be connected
        // at the OS level, and traffic is routed through it automatically.

        if let Some(ref openvpn_config) = config.openvpn_config {
            log::info!(
                "[{}] OpenVPN pre-layer active (connection_id={}); VPN assumed connected at OS level",
                session_id, openvpn_config.connection_id
            );
        }

        let (final_stream, intermediate_sessions, bridge_handles) =
            if let Some(ref proxy_cmd) = config.proxy_command {
                if proxy_cmd.command.is_some() || proxy_cmd.template.is_some() {
                    let s = control.run_blocking_phase(
                        "proxy-command-spawn",
                        control.overall_timeout,
                        |_phase| {
                            let reservation =
                                setup_guard.proxy_command_reservation().ok_or_else(|| {
                                    "SSH connection worker is missing its ProxyCommand reservation"
                                        .to_string()
                                })?;
                            super::proxy_command::spawn_reserved_proxy_command(
                                reservation,
                                &session_id,
                                proxy_cmd,
                                &config.host,
                                config.port,
                                &config.username,
                                control.overall_timeout.as_secs(),
                            )
                        },
                    )?;
                    control.track_blocking_socket(&s, "proxy-command-relay")?;
                    (s, Vec::new(), Vec::new())
                } else if let Some(ref mixed_chain) = config.mixed_chain {
                    self.establish_mixed_chain_connection(&config, mixed_chain)
                        .await?
                } else {
                    let s = self.establish_direct_connection(&config).await?;
                    (s, Vec::new(), Vec::new())
                }
            } else if let Some(ref mixed_chain) = config.mixed_chain {
                self.establish_mixed_chain_connection(&config, mixed_chain)
                    .await?
            } else if let Some(ref proxy_chain) = config.proxy_chain {
                let s = self
                    .establish_proxy_chain_connection(&config, proxy_chain)
                    .await?;
                (s, Vec::new(), Vec::new())
            } else if let Some(ref proxy_config) = config.proxy_config {
                let s = self
                    .establish_proxy_connection(&config, proxy_config)
                    .await?;
                (s, Vec::new(), Vec::new())
            } else if !config.jump_hosts.is_empty() {
                self.establish_jump_connection(&config).await?
            } else {
                let s = self.establish_direct_connection(&config).await?;
                (s, Vec::new(), Vec::new())
            };
        let mut bridge_cleanup = EstablishmentBridgeCleanup::from_parts(
            intermediate_sessions,
            bridge_handles,
            self.establishment_session_lease.clone(),
        );
        control.track_blocking_socket(&final_stream, "final-ssh-transport")?;

        // Configure both application-level SSH keepalives and operating-system
        // TCP keepalives. The latter was previously represented in the config
        // but never applied to the socket.
        configure_tcp_options(&final_stream, &config);

        let mut sess = Session::new().map_err(|e| format!("Failed to create session: {}", e))?;
        sess.set_tcp_stream(final_stream);

        if config.compression {
            sess.set_compress(true);
        }

        // ── Apply full compression configuration ───────────────────────
        self.apply_compression_config(&mut sess, &config)?;

        super::handshake::apply(&mut sess, (&config).into())?;

        control.run_blocking_phase("final-ssh-handshake", control.overall_timeout, |phase| {
            phase.configure_session_timeout(&sess)?;
            super::handshake::run(
                &mut sess,
                (&config).into(),
                "Final target over the selected route",
            )
        })?;

        if config.strict_host_key_checking {
            sess = self
                .verify_host_key_isolated(sess, session_id.clone(), config.clone(), &control)
                .await?;
        }

        sess = self
            .authenticate_session_isolated(
                sess,
                config.clone(),
                &control,
                "final-ssh-authentication",
                control.overall_timeout,
            )
            .await?;
        control.complete()?;
        sess.set_timeout(0);
        for intermediate_session in &bridge_cleanup.intermediate_sessions {
            intermediate_session.set_timeout(0);
        }

        let (intermediate_sessions, bridge_handles) = bridge_cleanup.take_parts();

        let mut session = SshSession {
            route_health: control.health.clone(),
            selected_health_proxy_index: control.health_proxy_index.load(Ordering::Relaxed),
            id: session_id.clone(),
            session: sess,
            channel_open: Arc::new(ChannelOpenGate::default()),
            config: config.clone(),
            connected_at: Utc::now(),
            last_activity: Utc::now(),
            port_forwards: HashMap::new(),
            keep_alive_handle: None,
            intermediate_sessions,
            bridge_handles,
            compression_stats: SshCompressionStats::default(),
        };

        // Populate negotiated compression info from the handshake result
        Self::populate_compression_stats(&mut session);

        if let Some(interval) = config.keep_alive_interval.filter(|interval| *interval > 0) {
            // Configure the ssh2 library to send SSH keepalive packets
            let interval = interval.min(u32::MAX as u64);
            session.session.set_keepalive(true, interval as u32);
            session.keep_alive_handle =
                Some(self.start_keep_alive(session_id.clone(), interval, session.session.clone()));
        }

        setup_guard.disarm();
        Ok(EstablishedSshConnection {
            session_id,
            session: Some(session),
            cleanup_session_lease: self.establishment_session_lease.clone(),
        })
    }

    async fn establish_direct_connection(
        &self,
        config: &SshConnectionConfig,
    ) -> Result<TcpStream, String> {
        let owns_control = self.establishment_control.is_none();
        let control = self.establishment_control(config)?;
        let stream = self
            .establish_direct_connection_with_control(config, &control)
            .await?;
        if owns_control {
            control.complete()?;
        }
        Ok(stream)
    }

    async fn establish_direct_connection_with_control(
        &self,
        config: &SshConnectionConfig,
        control: &Arc<SshEstablishmentControl>,
    ) -> Result<TcpStream, String> {
        if let Some(proxy_config) = &config.proxy_config {
            return self
                .establish_proxy_connection_with_control(
                    config,
                    proxy_config,
                    control,
                    control.overall_timeout,
                )
                .await;
        }

        let addresses = self
            .resolve_establishment_addresses(
                config.host.clone(),
                config.port,
                control,
                "direct-dns-resolution",
                control.overall_timeout,
            )
            .await?;
        let async_stream = self
            .connect_establishment_addresses(
                addresses,
                control,
                "direct-tcp-connect",
                control.overall_timeout,
            )
            .await?;

        let std_stream = async_stream
            .into_std()
            .map_err(|e| format!("Failed to convert async stream: {}", e))?;

        std_stream
            .set_nonblocking(false)
            .map_err(|e| format!("Failed to set blocking mode: {}", e))?;
        control.track_blocking_socket(&std_stream, "direct-tcp-connect")?;

        Ok(std_stream)
    }

    async fn establish_proxy_connection(
        &self,
        config: &SshConnectionConfig,
        proxy_config: &ProxyConfig,
    ) -> Result<TcpStream, String> {
        let owns_control = self.establishment_control.is_none();
        let control = self.establishment_control(config)?;
        let stream = self
            .establish_proxy_connection_with_control(
                config,
                proxy_config,
                &control,
                control.overall_timeout,
            )
            .await?;
        if owns_control {
            control.complete()?;
        }
        Ok(stream)
    }

    async fn establish_proxy_connection_with_control(
        &self,
        config: &SshConnectionConfig,
        proxy_config: &ProxyConfig,
        control: &Arc<SshEstablishmentControl>,
        phase_timeout: Duration,
    ) -> Result<TcpStream, String> {
        require_supported_ssh_proxy(proxy_config)?;
        let proxy_addresses = self
            .resolve_establishment_addresses(
                proxy_config.host.clone(),
                proxy_config.port,
                control,
                "proxy-dns-resolution",
                phase_timeout,
            )
            .await?;
        let proxy_stream = self
            .connect_establishment_addresses(
                proxy_addresses,
                control,
                "proxy-tcp-connect",
                phase_timeout,
            )
            .await?;

        let target = format!("{}:{}", config.host, config.port);

        let stream = match &proxy_config.proxy_type {
            ProxyType::Socks5 => {
                control
                    .run_async_phase(
                        "socks5-proxy-negotiation",
                        phase_timeout,
                        self.connect_through_socks5(proxy_stream, &target, proxy_config),
                    )
                    .await
            }
            ProxyType::Socks4 => {
                control
                    .run_async_phase(
                        "socks4-proxy-negotiation",
                        phase_timeout,
                        self.connect_through_socks4(proxy_stream, &target, proxy_config),
                    )
                    .await
            }
            ProxyType::Http | ProxyType::Https => {
                control
                    .run_async_phase(
                        "http-proxy-negotiation",
                        phase_timeout,
                        self.connect_through_http_proxy(proxy_stream, &target, proxy_config),
                    )
                    .await
            }
        }?;
        control.track_blocking_socket(&stream, "proxy-negotiation")?;
        Ok(stream)
    }

    async fn connect_through_socks5(
        &self,
        stream: AsyncTcpStream,
        target: &str,
        proxy_config: &ProxyConfig,
    ) -> Result<TcpStream, String> {
        let (stream, ()) = self
            .socks5_connect_internal(stream, target, proxy_config)
            .await?;
        let stream = stream
            .into_std()
            .map_err(|_| "Failed to convert proxy stream")?;
        stream
            .set_nonblocking(false)
            .map_err(|_| "Failed to configure proxy stream")?;
        Ok(stream)
    }

    async fn connect_through_socks4(
        &self,
        mut stream: AsyncTcpStream,
        target: &str,
        proxy_config: &ProxyConfig,
    ) -> Result<TcpStream, String> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (host, port) = split_ssh_proxy_target(target)?;
        if proxy_config
            .username
            .as_ref()
            .is_some_and(|username| username.contains('\0'))
        {
            return Err("Invalid SOCKS4 user ID".into());
        }

        let ip: std::net::Ipv4Addr = host
            .parse()
            .map_err(|_| "SOCKS4 only supports IPv4 addresses, not domain names".to_string())?;

        let mut request = vec![0x04, 0x01];
        request.extend_from_slice(&port.to_be_bytes());
        request.extend_from_slice(&ip.octets());

        if let Some(username) = &proxy_config.username {
            request.extend_from_slice(username.as_bytes());
        }
        request.push(0x00);

        stream
            .write_all(&request)
            .await
            .map_err(|e| format!("Failed to send SOCKS4 request: {}", e))?;

        let mut response = [0u8; 8];
        stream
            .read_exact(&mut response)
            .await
            .map_err(|e| format!("Failed to read SOCKS4 response: {}", e))?;

        if response[0] != 0 || response[1] != 0x5A {
            let error_msg = match response[1] {
                0x5B => "Request rejected or failed",
                0x5C => "Request failed (no identd)",
                0x5D => "Request failed (identd mismatch)",
                _ => "Unknown SOCKS4 error",
            };
            return Err(format!("SOCKS4 connect failed: {}", error_msg));
        }

        let std_stream = stream
            .into_std()
            .map_err(|e| format!("Failed to convert stream: {}", e))?;
        std_stream
            .set_nonblocking(false)
            .map_err(|e| format!("Failed to set blocking mode: {}", e))?;

        Ok(std_stream)
    }

    async fn connect_through_http_proxy(
        &self,
        mut stream: AsyncTcpStream,
        target: &str,
        proxy_config: &ProxyConfig,
    ) -> Result<TcpStream, String> {
        use tokio::io::BufReader;

        let (host, port) = split_ssh_proxy_target(target)?;
        let target = if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        let mut request = format!("CONNECT {} HTTP/1.1\r\nHost: {}\r\n", target, target);

        if let (Some(username), Some(password)) = (&proxy_config.username, &proxy_config.password) {
            let credentials = format!("{}:{}", username, password.expose_secret());
            let encoded = data_encoding::BASE64.encode(credentials.as_bytes());
            request.push_str(&format!("Proxy-Authorization: Basic {}\r\n", encoded));
        }

        request.push_str("\r\n");

        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|e| format!("Failed to send HTTP CONNECT: {}", e))?;

        let mut reader = BufReader::with_capacity(1, &mut stream);
        let mut consumed_header_bytes = 0_usize;
        let response_line =
            read_bounded_http_proxy_line(&mut reader, &mut consumed_header_bytes).await?;
        let response_line = std::str::from_utf8(&response_line)
            .map_err(|_| "Invalid HTTP proxy response".to_string())?;
        let mut parts = response_line.split_whitespace();
        let version = parts
            .next()
            .ok_or_else(|| "Invalid HTTP proxy response".to_string())?;
        let status_code: u16 = parts
            .next()
            .ok_or_else(|| "Invalid HTTP proxy response".to_string())?
            .parse()
            .map_err(|_| "Invalid HTTP status code".to_string())?;

        if !matches!(version, "HTTP/1.0" | "HTTP/1.1") {
            return Err("Invalid HTTP proxy response version".into());
        }
        if status_code != 200 {
            return Err(format!("HTTP proxy returned status {}", status_code));
        }

        loop {
            let header_line =
                read_bounded_http_proxy_line(&mut reader, &mut consumed_header_bytes).await?;
            if header_line == b"\r\n" || header_line == b"\n" {
                break;
            }
        }

        drop(reader);
        let std_stream = stream
            .into_std()
            .map_err(|e| format!("Failed to convert stream: {}", e))?;
        std_stream
            .set_nonblocking(false)
            .map_err(|e| format!("Failed to set blocking mode: {}", e))?;

        Ok(std_stream)
    }

    /// Establish connection through a proxy chain
    async fn establish_proxy_chain_connection(
        &self,
        config: &SshConnectionConfig,
        chain_config: &ProxyChainConfig,
    ) -> Result<TcpStream, String> {
        if chain_config.proxies.is_empty() {
            return Err("Proxy chain is empty".to_string());
        }

        let owns_control = self.establishment_control.is_none();
        let control = self.establishment_control(config)?;
        let hop_timeout = clamped_ssh_hop_timeout(chain_config.hop_timeout_ms);

        let stream = match chain_config.mode {
            ProxyChainMode::Strict => {
                self.establish_strict_proxy_chain(config, chain_config, &control, hop_timeout)
                    .await
            }
            ProxyChainMode::Dynamic => {
                self.establish_dynamic_proxy_chain(config, chain_config, &control, hop_timeout)
                    .await
            }
            ProxyChainMode::Random => {
                self.establish_random_proxy(config, chain_config, &control, hop_timeout)
                    .await
            }
        }?;
        if owns_control {
            control.complete()?;
        }
        Ok(stream)
    }

    async fn establish_strict_proxy_chain(
        &self,
        config: &SshConnectionConfig,
        chain_config: &ProxyChainConfig,
        control: &Arc<SshEstablishmentControl>,
        hop_timeout: Duration,
    ) -> Result<TcpStream, String> {
        for proxy in &chain_config.proxies {
            require_supported_ssh_proxy(proxy)?;
        }
        if chain_config.proxies.len() == 1 {
            return self
                .establish_proxy_connection_with_control(
                    config,
                    &chain_config.proxies[0],
                    control,
                    hop_timeout,
                )
                .await;
        }

        let first_proxy = &chain_config.proxies[0];

        let proxy_addresses = self
            .resolve_establishment_addresses(
                first_proxy.host.clone(),
                first_proxy.port,
                control,
                "proxy-chain-hop-1-dns-resolution",
                hop_timeout,
            )
            .await?;
        let mut current_stream = self
            .connect_establishment_addresses(
                proxy_addresses,
                control,
                "proxy-chain-hop-1-tcp",
                hop_timeout,
            )
            .await?;

        for (index, proxy) in chain_config.proxies.iter().enumerate() {
            let (host, port) = chain_config
                .proxies
                .get(index + 1)
                .map(|next| (next.host.as_str(), next.port))
                .unwrap_or((config.host.as_str(), config.port));
            let target = format!("{host}:{port}");
            let phase = if index + 1 == chain_config.proxies.len() {
                "proxy-chain-final-negotiation".to_owned()
            } else {
                format!("proxy-chain-hop-{}-negotiation", index + 1)
            };
            current_stream = control
                .run_async_phase(&phase, hop_timeout, async {
                    match proxy.proxy_type {
                        ProxyType::Socks5 => self
                            .socks5_connect_internal(current_stream, &target, proxy)
                            .await
                            .map(|result| result.0),
                        ProxyType::Socks4 => async_proxy_stream(
                            self.connect_through_socks4(current_stream, &target, proxy)
                                .await?,
                        ),
                        ProxyType::Http => async_proxy_stream(
                            self.connect_through_http_proxy(current_stream, &target, proxy)
                                .await?,
                        ),
                        ProxyType::Https => Err(HTTPS_SSH_PROXY_UNSUPPORTED.into()),
                    }
                })
                .await
                .map_err(|error| {
                    contextualize_ssh_connection_error(
                        &format!("Chain hop {} failed", index + 1),
                        error,
                    )
                })?;
        }
        let std_stream = current_stream
            .into_std()
            .map_err(|_| "Failed to convert proxy stream")?;
        std_stream
            .set_nonblocking(false)
            .map_err(|_| "Failed to configure proxy stream")?;
        control.track_blocking_socket(&std_stream, "proxy-chain-final-negotiation")?;
        Ok(std_stream)
    }

    async fn socks5_connect_internal(
        &self,
        mut stream: AsyncTcpStream,
        target: &str,
        proxy_config: &ProxyConfig,
    ) -> Result<(AsyncTcpStream, ()), String> {
        let (host, port) = split_ssh_proxy_target(target)?;
        let auth_required = proxy_config.username.is_some();
        let username = proxy_config.username.as_deref().unwrap_or("");
        let password = proxy_config
            .password
            .as_ref()
            .map(|secret| secret.expose_secret())
            .unwrap_or("");
        if auth_required
            && (username.is_empty()
                || username.len() > 255
                || password.is_empty()
                || password.len() > 255)
        {
            return Err("Invalid SOCKS5 credential lengths".into());
        }
        let greeting: &[u8] = if auth_required {
            &[5, 2, 0, 2]
        } else {
            &[5, 1, 0]
        };
        stream
            .write_all(greeting)
            .await
            .map_err(|e| format!("SOCKS5 greeting failed: {e}"))?;
        let mut response = [0; 2];
        stream
            .read_exact(&mut response)
            .await
            .map_err(|e| format!("SOCKS5 response failed: {e}"))?;
        if response[0] != 5 {
            return Err("Invalid SOCKS5 version".into());
        }
        match response[1] {
            0 => {}
            2 if auth_required => {
                let mut auth = vec![1, username.len() as u8];
                auth.extend_from_slice(username.as_bytes());
                auth.push(password.len() as u8);
                auth.extend_from_slice(password.as_bytes());
                let auth = ZeroingCommandInput(auth);
                stream
                    .write_all(&auth.0)
                    .await
                    .map_err(|e| format!("SOCKS5 authentication write failed: {e}"))?;
                stream
                    .read_exact(&mut response)
                    .await
                    .map_err(|e| format!("SOCKS5 authentication response failed: {e}"))?;
                if response != [1, 0] {
                    return Err("SOCKS5 authentication failed".into());
                }
            }
            _ => return Err("SOCKS5 selected an unsupported authentication method".into()),
        }
        let mut request = vec![5, 1, 0];
        if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
            request.push(1);
            request.extend_from_slice(&ip.octets());
        } else if let Ok(ip) = host.parse::<std::net::Ipv6Addr>() {
            request.push(4);
            request.extend_from_slice(&ip.octets());
        } else {
            request.extend_from_slice(&[3, host.len() as u8]);
            request.extend_from_slice(host.as_bytes());
        }
        request.extend_from_slice(&port.to_be_bytes());
        stream
            .write_all(&request)
            .await
            .map_err(|e| format!("SOCKS5 connect write failed: {e}"))?;
        let mut response = [0; 4];
        stream
            .read_exact(&mut response)
            .await
            .map_err(|e| format!("SOCKS5 connect response failed: {e}"))?;
        if response[0] != 5 || response[2] != 0 {
            return Err("Invalid SOCKS5 connect response".into());
        }
        if response[1] != 0 {
            return Err(format!("SOCKS5 connect failed with code {}", response[1]));
        }
        let address_length = match response[3] {
            1 => 4,
            4 => 16,
            3 => {
                let length = stream
                    .read_u8()
                    .await
                    .map_err(|_| "Truncated SOCKS5 bound address")?;
                if length == 0 {
                    return Err("Invalid SOCKS5 bound address".into());
                }
                usize::from(length)
            }
            _ => return Err("Invalid SOCKS5 bound address type".into()),
        };
        let mut bound_address_and_port = vec![0; address_length + 2];
        stream
            .read_exact(&mut bound_address_and_port)
            .await
            .map_err(|_| "Truncated SOCKS5 bound address")?;
        Ok((stream, ()))
    }

    async fn establish_dynamic_proxy_chain(
        &self,
        config: &SshConnectionConfig,
        chain_config: &ProxyChainConfig,
        control: &Arc<SshEstablishmentControl>,
        hop_timeout: Duration,
    ) -> Result<TcpStream, String> {
        let mut last_error = String::from("No proxies available");

        for (index, proxy) in chain_config.proxies.iter().enumerate() {
            control.health_proxy_index.store(index, Ordering::Relaxed);
            match self
                .establish_proxy_connection_with_control(config, proxy, control, hop_timeout)
                .await
            {
                Ok(stream) => return Ok(stream),
                Err(e) => {
                    log::warn!(
                        "Proxy {}:{} failed: {}, trying next",
                        proxy.host,
                        proxy.port,
                        e
                    );
                    last_error = e;
                }
            }
        }

        Err(format!(
            "All proxies in chain failed. Last error: {}",
            last_error
        ))
    }

    async fn establish_random_proxy(
        &self,
        config: &SshConnectionConfig,
        chain_config: &ProxyChainConfig,
        control: &Arc<SshEstablishmentControl>,
        hop_timeout: Duration,
    ) -> Result<TcpStream, String> {
        use rand::Rng;

        let index = {
            let mut rng = rand::rngs::OsRng;
            rng.gen_range(0..chain_config.proxies.len())
        };

        let proxy = &chain_config.proxies[index];
        control.health_proxy_index.store(index, Ordering::Relaxed);
        self.establish_proxy_connection_with_control(config, proxy, control, hop_timeout)
            .await
    }

    #[allow(dead_code)] // Retained for future opt-in tunnel-mode wiring (see e10 notes).
    async fn establish_openvpn_connection(
        &self,
        config: &SshConnectionConfig,
        openvpn_config: &OpenVPNConfig,
    ) -> Result<TcpStream, String> {
        // OpenVPN creates a system-level TUN interface. Once the VPN is connected,
        // the OS routing table directs traffic through the VPN tunnel automatically.
        // The frontend is responsible for ensuring the VPN connection is active
        // before calling connect_ssh with openvpn_config set.
        log::info!(
            "OpenVPN config present (connection_id={}); proceeding with direct TCP connect via OS routing",
            openvpn_config.connection_id
        );
        self.establish_direct_connection(config).await
    }

    // ── Bridge helper ────────────────────────────────────────────────
    //
    // Converts an ssh2::Channel into a regular TcpStream by spawning a
    // relay thread with a local TCP socket pair.  The Session that owns
    // the channel **must** be set to non-blocking (`set_blocking(false)`)
    // *before* this function is called.
    //
    fn bridge_channel_to_stream(
        mut channel: ssh2::Channel,
    ) -> Result<(TcpStream, std::thread::JoinHandle<()>), String> {
        let listener =
            TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Bridge bind failed: {}", e))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("Bridge addr failed: {}", e))?;
        // Establish the client side before a native worker owns the listener,
        // so every post-spawn path can transfer or join the worker handle.
        let stream =
            TcpStream::connect(local_addr).map_err(|e| format!("Bridge connect failed: {}", e))?;

        let handle = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            drop(listener);

            if stream.set_nonblocking(true).is_err() {
                return;
            }
            let _ = stream.set_nodelay(true);
            // The owning jump session is already nonblocking. Preserve
            // partial writes in both directions and never channel.flush():
            // libssh2 defines that operation as discarding inbound bytes.
            if let Err(error) =
                relay_nonblocking(&mut stream, &mut channel, &AtomicBool::new(false))
            {
                log::debug!("SSH jump bridge relay ended: {error}");
            }
        });

        Ok((stream, handle))
    }

    // ── Proper multi-hop SSH jump chaining ────────────────────────────
    //
    // For N jump hosts J0..J(N-1) reaching final target T:
    //   1. TCP-connect to J0
    //   2. SSH session + auth on J0
    //   3. For each subsequent jump Ji (i=1..N-1):
    //        channel_direct_tcpip(Ji) → bridge → TcpStream
    //        SSH session + auth on Ji
    //   4. channel_direct_tcpip(T) → bridge → TcpStream
    //   5. Return that stream (plus all intermediate sessions/handles)
    //
    async fn establish_jump_connection(
        &self,
        config: &SshConnectionConfig,
    ) -> Result<(TcpStream, Vec<Session>, Vec<std::thread::JoinHandle<()>>), String> {
        if config.jump_hosts.is_empty() {
            return Err("No jump hosts configured".to_string());
        }
        let control = self.establishment_control(config)?;

        let mut bridge_cleanup =
            EstablishmentBridgeCleanup::new(self.establishment_session_lease.clone())?;

        // 1. TCP-connect to the first jump host
        let first = &config.jump_hosts[0];
        let addresses = self
            .resolve_establishment_addresses(
                first.host.clone(),
                first.port,
                &control,
                "jump-hop-1-dns-resolution",
                control.overall_timeout,
            )
            .await?;
        let async_stream = self
            .connect_establishment_addresses(
                addresses,
                &control,
                "jump-hop-1-tcp",
                control.overall_timeout,
            )
            .await?;

        let current_stream = async_stream
            .into_std()
            .map_err(|e| format!("Stream conversion failed: {}", e))?;
        current_stream
            .set_nonblocking(false)
            .map_err(|e| format!("set_nonblocking failed: {}", e))?;
        control.track_blocking_socket(&current_stream, "jump-hop-1-tcp")?;

        // 2. SSH session on first jump host
        let mut sess =
            Session::new().map_err(|e| format!("Failed to create jump session: {}", e))?;
        super::handshake::apply(&mut sess, first.into())?;
        sess.set_tcp_stream(current_stream);
        control.run_blocking_phase("jump-hop-1-handshake", control.overall_timeout, |phase| {
            phase.configure_session_timeout(&sess)?;
            super::handshake::run(&mut sess, first.into(), "First SSH jump host")
        })?;
        sess = self
            .authenticate_jump_session_isolated(
                sess,
                first.clone(),
                &control,
                "jump-hop-1-authentication",
                control.overall_timeout,
            )
            .await?;

        // 3. Chain through remaining jump hosts
        for (i, jump) in config.jump_hosts.iter().skip(1).enumerate() {
            log::info!(
                "Chaining through jump host {}: {}:{}",
                i + 1,
                jump.host,
                jump.port
            );

            let channel_phase = format!("jump-hop-{}-channel-open", i + 1);
            let channel =
                control.run_blocking_phase(&channel_phase, control.overall_timeout, |phase| {
                    phase.configure_session_timeout(&sess)?;
                    sess.channel_direct_tcpip(&jump.host, jump.port, None)
                        .map_err(|e| {
                            format!(
                                "channel_direct_tcpip to {}:{} failed: {}",
                                jump.host, jump.port, e
                            )
                        })
                })?;

            // Switch session to non-blocking so the bridge thread can poll
            sess.set_blocking(false);
            let (bridged, handle) = Self::bridge_channel_to_stream(channel)?;
            bridge_cleanup.bridge_handles.push(handle);
            control.track_blocking_socket(&bridged, &channel_phase)?;
            bridge_cleanup.intermediate_sessions.push(sess);

            sess = Session::new().map_err(|e| format!("Failed to create jump session: {}", e))?;
            super::handshake::apply(&mut sess, jump.into())?;
            sess.set_tcp_stream(bridged);
            let hop_number = i + 2;
            control.run_blocking_phase(
                &format!("jump-hop-{hop_number}-handshake"),
                control.overall_timeout,
                |phase| {
                    phase.configure_session_timeout(&sess)?;
                    super::handshake::run(
                        &mut sess,
                        jump.into(),
                        &format!("SSH jump host {hop_number}"),
                    )
                },
            )?;
            sess = self
                .authenticate_jump_session_isolated(
                    sess,
                    jump.clone(),
                    &control,
                    &format!("jump-hop-{hop_number}-authentication"),
                    control.overall_timeout,
                )
                .await?;
        }

        // 4. Final tunnel to the actual target
        log::info!(
            "Final tunnel through last jump host to {}:{}",
            config.host,
            config.port
        );
        let channel = control.run_blocking_phase(
            "jump-final-channel-open",
            control.overall_timeout,
            |phase| {
                phase.configure_session_timeout(&sess)?;
                sess.channel_direct_tcpip(&config.host, config.port, None)
                    .map_err(|e| {
                        format!(
                            "channel_direct_tcpip to {}:{} failed: {}",
                            config.host, config.port, e
                        )
                    })
            },
        )?;

        sess.set_blocking(false);
        let (final_stream, handle) = Self::bridge_channel_to_stream(channel)?;
        bridge_cleanup.bridge_handles.push(handle);
        control.track_blocking_socket(&final_stream, "jump-final-channel-open")?;
        bridge_cleanup.intermediate_sessions.push(sess);

        let (intermediate_sessions, bridge_handles) = bridge_cleanup.take_parts();
        Ok((final_stream, intermediate_sessions, bridge_handles))
    }

    // ── Mixed chain (SSH jumps + proxy hops interleaved) ──────────────
    //
    // Processes hops left-to-right.  For each hop[i] the current stream
    // already reaches that hop; the hop then connects onward to the
    // *next* hop (or the final SSH target if it is the last).
    //
    async fn establish_mixed_chain_connection(
        &self,
        config: &SshConnectionConfig,
        chain: &MixedChainConfig,
    ) -> Result<(TcpStream, Vec<Session>, Vec<std::thread::JoinHandle<()>>), String> {
        if chain.hops.is_empty() {
            return Err("Mixed chain has no hops".to_string());
        }
        for hop in &chain.hops {
            if let ChainHop::Proxy(proxy) = hop {
                require_supported_ssh_proxy(proxy)?;
            }
        }
        let control = self.establishment_control(config)?;
        let hop_timeout = clamped_ssh_hop_timeout(chain.hop_timeout_ms);

        let mut bridge_cleanup =
            EstablishmentBridgeCleanup::new(self.establishment_session_lease.clone())?;

        // Build the target list: for hop[i] the target is hop[i+1].address(),
        // except for the last hop whose target is the final SSH destination.
        let targets: Vec<(String, u16)> = (0..chain.hops.len())
            .map(|i| {
                if i + 1 < chain.hops.len() {
                    chain.hops[i + 1].address()
                } else {
                    (config.host.clone(), config.port)
                }
            })
            .collect();

        // TCP-connect to the first hop
        let first_addr = chain.hops[0].address();
        let addresses = self
            .resolve_establishment_addresses(
                first_addr.0,
                first_addr.1,
                &control,
                "mixed-chain-hop-1-dns-resolution",
                hop_timeout,
            )
            .await?;
        let first_stream = self
            .connect_establishment_addresses(
                addresses,
                &control,
                "mixed-chain-hop-1-tcp",
                hop_timeout,
            )
            .await?;

        // We track the stream in an enum so we can switch between async / sync
        // as needed by different hop types.
        enum MixedStream {
            Async(AsyncTcpStream),
            Sync(TcpStream),
        }

        impl MixedStream {
            fn into_async(self) -> Result<AsyncTcpStream, String> {
                match self {
                    MixedStream::Async(s) => Ok(s),
                    MixedStream::Sync(s) => {
                        s.set_nonblocking(true)
                            .map_err(|e| format!("set_nonblocking: {}", e))?;
                        AsyncTcpStream::from_std(s).map_err(|e| format!("from_std: {}", e))
                    }
                }
            }

            fn into_sync(self) -> Result<TcpStream, String> {
                match self {
                    MixedStream::Sync(s) => Ok(s),
                    MixedStream::Async(s) => {
                        let s = s.into_std().map_err(|e| format!("into_std: {}", e))?;
                        s.set_nonblocking(false)
                            .map_err(|e| format!("set_nonblocking: {}", e))?;
                        Ok(s)
                    }
                }
            }
        }

        let mut current = MixedStream::Async(first_stream);

        for (i, hop) in chain.hops.iter().enumerate() {
            let (target_host, target_port) = &targets[i];
            let target_str = format!("{}:{}", target_host, target_port);

            log::info!(
                "Mixed chain hop {}/{}: {} → {}",
                i + 1,
                chain.hops.len(),
                hop.label(),
                target_str,
            );

            match hop {
                ChainHop::Proxy(proxy) => {
                    let async_stream = current.into_async()?;
                    let phase = format!("mixed-chain-hop-{}-proxy-negotiation", i + 1);
                    match proxy.proxy_type {
                        ProxyType::Socks5 => {
                            let (s, _) = control
                                .run_async_phase(
                                    &phase,
                                    hop_timeout,
                                    self.socks5_connect_internal(async_stream, &target_str, proxy),
                                )
                                .await?;
                            current = MixedStream::Async(s);
                        }
                        ProxyType::Http | ProxyType::Https => {
                            let std_s = control
                                .run_async_phase(
                                    &phase,
                                    hop_timeout,
                                    self.connect_through_http_proxy(
                                        async_stream,
                                        &target_str,
                                        proxy,
                                    ),
                                )
                                .await?;
                            current = MixedStream::Sync(std_s);
                        }
                        ProxyType::Socks4 => {
                            let std_s = control
                                .run_async_phase(
                                    &phase,
                                    hop_timeout,
                                    self.connect_through_socks4(async_stream, &target_str, proxy),
                                )
                                .await?;
                            current = MixedStream::Sync(std_s);
                        }
                    }
                }
                ChainHop::SshJump(jump) => {
                    let std_stream = current.into_sync()?;
                    let handshake_phase = format!("mixed-chain-hop-{}-ssh-handshake", i + 1);
                    control.track_blocking_socket(&std_stream, &handshake_phase)?;

                    let mut sess =
                        Session::new().map_err(|e| format!("Session::new failed: {}", e))?;
                    super::handshake::apply(&mut sess, jump.into())?;
                    sess.set_tcp_stream(std_stream);
                    control.run_blocking_phase(&handshake_phase, hop_timeout, |phase| {
                        phase.configure_session_timeout(&sess)?;
                        super::handshake::run(
                            &mut sess,
                            jump.into(),
                            &format!("Mixed route SSH hop {}", i + 1),
                        )
                    })?;
                    sess = self
                        .authenticate_jump_session_isolated(
                            sess,
                            jump.clone(),
                            &control,
                            &format!("mixed-chain-hop-{}-ssh-authentication", i + 1),
                            hop_timeout,
                        )
                        .await?;

                    let channel_phase = format!("mixed-chain-hop-{}-channel-open", i + 1);
                    let channel =
                        control.run_blocking_phase(&channel_phase, hop_timeout, |phase| {
                            phase.configure_session_timeout(&sess)?;
                            sess.channel_direct_tcpip(target_host, *target_port, None)
                                .map_err(|e| {
                                    format!("channel_direct_tcpip to {} failed: {}", target_str, e)
                                })
                        })?;

                    sess.set_blocking(false);
                    let (bridged, handle) = Self::bridge_channel_to_stream(channel)?;
                    bridge_cleanup.bridge_handles.push(handle);
                    control.track_blocking_socket(&bridged, &channel_phase)?;
                    bridge_cleanup.intermediate_sessions.push(sess);

                    current = MixedStream::Sync(bridged);
                }
            }
        }

        let final_stream = current.into_sync()?;
        control.track_blocking_socket(&final_stream, "mixed-chain-final-transport")?;
        let (intermediate_sessions, bridge_handles) = bridge_cleanup.take_parts();
        Ok((final_stream, intermediate_sessions, bridge_handles))
    }

    fn authenticate_session(
        session: &mut Session,
        config: &SshConnectionConfig,
        phase: &dyn SshDeadlinePhase,
    ) -> Result<(), String> {
        // A vault key is provided only in memory; never reinterpret it as a path.
        if let Some(key) = &config.private_key_content {
            phase.configure_session_timeout(session)?;
            #[cfg(not(windows))]
            let key_result = session.userauth_pubkey_memory(
                &config.username,
                None,
                key.expose_secret(),
                config
                    .private_key_passphrase
                    .as_ref()
                    .map(|value| value.expose_secret()),
            );
            #[cfg(windows)]
            let key_result = super::inline_key::authenticate(
                session,
                &config.username,
                key.expose_secret(),
                config
                    .private_key_passphrase
                    .as_ref()
                    .map(|value| value.expose_secret()),
            );
            if key_result.is_ok() && session.authenticated() {
                return Ok(());
            }
            phase.ensure_active()?;
        }
        // Try public key authentication first if a local key path is provided.
        if let Some(private_key_path) = &config.private_key_path {
            phase.ensure_active()?;
            if let Ok(private_key_content) = std::fs::read_to_string(private_key_path) {
                // Check if this is an SK (security-key) type — these require FIDO2 touch
                if super::fido2::is_sk_private_key(&private_key_content) {
                    log::info!(
                        "SK key detected at {}. User touch on FIDO2 authenticator may be required.",
                        private_key_path
                    );

                    if config.sk_pin.is_some() || config.sk_application.is_some() {
                        log::warn!(
                            "SK key auth for {} is relying on the system OpenSSH helper prompt; backend SSH_SK_* env injection is disabled to avoid cross-session secret leakage.",
                            private_key_path
                        );
                    }
                }

                let passphrase = config
                    .private_key_passphrase
                    .as_ref()
                    .map(|secret| secret.expose_secret());

                phase.configure_session_timeout(session)?;
                if session
                    .userauth_pubkey_file(
                        &config.username,
                        None,
                        Path::new(private_key_path),
                        passphrase,
                    )
                    .is_ok()
                    && session.authenticated()
                {
                    return Ok(());
                }
                phase.ensure_active()?;
            }
            phase.ensure_active()?;
        }

        // Try password authentication if password is provided
        if let Some(password) = &config.password {
            phase.configure_session_timeout(session)?;
            if session
                .userauth_password(&config.username, password.expose_secret())
                .is_ok()
                && session.authenticated()
            {
                return Ok(());
            }
            phase.ensure_active()?;
        }

        // Try keyboard-interactive authentication (for MFA/2FA)
        if config.password.is_some()
            || config.totp_secret.is_some()
            || !config.keyboard_interactive_responses.is_empty()
        {
            struct KeyboardInteractiveHandler {
                password: Option<SecretString>,
                totp_secret: Option<SecretString>,
                totp_options: Option<SshTotpOptions>,
                responses: Vec<SecretString>,
            }

            impl KeyboardInteractivePrompt for KeyboardInteractiveHandler {
                fn prompt(
                    &mut self,
                    _username: &str,
                    _instructions: &str,
                    prompts: &[Prompt],
                ) -> Vec<String> {
                    prompts
                        .iter()
                        .map(|prompt| {
                            let prompt_lower = prompt.text.to_lowercase();

                            if prompt_lower.contains("verification")
                                || prompt_lower.contains("code")
                                || prompt_lower.contains("token")
                                || prompt_lower.contains("otp")
                                || prompt_lower.contains("2fa")
                                || prompt_lower.contains("mfa")
                            {
                                if let Some(ref secret) = self.totp_secret {
                                    if let Ok(code) = generate_configured_totp_code(
                                        secret.expose_secret(),
                                        self.totp_options.as_ref(),
                                    ) {
                                        return code;
                                    }
                                }
                                for resp in &self.responses {
                                    if !resp.expose_secret().is_empty() {
                                        return resp.expose_secret().to_string();
                                    }
                                }
                            }

                            if prompt_lower.contains("password") {
                                if let Some(ref pwd) = self.password {
                                    return pwd.expose_secret().to_string();
                                }
                            }

                            if let Some(ref pwd) = self.password {
                                return pwd.expose_secret().to_string();
                            }

                            String::new()
                        })
                        .collect()
                }
            }

            let mut handler = KeyboardInteractiveHandler {
                password: config.password.clone(),
                totp_secret: config.totp_secret.clone(),
                totp_options: config.totp_options.clone(),
                responses: config.keyboard_interactive_responses.clone(),
            };

            phase.configure_session_timeout(session)?;
            if session
                .userauth_keyboard_interactive(&config.username, &mut handler)
                .is_ok()
                && session.authenticated()
            {
                return Ok(());
            }
            phase.ensure_active()?;
        }

        // Try agent authentication
        phase.configure_session_timeout(session)?;
        if config.allow_agent_auth
            && session.userauth_agent(&config.username).is_ok()
            && session.authenticated()
        {
            return Ok(());
        }
        phase.ensure_active()?;

        Err("All authentication methods failed".to_string())
    }

    fn authenticate_jump_session(
        session: &mut Session,
        jump_config: &JumpHostConfig,
        phase: &dyn SshDeadlinePhase,
    ) -> Result<(), String> {
        // 1. Public key
        if let Some(private_key_path) = &jump_config.private_key_path {
            let passphrase = jump_config
                .private_key_passphrase
                .as_ref()
                .map(|secret| secret.expose_secret());
            phase.configure_session_timeout(session)?;
            if session
                .userauth_pubkey_file(
                    &jump_config.username,
                    None,
                    Path::new(private_key_path),
                    passphrase,
                )
                .is_ok()
            {
                return Ok(());
            }
            phase.ensure_active()?;
        }

        // 2. Password
        if let Some(password) = &jump_config.password {
            phase.configure_session_timeout(session)?;
            if session
                .userauth_password(&jump_config.username, password.expose_secret())
                .is_ok()
            {
                return Ok(());
            }
            phase.ensure_active()?;
        }

        // 3. Keyboard-interactive (TOTP / MFA)
        if jump_config.password.is_some()
            || jump_config.totp_secret.is_some()
            || !jump_config.keyboard_interactive_responses.is_empty()
        {
            struct JumpKbdHandler {
                password: Option<SecretString>,
                totp_secret: Option<SecretString>,
                responses: Vec<SecretString>,
            }

            impl KeyboardInteractivePrompt for JumpKbdHandler {
                fn prompt(
                    &mut self,
                    _username: &str,
                    _instructions: &str,
                    prompts: &[Prompt],
                ) -> Vec<String> {
                    prompts
                        .iter()
                        .map(|prompt| {
                            let lower = prompt.text.to_lowercase();

                            // OTP / TOTP
                            if lower.contains("verification")
                                || lower.contains("code")
                                || lower.contains("token")
                                || lower.contains("otp")
                                || lower.contains("2fa")
                                || lower.contains("mfa")
                            {
                                if let Some(ref secret) = self.totp_secret {
                                    if let Ok(code) = generate_totp_code(secret.expose_secret()) {
                                        return code;
                                    }
                                }
                                for r in &self.responses {
                                    if !r.expose_secret().is_empty() {
                                        return r.expose_secret().to_string();
                                    }
                                }
                            }

                            // Password
                            if lower.contains("password") {
                                if let Some(ref p) = self.password {
                                    return p.expose_secret().to_string();
                                }
                            }

                            self.password
                                .as_ref()
                                .map(|password| password.expose_secret().to_string())
                                .unwrap_or_default()
                        })
                        .collect()
                }
            }

            let mut handler = JumpKbdHandler {
                password: jump_config.password.clone(),
                totp_secret: jump_config.totp_secret.clone(),
                responses: jump_config.keyboard_interactive_responses.clone(),
            };

            phase.configure_session_timeout(session)?;
            if session
                .userauth_keyboard_interactive(&jump_config.username, &mut handler)
                .is_ok()
            {
                return Ok(());
            }
            phase.ensure_active()?;
        }

        // 4. SSH agent
        phase.configure_session_timeout(session)?;
        if session.userauth_agent(&jump_config.username).is_ok() {
            return Ok(());
        }
        phase.ensure_active()?;

        Err("All jump host authentication methods failed".to_string())
    }

    pub async fn update_session_auth(
        &mut self,
        session_id: &str,
        password: Option<String>,
        private_key_path: Option<String>,
        private_key_passphrase: Option<String>,
    ) -> Result<(), String> {
        let mut next_config = self
            .sessions
            .get(session_id)
            .ok_or("Session not found")?
            .config
            .clone();

        if let Some(password) = password {
            next_config.password = Some(SecretString::from(password));
        }

        if let Some(private_key_path) = private_key_path {
            next_config.private_key_path = Some(private_key_path);
            next_config.private_key_content = None;
        }

        if let Some(passphrase) = private_key_passphrase {
            next_config.private_key_passphrase = Some(SecretString::from(passphrase));
        }

        let retained_bytes =
            retained_ssh_config_bytes(&next_config).map_err(|error| error.to_string())?;
        let limit = self.connection_admission.limits.max_config_bytes;
        if retained_bytes > limit {
            return Err(SshConnectionAdmissionError::ConfigTooLarge {
                bytes: retained_bytes,
                limit,
            }
            .to_string());
        }

        self.sessions
            .get_mut(session_id)
            .ok_or("Session not found")?
            .config = next_config;

        Ok(())
    }

    async fn verify_host_key(
        &self,
        session_id: &str,
        session: &mut Session,
        config: &SshConnectionConfig,
    ) -> Result<(), String> {
        let known_hosts_path = match config.known_hosts_path.clone() {
            Some(path) => path,
            None => {
                verification_known_hosts_path_in(sorng_core::ssh_home::home_dir(dirs::home_dir)?)?
            }
        };

        let (host_key, key_type) = session.host_key().ok_or("No host key available")?;
        let host_key = host_key.to_vec();
        let host_key_info = build_host_key_info(&host_key, key_type);

        // The Trust Center is consulted first and outranks known_hosts: a
        // record there is the app's own decision for this database, while
        // known_hosts is a shared system file the app does not own.
        let trust_state = host_key_trust::verify(&config.host, config.port, &host_key_info)?;

        match trust_state {
            host_key_trust::TrustState::Trusted => {
                log::info!(
                    "Host key for {} verified against the Trust Center",
                    config.host
                );
                return Ok(());
            }
            host_key_trust::TrustState::Revoked => {
                return Err(format!(
                    "Host key verification failed for {}: this host key is revoked in the Trust Center. \
                     Reinstate it in Settings → Security if the revocation no longer applies.",
                    config.host
                ));
            }
            host_key_trust::TrustState::Changed => {
                // A stored key that no longer matches is a mismatch even if
                // known_hosts happens to agree with the new key.
                return self
                    .resolve_changed_host_key(
                        session_id,
                        session,
                        config,
                        &known_hosts_path,
                        &host_key,
                        &host_key_info,
                        key_type,
                    )
                    .await;
            }
            host_key_trust::TrustState::NeedsConfirmation => {
                // Expiry / threshold / out-of-band policies want the user to
                // look again. Importing from known_hosts here would defeat
                // exactly the policy that asked for the confirmation.
                let decision = self
                    .prompt_for_host_key_decision(
                        session_id,
                        config,
                        &host_key_info,
                        SshHostKeyPromptStatus::FirstUse,
                    )
                    .await?;
                let persistence = HostKeyPersistenceContext {
                    config,
                    known_hosts_path: &known_hosts_path,
                    host_key: &host_key,
                    host_key_info: &host_key_info,
                    key_type,
                    replace_existing: false,
                };
                return self.apply_host_key_decision(session, &persistence, decision);
            }
            host_key_trust::TrustState::Unknown => {}
        }

        let check_result = {
            let _known_hosts_guard = lock_known_hosts_file()?;
            let mut known_hosts = session
                .known_hosts()
                .map_err(|e| format!("Failed to create known_hosts handle: {}", e))?;

            read_known_hosts_if_present(&mut known_hosts, Path::new(&known_hosts_path))?;

            known_hosts.check_port(&config.host, config.port, &host_key)
        };

        match check_result {
            ssh2::CheckResult::Match => {
                // Already trusted in OpenSSH — adopt it instead of asking the
                // user to approve a decision they have made once already.
                host_key_trust::record(&config.host, config.port, &host_key_info, false)?;
                log::info!(
                    "Host key verified for {} from known_hosts and imported into the Trust Center",
                    config.host
                );
                Ok(())
            }
            ssh2::CheckResult::NotFound => {
                let decision =
                    if Self::should_accept_new_host_key(config, ssh2::CheckResult::NotFound) {
                        SshHostKeyPromptDecision::AcceptAndSave
                    } else {
                        self.prompt_for_host_key_decision(
                            session_id,
                            config,
                            &host_key_info,
                            SshHostKeyPromptStatus::FirstUse,
                        )
                        .await?
                    };
                let persistence = HostKeyPersistenceContext {
                    config,
                    known_hosts_path: &known_hosts_path,
                    host_key: &host_key,
                    host_key_info: &host_key_info,
                    key_type,
                    replace_existing: false,
                };
                self.apply_host_key_decision(session, &persistence, decision)
            }
            ssh2::CheckResult::Mismatch => {
                self.resolve_changed_host_key(
                    session_id,
                    session,
                    config,
                    &known_hosts_path,
                    &host_key,
                    &host_key_info,
                    key_type,
                )
                .await
            }
            ssh2::CheckResult::Failure => Err(format!(
                "Host key verification failed for {}: internal error checking known_hosts",
                config.host
            )),
        }
    }

    /// A previously memorized key changed. `accept-new` refuses outright;
    /// otherwise the user is asked, and accepting replaces both stores.
    #[allow(clippy::too_many_arguments)]
    async fn resolve_changed_host_key(
        &self,
        session_id: &str,
        session: &mut Session,
        config: &SshConnectionConfig,
        known_hosts_path: &str,
        host_key: &[u8],
        host_key_info: &SshHostKeyInfo,
        key_type: ssh2::HostKeyType,
    ) -> Result<(), String> {
        if config.accept_new_host_keys {
            return Err(Self::accept_new_mismatch_error(config));
        }
        let decision = self
            .prompt_for_host_key_decision(
                session_id,
                config,
                host_key_info,
                SshHostKeyPromptStatus::Mismatch,
            )
            .await?;
        let persistence = HostKeyPersistenceContext {
            config,
            known_hosts_path,
            host_key,
            host_key_info,
            key_type,
            replace_existing: true,
        };
        self.apply_host_key_decision(session, &persistence, decision)
    }

    fn should_accept_new_host_key(
        config: &SshConnectionConfig,
        check_result: ssh2::CheckResult,
    ) -> bool {
        config.strict_host_key_checking
            && config.accept_new_host_keys
            && matches!(check_result, ssh2::CheckResult::NotFound)
    }

    fn accept_new_mismatch_error(config: &SshConnectionConfig) -> String {
        format!(
            "Host key verification failed for {}: known host key changed; refusing to overwrite accept-new trust",
            config.host
        )
    }

    async fn prompt_for_host_key_decision(
        &self,
        session_id: &str,
        config: &SshConnectionConfig,
        host_key_info: &SshHostKeyInfo,
        status: SshHostKeyPromptStatus,
    ) -> Result<SshHostKeyPromptDecision, String> {
        self.prompt_for_host_key_decision_with_timeout(
            session_id,
            config,
            host_key_info,
            status,
            Duration::from_secs(120),
        )
        .await
    }

    async fn prompt_for_host_key_decision_with_timeout(
        &self,
        session_id: &str,
        config: &SshConnectionConfig,
        host_key_info: &SshHostKeyInfo,
        status: SshHostKeyPromptStatus,
        timeout: Duration,
    ) -> Result<SshHostKeyPromptDecision, String> {
        let emitter = self
            .event_emitter
            .clone()
            .ok_or_else(|| "No event emitter configured for host-key verification".to_string())?;
        let (decision_tx, decision_rx) = tokio::sync::oneshot::channel();
        // A person reading a fingerprint must not spend the connect deadline.
        let _suspension = self
            .establishment_control
            .as_deref()
            .map(|control| control.suspend_for_user_decision(timeout));
        // Dropped with this future on cancellation/deadline: a later answer
        // must find no stale sender for this attempt.
        struct PendingPromptEntry<'a>(&'a str);
        impl Drop for PendingPromptEntry<'_> {
            fn drop(&mut self) {
                if let Ok(mut pending) = PENDING_HOST_KEY_PROMPTS.lock() {
                    pending.remove(self.0);
                }
            }
        }
        let _entry = PendingPromptEntry(session_id);

        {
            let mut pending = PENDING_HOST_KEY_PROMPTS
                .lock()
                .map_err(|e| format!("Failed to lock host-key prompt map: {}", e))?;
            pending.insert(session_id.to_string(), decision_tx);
        }

        let payload = SshHostKeyPromptEvent {
            session_id: session_id.to_string(),
            host_key_prompt_id: config.host_key_prompt_id.clone(),
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            status,
            fingerprint: host_key_info.fingerprint.clone(),
            key_type: host_key_info.key_type.clone(),
            key_bits: host_key_info.key_bits,
            public_key: host_key_info.public_key.clone(),
        };

        let payload = serde_json::to_value(payload)
            .map_err(|e| format!("Failed to serialize host-key prompt payload: {}", e))?;
        if let Err(error) = emitter.emit_event("ssh://host-key-prompt", payload) {
            let mut pending = PENDING_HOST_KEY_PROMPTS
                .lock()
                .map_err(|e| format!("Failed to lock host-key prompt map: {}", e))?;
            pending.remove(session_id);
            return Err(format!("Failed to emit host-key prompt: {}", error));
        }

        match tokio::time::timeout(timeout, decision_rx).await {
            Ok(Ok(decision)) => Ok(decision),
            Ok(Err(_)) => Err(format!(
                "Host key verification failed for {}: prompt response channel closed",
                config.host
            )),
            Err(_) => {
                let mut pending = PENDING_HOST_KEY_PROMPTS
                    .lock()
                    .map_err(|e| format!("Failed to lock host-key prompt map: {}", e))?;
                pending.remove(session_id);
                Err(format!(
                    "Host key verification timed out for {} after waiting for user confirmation",
                    config.host
                ))
            }
        }
    }

    fn apply_host_key_decision(
        &self,
        session: &mut Session,
        persistence: &HostKeyPersistenceContext<'_>,
        decision: SshHostKeyPromptDecision,
    ) -> Result<(), String> {
        match decision {
            SshHostKeyPromptDecision::AcceptOnce => Ok(()),
            SshHostKeyPromptDecision::AcceptAndSave => {
                // known_hosts first, then the Trust Center. That ordering keeps
                // the pre-t62 failure behaviour intact: if the shared system
                // file cannot be written the connection still aborts and
                // nothing has been memorized anywhere.
                if persistence.config.also_write_known_hosts {
                    self.persist_host_key(session, persistence)?;
                }
                host_key_trust::record(
                    &persistence.config.host,
                    persistence.config.port,
                    persistence.host_key_info,
                    true,
                )
            }
            SshHostKeyPromptDecision::Reject => Err(format!(
                "Host key verification failed for {}: key rejected by user",
                persistence.config.host
            )),
        }
    }

    fn persist_host_key(
        &self,
        session: &mut Session,
        persistence: &HostKeyPersistenceContext<'_>,
    ) -> Result<(), String> {
        let _known_hosts_guard = lock_known_hosts_file()?;
        let mut known_hosts = session
            .known_hosts()
            .map_err(|e| format!("Failed to create known_hosts handle: {}", e))?;

        read_known_hosts_if_present(&mut known_hosts, Path::new(persistence.known_hosts_path))?;

        match known_hosts.check_port(
            &persistence.config.host,
            persistence.config.port,
            persistence.host_key,
        ) {
            ssh2::CheckResult::Match => return Ok(()),
            ssh2::CheckResult::Mismatch if !persistence.replace_existing => {
                return Err(format!(
                    "Host key verification failed for {}: known_hosts changed before first-use persistence; refusing to overwrite",
                    persistence.config.host
                ));
            }
            ssh2::CheckResult::Failure => {
                return Err(format!(
                    "Host key verification failed for {}: internal error rechecking known_hosts before persistence",
                    persistence.config.host
                ));
            }
            ssh2::CheckResult::NotFound | ssh2::CheckResult::Mismatch => {}
        }

        if persistence.replace_existing {
            let cleanup_names =
                known_host_cleanup_names(&persistence.config.host, persistence.config.port);
            let existing_hosts = known_hosts
                .hosts()
                .map_err(|e| format!("Failed to enumerate known_hosts entries: {}", e))?;

            for host in existing_hosts {
                if let Some(name) = host.name() {
                    if cleanup_names.iter().any(|candidate| candidate == name) {
                        known_hosts.remove(&host).map_err(|e| {
                            format!("Failed to replace existing known_hosts entry: {}", e)
                        })?;
                    }
                }
            }
        }

        known_hosts
            .add(
                &known_host_entry_name(&persistence.config.host, persistence.config.port),
                persistence.host_key,
                "Added by SortOfRemoteNG",
                known_host_key_format(persistence.key_type),
            )
            .map_err(|e| format!("Failed to add host key to known_hosts: {}", e))?;

        if let Some(parent) = Path::new(persistence.known_hosts_path).parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create known_hosts directory: {}", e))?;
        }

        known_hosts
            .write_file(
                Path::new(persistence.known_hosts_path),
                ssh2::KnownHostFileKind::OpenSSH,
            )
            .map_err(|e| format!("Failed to write known_hosts file: {}", e))?;

        log::info!(
            "Host key for {} {} in known_hosts",
            persistence.config.host,
            if persistence.replace_existing {
                "updated"
            } else {
                "added"
            }
        );
        Ok(())
    }

    fn start_keep_alive(
        &self,
        session_id: String,
        interval_secs: u64,
        session: Session,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(interval_secs));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Tokio intervals tick immediately. The server only needs a probe
            // after the configured idle interval, so consume the initial tick.
            tick.tick().await;
            let mut failures = FailureTracker::new(KEEPALIVE_RETRY);
            loop {
                tick.tick().await;
                // libssh2 may block for the session timeout while an exec has
                // switched the session to blocking mode; never park a runtime
                // worker on it.
                let probe_session = session.clone();
                let result =
                    match tokio::task::spawn_blocking(move || probe_session.keepalive_send()).await
                    {
                        Ok(result) => result,
                        Err(_) => break,
                    };
                match &result {
                    Ok(seconds_to_next) => {
                        log::debug!(
                            "Sent SSH keepalive for session {}; next due in {}s",
                            session_id,
                            seconds_to_next
                        );
                    }
                    Err(error) if is_transient_keepalive_error(error) => {
                        log::debug!(
                            "SSH keepalive for session {} would block; retrying on next interval",
                            session_id
                        );
                    }
                    Err(error) => {
                        log::warn!(
                            "SSH keepalive failed for session {} ({} consecutive): {}",
                            session_id,
                            failures.consecutive() + 1,
                            error
                        );
                    }
                }
                // One bad probe (blip, exec racing in blocking mode) must not
                // end keepalives for good. Only a persistent run of failures or
                // a peer disconnect stops this task; the shell reader owns the
                // user-facing close event.
                let step = match &result {
                    Ok(_) => Ok(()),
                    Err(error) if is_transient_keepalive_error(error) => Ok(()),
                    Err(error) => Err(error),
                };
                if keepalive_step(&mut failures, step) == KeepaliveAction::Stop {
                    log::warn!("Stopping SSH keepalive for session {}", session_id);
                    break;
                }
            }
        })
    }

    pub async fn validate_key_file(
        &self,
        key_path: &str,
        _passphrase: Option<&str>,
    ) -> Result<bool, String> {
        if !Path::new(key_path).exists() {
            return Err(format!("Key file does not exist: {}", key_path));
        }

        let key_content = std::fs::read_to_string(key_path)
            .map_err(|e| format!("Failed to read key file: {}", e))?;

        // Accept standard PEM private keys and OpenSSH-format SK keys
        let is_standard =
            key_content.contains("-----BEGIN") && key_content.contains("PRIVATE KEY-----");
        let is_sk = super::fido2::is_sk_private_key(&key_content);

        if !is_standard && !is_sk {
            return Err("File does not appear to be a valid private key".to_string());
        }

        Ok(true)
    }

    pub async fn generate_ssh_key(
        &self,
        key_type: &str,
        bits: Option<usize>,
        passphrase: Option<String>,
    ) -> Result<(String, String), String> {
        use ssh_key::rand_core::OsRng;
        use ssh_key::LineEnding;
        use ssh_key::{Algorithm, PrivateKey};

        let lower = key_type.to_lowercase();

        // Security-key types are generated via ssh-keygen (requires FIDO2 hardware)
        if lower == "ed25519-sk" || lower == "ecdsa-sk" {
            return self.generate_sk_key(key_type, passphrase).await;
        }

        let private_key = match lower.as_str() {
            "rsa" => {
                let bit_size = bits.unwrap_or(3072);
                PrivateKey::random(&mut OsRng, Algorithm::Rsa { hash: None }).map_err(|e| {
                    format!(
                        "Failed to generate RSA-{} key: {}. Using ssh_key default size. {}",
                        bit_size, e, ""
                    )
                })?
            }
            "ed25519" => PrivateKey::random(&mut OsRng, Algorithm::Ed25519)
                .map_err(|e| format!("Failed to generate Ed25519 key: {}", e))?,
            "ecdsa" | "ecdsa-p256" => PrivateKey::random(
                &mut OsRng,
                Algorithm::Ecdsa {
                    curve: ssh_key::EcdsaCurve::NistP256,
                },
            )
            .map_err(|e| format!("Failed to generate ECDSA key: {}", e))?,
            _ => {
                return Err(format!(
                "Unsupported key type: {}. Supported: rsa, ed25519, ecdsa, ed25519-sk, ecdsa-sk",
                key_type
            ))
            }
        };

        let final_priv_key = if let Some(pass) = passphrase.filter(|p| !p.is_empty()) {
            private_key
                .encrypt(&mut OsRng, pass.as_bytes())
                .map_err(|e| format!("Failed to encrypt key with passphrase: {}", e))?
                .to_openssh(LineEnding::LF)
                .map_err(|e| format!("Failed to encode encrypted key: {}", e))?
                .to_string()
        } else {
            private_key
                .to_openssh(LineEnding::LF)
                .map_err(|e| format!("Failed to encode private key: {}", e))?
                .to_string()
        };

        let public_key = private_key.public_key();
        let public_key_str = public_key
            .to_openssh()
            .map_err(|e| format!("Failed to encode public key: {}", e))?;

        Ok((final_priv_key, public_key_str))
    }

    /// Generate an SK (security-key) SSH key pair using the system's ssh-keygen.
    ///
    /// This requires OpenSSH 8.2+ and a connected FIDO2 authenticator.
    /// The user will be prompted to touch their security key during generation.
    async fn generate_sk_key(
        &self,
        key_type: &str,
        passphrase: Option<String>,
    ) -> Result<(String, String), String> {
        use super::fido2::{Fido2Provider, OpenSshSkProvider, SkKeyGenOptions};
        use super::sk_keys::SkAlgorithm;

        let algorithm = match key_type.to_lowercase().as_str() {
            "ed25519-sk" => SkAlgorithm::Ed25519Sk,
            "ecdsa-sk" => SkAlgorithm::EcdsaSk,
            _ => return Err(format!("Unsupported SK key type: {}", key_type)),
        };

        let provider = OpenSshSkProvider::new();
        let opts = SkKeyGenOptions {
            algorithm,
            passphrase: passphrase.map(SecretString::from),
            ..Default::default()
        };

        let result = provider.generate_key(&opts).await?;
        Ok((result.private_key_openssh, result.public_key_openssh))
    }

    /// Generate an SK key with full options (used by the Tauri command).
    pub async fn generate_sk_key_full(
        &self,
        request: super::types::SkKeyGenerationRequest,
    ) -> Result<super::types::SkKeyGenerationResponse, String> {
        use super::fido2::{Fido2Provider, OpenSshSkProvider, SkKeyGenOptions};
        use super::sk_keys::SkAlgorithm;

        let algorithm = match request.key_type.to_lowercase().as_str() {
            "ed25519-sk" => SkAlgorithm::Ed25519Sk,
            "ecdsa-sk" => SkAlgorithm::EcdsaSk,
            _ => {
                return Err(format!(
                    "Unsupported SK key type: {}. Use ed25519-sk or ecdsa-sk.",
                    request.key_type
                ))
            }
        };

        let provider = OpenSshSkProvider::new();
        let opts = SkKeyGenOptions {
            algorithm,
            application: request.application.clone(),
            user: request.user.clone(),
            user_presence_required: !request.no_touch_required,
            user_verification_required: request.verify_required,
            resident: request.resident,
            device_path: request.device_path.clone(),
            pin: request.pin.clone(),
            comment: request.comment.clone(),
            passphrase: request.passphrase.clone(),
            ..Default::default()
        };

        let result = provider.generate_key(&opts).await?;

        // Write the generated keys to the requested output path
        let priv_path = std::path::PathBuf::from(&request.output_path);
        let pub_path = priv_path.with_extension("pub");

        tokio::fs::write(&priv_path, &result.private_key_openssh)
            .await
            .map_err(|e| format!("Failed to write private key: {}", e))?;

        // Set permissions on private key (Unix only)
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = std::fs::Permissions::from_mode(0o600);
            std::fs::set_permissions(&priv_path, perms)
                .map_err(|e| format!("Failed to set key file permissions: {}", e))?;
        }

        tokio::fs::write(&pub_path, &result.public_key_openssh)
            .await
            .map_err(|e| format!("Failed to write public key: {}", e))?;

        let fingerprint = result.public_key.fingerprint_sha256();

        Ok(super::types::SkKeyGenerationResponse {
            private_key_path: priv_path.to_string_lossy().to_string(),
            public_key_path: pub_path.to_string_lossy().to_string(),
            public_key_content: result.public_key_openssh,
            fingerprint,
            resident: request.resident,
            algorithm: request.key_type,
        })
    }

    async fn test_ssh_connection_inner(
        &self,
        session_id: String,
        config: SshConnectionConfig,
        cleanup_key: PendingSshCleanupKey,
        proxy_command_reservation: Option<super::proxy_command::ProxyCommandProducerReservation>,
    ) -> Result<String, String> {
        let setup_guard = SshConnectionSetupGuard::new(
            cleanup_key,
            self.establishment_session_lease.clone(),
            proxy_command_reservation,
        );
        let control = self.establishment_control(&config)?;
        control.ensure_active("overall")?;
        // Use the same priority as connect_ssh (including ProxyCommand)
        let (final_stream, intermediate_sessions, bridge_handles) =
            if let Some(ref proxy_cmd) = config.proxy_command {
                if proxy_cmd.command.is_some() || proxy_cmd.template.is_some() {
                    let s = control.run_blocking_phase(
                        "proxy-command-spawn",
                        control.overall_timeout,
                        |_phase| {
                            let reservation =
                            setup_guard.proxy_command_reservation().ok_or_else(|| {
                                "SSH connection test worker is missing its ProxyCommand reservation"
                                    .to_string()
                            })?;
                            super::proxy_command::spawn_reserved_proxy_command(
                                reservation,
                                &session_id,
                                proxy_cmd,
                                &config.host,
                                config.port,
                                &config.username,
                                control.overall_timeout.as_secs(),
                            )
                        },
                    )?;
                    control.track_blocking_socket(&s, "proxy-command-relay")?;
                    (s, Vec::new(), Vec::new())
                } else if let Some(ref mixed_chain) = config.mixed_chain {
                    self.establish_mixed_chain_connection(&config, mixed_chain)
                        .await?
                } else {
                    let s = self.establish_direct_connection(&config).await?;
                    (s, Vec::new(), Vec::new())
                }
            } else if let Some(ref mixed_chain) = config.mixed_chain {
                self.establish_mixed_chain_connection(&config, mixed_chain)
                    .await?
            } else if let Some(ref proxy_chain) = config.proxy_chain {
                let s = self
                    .establish_proxy_chain_connection(&config, proxy_chain)
                    .await?;
                (s, Vec::new(), Vec::new())
            } else if let Some(ref proxy_config) = config.proxy_config {
                let s = self
                    .establish_proxy_connection(&config, proxy_config)
                    .await?;
                (s, Vec::new(), Vec::new())
            } else if !config.jump_hosts.is_empty() {
                self.establish_jump_connection(&config).await?
            } else {
                let s = self.establish_direct_connection(&config).await?;
                (s, Vec::new(), Vec::new())
            };
        let bridge_cleanup = EstablishmentBridgeCleanup::from_parts(
            intermediate_sessions,
            bridge_handles,
            self.establishment_session_lease.clone(),
        );
        control.track_blocking_socket(&final_stream, "final-ssh-transport")?;

        let mut sess =
            Session::new().map_err(|e| format!("Failed to create test session: {}", e))?;
        sess.set_tcp_stream(final_stream);
        self.apply_compression_config(&mut sess, &config)?;
        super::handshake::apply(&mut sess, (&config).into())?;
        control.run_blocking_phase("final-ssh-handshake", control.overall_timeout, |phase| {
            phase.configure_session_timeout(&sess)?;
            super::handshake::run(
                &mut sess,
                (&config).into(),
                "Final target over the selected route",
            )
        })?;

        if config.strict_host_key_checking {
            sess = self
                .verify_host_key_isolated(sess, session_id.clone(), config.clone(), &control)
                .await?;
        }

        sess = self
            .authenticate_session_isolated(
                sess,
                config.clone(),
                &control,
                "final-ssh-authentication",
                control.overall_timeout,
            )
            .await?;
        control.complete()?;
        sess.set_timeout(0);

        // The guard drops intermediate sessions and joins every native bridge;
        // its session lease remains retained until that cleanup actually exits.
        drop(sess);
        drop(bridge_cleanup);
        Ok("SSH connection test successful".to_string())
    }

    pub async fn execute_command(
        &mut self,
        session_id: &str,
        command: String,
        timeout: Option<u64>,
    ) -> Result<String, String> {
        let output = self
            .execute_command_capped(
                session_id,
                command,
                timeout,
                super::integration::DEFAULT_COMMAND_OUTPUT_LIMIT_BYTES,
            )
            .await?;

        Self::command_output_into_string(output)
    }

    pub(crate) fn command_output_into_string(
        output: super::integration::SshCommandOutput,
    ) -> Result<String, String> {
        if output.exit_status != 0 {
            return Err(Self::command_failure_message(&output));
        }
        if output.was_truncated() {
            return Err(format!(
                "Command completed with exit code 0, but output exceeded the {}-byte combined capture limit (stdout truncated: {}, stderr truncated: {}); excess output was drained",
                output.capture_limit_bytes,
                output.stdout_truncated,
                output.stderr_truncated
            ));
        }

        String::from_utf8(output.stdout)
            .map_err(|error| Self::cap_command_error(format!("Invalid UTF-8 output: {error}")))
    }

    /// Execute a command while retaining at most `max_output_bytes` across
    /// stdout and stderr combined. Both streams continue to be drained after
    /// that budget is exhausted so a verbose remote process cannot deadlock on
    /// a full SSH channel window.
    pub async fn execute_command_capped(
        &mut self,
        session_id: &str,
        command: String,
        timeout: Option<u64>,
        max_output_bytes: usize,
    ) -> Result<super::integration::SshCommandOutput, String> {
        self.execute_command_capped_with_input(session_id, command, timeout, max_output_bytes, None)
            .await
    }

    pub async fn execute_command_capped_with_input(
        &mut self,
        session_id: &str,
        command: String,
        timeout: Option<u64>,
        max_output_bytes: usize,
        stdin_data: Option<Vec<u8>>,
    ) -> Result<super::integration::SshCommandOutput, String> {
        let mut stdin_data = stdin_data.map(ZeroingCommandInput);
        if stdin_data
            .as_ref()
            .is_some_and(|data| data.0.len() > super::integration::MAX_COMMAND_INPUT_LIMIT_BYTES)
        {
            return Err(format!(
                "SSH command input exceeds the {} byte limit",
                super::integration::MAX_COMMAND_INPUT_LIMIT_BYTES
            ));
        }
        if max_output_bytes > super::integration::MAX_COMMAND_OUTPUT_LIMIT_BYTES {
            return Err(format!(
                "Requested SSH command capture limit {max_output_bytes} exceeds the hard limit of {} bytes",
                super::integration::MAX_COMMAND_OUTPUT_LIMIT_BYTES
            ));
        }
        if !self.sessions.contains_key(session_id) {
            return Err("Session not found".to_string());
        }

        let job = self.prepare_command_execution(
            session_id,
            command,
            timeout,
            max_output_bytes,
            stdin_data.take(),
        )?;
        job.run()
    }

    /// Registers the shell pause and clones the native session handle. Does
    /// no SSH I/O, so callers may drop the service guard before `run`.
    pub(crate) fn prepare_command_execution(
        &mut self,
        session_id: &str,
        command: String,
        timeout: Option<u64>,
        max_output_bytes: usize,
        stdin_data: Option<ZeroingCommandInput>,
    ) -> Result<CommandExecutionJob, String> {
        let operation = self
            .sessions
            .get(session_id)
            .ok_or("Session not found")?
            .channel_open
            .operation()?;
        let shell_pause = ShellIoPause(self.pause_shell_io(session_id));
        let native_io = self
            .shells
            .get(session_id)
            .map(|shell| Arc::clone(&shell.native_io))
            .unwrap_or_default();
        let entry = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        entry.last_activity = Utc::now();
        Ok(CommandExecutionJob {
            session: entry.session.clone(),
            operation,
            shell_pause,
            native_io,
            command,
            timeout,
            max_output_bytes,
            stdin_data,
        })
    }

    fn append_captured_output(
        destination: &mut Vec<u8>,
        bytes: &[u8],
        remaining: usize,
        truncated: &mut bool,
    ) {
        let retained = remaining.min(bytes.len());
        destination.extend_from_slice(&bytes[..retained]);
        if retained < bytes.len() {
            *truncated = true;
        }
    }

    fn command_failure_message(output: &super::integration::SshCommandOutput) -> String {
        let mut message = format!("Command failed with exit code {}", output.exit_status);
        if output.was_truncated() {
            message.push_str(&format!(
                " [capture exceeded {} bytes; stdout truncated: {}, stderr truncated: {}]",
                output.capture_limit_bytes, output.stdout_truncated, output.stderr_truncated
            ));
        }
        Self::cap_command_error(message)
    }

    fn cap_command_error(mut error: String) -> String {
        const MAX_ERROR_BYTES: usize = 64 * 1024;
        if error.len() <= MAX_ERROR_BYTES {
            return error;
        }

        let mut boundary = MAX_ERROR_BYTES;
        while !error.is_char_boundary(boundary) {
            boundary -= 1;
        }
        error.truncate(boundary);
        error.push_str(" [error truncated]");
        error
    }

    pub async fn execute_command_interactive(
        &mut self,
        session_id: &str,
        command: String,
    ) -> Result<String, String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        let operation = session.channel_open.operation()?;

        session.last_activity = Utc::now();

        let mut channel = operation
            .native_open(|| session.session.channel_session())
            .map_err(|e| format!("Failed to create channel: {}", e))?;

        channel
            .request_pty("xterm", None, None)
            .map_err(|e| format!("Failed to request PTY: {}", e))?;

        channel
            .exec(&command)
            .map_err(|e| format!("Failed to execute command: {}", e))?;

        let mut output = String::new();
        channel
            .read_to_string(&mut output)
            .map_err(|e| format!("Failed to read output: {}", e))?;

        channel
            .wait_close()
            .map_err(|e| format!("Failed to close channel: {}", e))?;

        Ok(output)
    }

    pub async fn start_shell(
        &mut self,
        session_id: &str,
        event_emitter: DynEventEmitter,
    ) -> Result<String, String> {
        self.sessions
            .get(session_id)
            .ok_or("Session not found")?
            .channel_open
            .ensure_healthy()?;
        self.prune_finished_shell(session_id);
        if let Some(existing) = self.shells.get(session_id) {
            return Ok(existing.id.clone());
        }

        let (tx, rx) = shell_mailbox(ShellMailboxLimits::default());
        let completion = ShellCompletion::new();
        let admission_lease = self.shell_admission.try_acquire(
            session_id,
            tx.cancellation(),
            Arc::clone(&completion),
        )?;
        let shell_generation = admission_lease.generation();

        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        let operation = session.channel_open.operation()?;

        session.last_activity = Utc::now();

        session.session.set_blocking(true);

        let mut channel = operation
            .native_open(|| session.session.channel_session())
            .map_err(|e| format!("Failed to create channel: {}", e))?;

        if session.config.agent_forwarding {
            if let Err(e) = channel.request_auth_agent_forwarding() {
                log::warn!(
                    "Failed to request agent forwarding: {} (continuing without)",
                    e
                );
            }
        }

        // ── X11 forwarding ──────────────────────────────────────────
        // HONEST UNSUPPORTED: the underlying SSH transport (ssh2/libssh2
        // 0.9.x) exposes no `x11-req` channel-request binding, so the remote
        // sshd can never be told to forward X11. Earlier code logged
        // "X11 forwarding requested" and spun up a local proxy listener, which
        // misled users into believing forwarding was active when it was a
        // silent no-op. We now surface an explicit, clearly-logged unsupported
        // status and do NOT start the (non-functional) proxy listener.
        if let Some(ref x11_cfg) = session.config.x11_forwarding {
            if x11_cfg.enabled {
                log::warn!(
                    "[{}] X11 forwarding requested (trusted={}) but is NOT supported by the \
                     current SSH backend (ssh2/libssh2 has no x11-req binding); ignoring. \
                     The remote session will have no DISPLAY forwarded.",
                    session_id,
                    x11_cfg.trusted
                );
            }
        }

        // ── Environment variables ───────────────────────────────────
        for (key, value) in &session.config.environment {
            if let Err(e) = channel.setenv(key, value) {
                // Remote environment values commonly carry tokens and other
                // credentials. Keep the variable name and transport error for
                // diagnosis, but never place the value in logs.
                log::warn!("{}", remote_environment_set_failure_message(key, &e));
            }
        }

        // ── PTY type ────────────────────────────────────────────────
        let pty_type = session.config.pty_type.as_deref().unwrap_or("xterm");
        channel
            .request_pty(pty_type, None, None)
            .map_err(|e| format!("Failed to request PTY: {}", e))?;

        channel
            .shell()
            .map_err(|e| format!("Failed to start shell: {}", e))?;

        session.session.set_blocking(false);

        // Release the mutable borrow on self.sessions.
        let _ = session;

        // Re-borrow session for the remaining work
        let _session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;

        // Allocate the generation before the actor starts so an immediate
        // snapshot (before first output) has stable replay identity.
        ensure_terminal_buffer(session_id)?;
        let shell_id = Uuid::new_v4().to_string();
        let session_id_owned = session_id.to_string();
        let emitter = event_emitter.clone();
        let suspend_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let shell_suspend_count = std::sync::Arc::clone(&suspend_count);
        let native_io = Arc::new(StdMutex::new(()));
        let shell_native_io = Arc::clone(&native_io);
        let error_session = _session.session.clone();
        let shell_admission = Arc::clone(&self.shell_admission);
        let completion_for_thread = Arc::clone(&completion);

        // Keep Rust's platform-default thread stack. The admission ceiling is
        // the resource guard; changing stack size requires separate measured
        // proof that libssh2 and every authentication path fit safely.
        let thread = std::thread::Builder::new()
            .name(format!("ssh-shell-{shell_generation}"))
            .spawn(move || {
                let _admission_lease = admission_lease;
                let completion_guard = ShellWorkerCompletionGuard::new(completion_for_thread);
                // Rebind captures after the lifecycle guards so channel and
                // mailbox destruction completes before the admission lease is
                // released, including during panic unwinding.
                let mut channel = channel;
                let mut rx = rx;
                let session_id_owned = session_id_owned;
                let emitter = emitter;
                let shell_admission = shell_admission;
                let shell_suspend_count = shell_suspend_count;
                let mut buffer = [0u8; 16384];
                let mut decoder = StreamingUtf8Decoder::new();
                let mut running = true;
                let mut close_reason = SshShellCloseReason::RemoteEof;
                let mut close_message: Option<String> = None;
                let mut idle_count: u32 = 0;
                let mut read_failures = FailureTracker::new(SHELL_READ_RETRY);
                let mut retry_not_before: Option<Instant> = None;
                const MIN_SLEEP_MS: u64 = 1;
                const MAX_SLEEP_MS: u64 = 10;
                const IDLE_THRESHOLD: u32 = 10;

                while running {
                    let native_tick = match shell_io_tick(
                        || rx.close_requested(),
                        &shell_suspend_count,
                        &shell_native_io,
                    ) {
                        Ok(ShellIoTick::Ready(guard)) => guard,
                        Ok(ShellIoTick::Close) => {
                            close_reason = SshShellCloseReason::Requested;
                            close_message = None;
                            let _ = channel.close();
                            let _ = channel.wait_close();
                            break;
                        }
                        Ok(ShellIoTick::Paused) => {
                            idle_count = 0;
                            std::thread::sleep(Duration::from_millis(MAX_SLEEP_MS));
                            continue;
                        }
                        Err(message) => {
                            close_reason = SshShellCloseReason::TransportError;
                            close_message = Some(message);
                            break;
                        }
                    };

                    // A verified receive failure is being retried: leave queued
                    // input untouched (it is bounded in the mailbox) until the
                    // backoff elapses, then probe and re-read.
                    if let Some(not_before) = retry_not_before {
                        if Instant::now() < not_before {
                            drop(native_tick);
                            std::thread::sleep(Duration::from_millis(MAX_SLEEP_MS));
                            continue;
                        }
                        retry_not_before = None;
                        // Keepalive doubles as a liveness probe; a definitive
                        // error (peer disconnect) ends the wait early.
                        if let Err(probe) = error_session.keepalive_send() {
                            if !classify_ssh2_error(&probe).is_retryable() {
                                let message =
                                    format!("{probe} ({})", libssh2_code_label(&probe));
                                emit_shell_error(&session_id_owned, &message, &emitter);
                                close_reason = SshShellCloseReason::TransportError;
                                close_message = Some(message);
                                break;
                            }
                        }
                    }

                    if let Some((cols, rows)) = rx.take_latest_resize() {
                        record_resize(&session_id_owned, cols, rows);
                        let _ = channel.request_pty_size(cols, rows, None, None);
                        idle_count = 0;
                    }

                    let input_commands = rx.drain_input_tick(
                        SHELL_INPUT_COMMANDS_PER_TICK,
                        SHELL_INPUT_BYTES_PER_TICK,
                    );
                    for command in input_commands {
                        if rx.close_requested() {
                            close_reason = SshShellCloseReason::Requested;
                            close_message = None;
                            let _ = channel.close();
                            let _ = channel.wait_close();
                            running = false;
                            break;
                        }
                        match command {
                            SshShellCommand::Input(data) => {
                                record_input(&session_id_owned, &data);
                                if let Err(message) =
                                    write_shell_input(&mut channel, &error_session, data.as_bytes())
                                {
                                    emit_shell_error(&session_id_owned, &message, &emitter);
                                    close_reason = SshShellCloseReason::TransportError;
                                    close_message = Some(message);
                                    running = false;
                                    break;
                                }
                                idle_count = 0;
                            }
                            SshShellCommand::SecretInput(data) => {
                                if let Err(message) =
                                    write_shell_input(&mut channel, &error_session, data.as_bytes())
                                {
                                    emit_shell_error(&session_id_owned, &message, &emitter);
                                    close_reason = SshShellCloseReason::TransportError;
                                    close_message = Some(message);
                                    running = false;
                                    break;
                                }
                                idle_count = 0;
                            }
                            SshShellCommand::Resize(..) | SshShellCommand::Close => {
                                // Resize and Close never enter the input queue.
                            }
                        }
                    }

                    if !running {
                        break;
                    }

                    match channel.read(&mut buffer) {
                        Ok(bytes) if bytes > 0 => {
                            idle_count = 0;
                            if read_failures.on_success() {
                                emit_shell_transport_notice(
                                    &session_id_owned,
                                    "transport_recovered",
                                    "SSH connection recovered",
                                    0,
                                    read_failures.max_attempts(),
                                    &emitter,
                                );
                            }
                            let raw_output = decoder.push(&buffer[..bytes]);
                            if let Some(payload) = shell_admission
                                .publish_if_current(&session_id_owned, shell_generation, || {
                                    prepare_shell_output(&session_id_owned, &raw_output)
                                })
                                .flatten()
                            {
                                emit_shell_output(payload, &emitter);
                            }
                        }
                        Ok(_) => {
                            idle_count = idle_count.saturating_add(1);
                            // A clean zero-byte read on a live channel proves
                            // the transport answered.
                            if !channel.eof() && read_failures.on_success() {
                                emit_shell_transport_notice(
                                    &session_id_owned,
                                    "transport_recovered",
                                    "SSH connection recovered",
                                    0,
                                    read_failures.max_attempts(),
                                    &emitter,
                                );
                            }
                        }
                        Err(error) if is_transient_shell_io_error(&error) => {
                            idle_count = idle_count.saturating_add(1);
                        }
                        Err(error) => {
                            let message = describe_shell_io_error(&error_session, &error);
                            let class =
                                classify_io_error(&error, last_session_code(&error_session));
                            match shell_read_failure_outcome(&mut read_failures, class) {
                                ShellReadFailureOutcome::Retry { attempt, delay } => {
                                    log::warn!(
                                        "[{}] SSH receive failure, verifying transport (attempt {}/{}): {}",
                                        session_id_owned,
                                        attempt,
                                        read_failures.max_attempts(),
                                        message
                                    );
                                    emit_shell_transport_notice(
                                        &session_id_owned,
                                        "transport_retrying",
                                        &message,
                                        attempt,
                                        read_failures.max_attempts(),
                                        &emitter,
                                    );
                                    retry_not_before = Some(Instant::now() + delay);
                                }
                                ShellReadFailureOutcome::Fatal { attempts } => {
                                    let message = if attempts > 0 {
                                        format!(
                                            "{message}; transport did not recover after {attempts} verification attempts"
                                        )
                                    } else {
                                        message
                                    };
                                    emit_shell_error(&session_id_owned, &message, &emitter);
                                    close_reason = SshShellCloseReason::TransportError;
                                    close_message = Some(message);
                                    running = false;
                                }
                            }
                        }
                    }

                    if running && channel.eof() {
                        close_reason = SshShellCloseReason::RemoteEof;
                        close_message = None;
                        running = false;
                    }

                    drop(native_tick);
                    let sleep_ms = if idle_count > IDLE_THRESHOLD {
                        MAX_SLEEP_MS
                    } else {
                        MIN_SLEEP_MS
                    };
                    std::thread::sleep(Duration::from_millis(sleep_ms));
                }

                // Preserve an incomplete UTF-8 suffix at transport EOF instead
                // of silently losing it. Tombstoned generations cannot recreate
                // replay state after disconnect has detached them.
                let final_output = decoder.finish();
                if let Some(payload) = shell_admission
                    .publish_if_current(&session_id_owned, shell_generation, || {
                        prepare_shell_output(&session_id_owned, &final_output)
                    })
                    .flatten()
                {
                    emit_shell_output(payload, &emitter);
                }

                drop(rx);
                drop(channel);
                let payload = shell_closed_event(session_id_owned, close_reason, close_message);
                let _ = emitter.emit_event(
                    "ssh-shell-closed",
                    serde_json::to_value(&payload).unwrap_or_default(),
                );
                drop(decoder);
                drop(shell_suspend_count);
                drop(shell_admission);
                drop(emitter);
                drop(_admission_lease);
                // The lease removes this generation from process-wide
                // admission before completion becomes observable. A retry
                // that wakes on successful completion therefore cannot race
                // an old generation that still owns its permit.
                completion_guard.complete();
            })
            .map_err(|error| format!("Failed to spawn SSH shell worker: {error}"))?;

        self.shells.insert(
            session_id.to_string(),
            SshShellHandle {
                id: shell_id.clone(),
                sender: tx,
                thread,
                suspend_count,
                native_io,
                completion,
                generation: shell_generation,
            },
        );

        Ok(shell_id)
    }

    pub async fn submit_reviewed_line(
        &mut self,
        session_id: &str,
        expected_shell_id: &str,
        command: String,
    ) -> Result<(), String> {
        if command.trim().is_empty()
            || command.chars().count() > 1024
            || command.chars().any(char::is_control)
        {
            return Err("Expected a single SSH command line".into());
        }
        if expected_shell_id.is_empty()
            || !self
                .shells
                .get(session_id)
                .is_some_and(|shell| shell.id == expected_shell_id && !shell.is_finished())
        {
            return Err("The SSH shell changed. Review the command again.".into());
        }
        self.send_shell_input(session_id, format!("{command}\r"))
            .await
    }

    pub async fn send_shell_input(&mut self, session_id: &str, data: String) -> Result<(), String> {
        let shell = self.shells.get(session_id).ok_or("Shell not started")?;
        shell
            .sender
            .send(SshShellCommand::Input(data))
            .map_err(|error| format!("Failed to send input to shell: {error}"))
    }

    pub async fn send_shell_secret_input(
        &mut self,
        session_id: &str,
        data: zeroize::Zeroizing<String>,
    ) -> Result<(), String> {
        let shell = self.shells.get(session_id).ok_or("Shell not started")?;
        shell
            .sender
            .send(SshShellCommand::SecretInput(data))
            .map_err(|error| format!("Failed to send secure input to shell: {error}"))
    }

    /// The caller holds the service mutex. Bind the disclosure to the shell
    /// captured by the UI, not a replacement under the same SSH session ID.
    pub fn send_shell_bound_secret_input(
        &mut self,
        session_id: &str,
        expected_shell_id: &str,
        data: zeroize::Zeroizing<String>,
        validity: Option<SshCredentialInputValidity>,
    ) -> Result<(), String> {
        let shell = self.shells.get(session_id).ok_or("Shell not started")?;
        if expected_shell_id.is_empty() || shell.id != expected_shell_id {
            return Err("Credential typing shell changed; reopen Credentials & 2FA".into());
        }
        if let Some(validity) = validity {
            validity.assert_current(Utc::now().timestamp_millis())?;
        }
        shell
            .sender
            .send(SshShellCommand::SecretInput(data))
            .map_err(|error| format!("Failed to send secure input to shell: {error}"))
    }

    pub async fn resize_shell(
        &mut self,
        session_id: &str,
        cols: u32,
        rows: u32,
    ) -> Result<(), String> {
        let shell = self.shells.get(session_id).ok_or("Shell not started")?;
        shell
            .sender
            .send(SshShellCommand::Resize(cols, rows))
            .map_err(|error| format!("Failed to resize shell: {error}"))
    }

    pub async fn stop_shell(&mut self, session_id: &str) -> Result<(), String> {
        if let Some(shell) = self.detach_shell_cleanup(session_id)? {
            shell.request_shutdown();
            shell
                .finish(tokio::time::Instant::now() + SHELL_STOP_TIMEOUT)
                .await?;
        }
        Ok(())
    }

    pub async fn stop_port_forward(
        &mut self,
        session_id: &str,
        forward_id: &str,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;

        if let Some(handle) = session.port_forwards.remove(forward_id) {
            handle.handle.abort();
            log::info!(
                "Port forward {} stopped for session {}",
                forward_id,
                session_id
            );
            Ok(())
        } else {
            Err(format!("Port forward {} not found", forward_id))
        }
    }

    /// Read live runtime metadata only from the requested owning session.
    /// In particular, an auto-bound forward reports its actual listener port.
    pub fn get_port_forward_info(
        &self,
        session_id: &str,
        forward_id: &str,
    ) -> Result<PortForwardInfo, String> {
        let session = self.sessions.get(session_id).ok_or("Session not found")?;
        let forward = session
            .port_forwards
            .get(forward_id)
            .filter(|forward| !forward.handle.is_finished())
            .ok_or("Port forward is not active in this session")?;
        Ok(PortForwardInfo {
            id: forward.id.clone(),
            config: forward.config.clone(),
        })
    }

    pub async fn setup_port_forward(
        &mut self,
        session_id: &str,
        config: PortForwardConfig,
    ) -> Result<String, String> {
        self.sessions
            .get(session_id)
            .ok_or("Session not found")?
            .channel_open
            .ensure_healthy()?;
        let forward_id = Uuid::new_v4().to_string();

        let handle = match config.direction {
            PortForwardDirection::Local => {
                let session = self
                    .sessions
                    .get_mut(session_id)
                    .ok_or("Session not found")?;
                session.last_activity = Utc::now();
                Self::setup_local_port_forward(session, &config, forward_id.clone()).await?
            }
            PortForwardDirection::Remote => {
                let session = self
                    .sessions
                    .get_mut(session_id)
                    .ok_or("Session not found")?;
                session.last_activity = Utc::now();
                Self::setup_remote_port_forward(session, &config, forward_id.clone()).await?
            }
            PortForwardDirection::Dynamic => {
                let session = self
                    .sessions
                    .get_mut(session_id)
                    .ok_or("Session not found")?;
                session.last_activity = Utc::now();
                Self::setup_dynamic_port_forward(session, &config, forward_id.clone()).await?
            }
        };

        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        session.last_activity = Utc::now();
        session.port_forwards.insert(forward_id.clone(), handle);
        Ok(forward_id)
    }

    /// Resolve and validate the bind address for a local/dynamic port forward.
    ///
    /// Secure-by-default policy (t6 finding #10, user decision 2026-06-11):
    /// - An empty `local_host` defaults to loopback (`127.0.0.1`).
    /// - A loopback bind (`127.0.0.1`, `::1`, `localhost`) is always allowed.
    /// - A non-loopback / wildcard bind (e.g. `0.0.0.0`, `::`, a LAN/public
    ///   interface) is REJECTED unless `allow_non_loopback_bind` is explicitly
    ///   set on the forward config.
    ///
    /// Returns the effective bind host string to use, or an actionable error.
    fn resolve_forward_bind(config: &PortForwardConfig) -> Result<String, String> {
        let requested = config.local_host.trim();
        let host = if requested.is_empty() {
            "127.0.0.1"
        } else {
            requested
        };

        let is_loopback = match host.parse::<std::net::IpAddr>() {
            Ok(ip) => ip.is_loopback(),
            // Non-IP literals: only the conventional loopback hostname is
            // treated as loopback. Anything else is considered non-loopback.
            Err(_) => host.eq_ignore_ascii_case("localhost"),
        };

        if is_loopback || config.allow_non_loopback_bind {
            Ok(host.to_string())
        } else {
            Err(format!(
                "Refusing to bind SSH port forward to non-loopback address '{}'. \
                 Port forwards default to loopback (127.0.0.1) so the tunnel is only \
                 reachable from this machine. To deliberately expose this forward to \
                 other hosts on the network, set `allow_non_loopback_bind = true` on \
                 the port-forward configuration.",
                host
            ))
        }
    }

    /// Bind once and retain that exact listener. Port zero asks the OS to
    /// allocate an available port atomically, not probe one to rebind later.
    fn bind_forward_listener(
        config: &PortForwardConfig,
        kind: &str,
    ) -> Result<(TcpListener, PortForwardConfig, SocketAddr), String> {
        let bind_host = Self::resolve_forward_bind(config)?;
        // Tuple resolution supports bare IPv6 literals without constructing an
        // ambiguous `::1:port` string. Explicit ports fail normally; no fallback.
        let listener = TcpListener::bind((bind_host.as_str(), config.local_port))
            .map_err(|e| format!("Failed to bind {kind} port: {e}"))?;
        let bound_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to read bound {kind} address: {e}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to set non-blocking: {}", e))?;

        let mut bound_config = config.clone();
        bound_config.local_host = bind_host;
        bound_config.local_port = bound_addr.port();
        Ok((listener, bound_config, bound_addr))
    }

    async fn setup_local_port_forward(
        session: &mut SshSession,
        config: &PortForwardConfig,
        id: String,
    ) -> Result<PortForwardHandle, String> {
        let (listener, bound_config, bound_addr) = Self::bind_forward_listener(config, "local")?;

        let session_clone = session.session.clone();
        let channel_timeout = clamped_ssh_establishment_timeout(session.config.connect_timeout);
        let channel_open = Arc::clone(&session.channel_open);
        let config_clone = bound_config.clone();
        let id_clone = id.clone();

        let handle = tokio::spawn(async move {
            let listener = tokio::net::TcpListener::from_std(listener).map_err(
                |e| -> Box<dyn std::error::Error + Send + Sync> {
                    format!("Failed to convert listener: {}", e).into()
                },
            )?;

            log::info!(
                "Local port forward started on {} -> {}:{}",
                bound_addr,
                config_clone.remote_host,
                config_clone.remote_port
            );

            // Own accepted connections: stopping a forward must cancel their
            // relay futures/workers too, not leave detached native readers.
            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                  accepted = listener.accept() => match accepted {
                    Ok((local_stream, peer_addr)) => {
                        log::debug!("Accepted local connection from {}", peer_addr);

                        let session = session_clone.clone();
                        let channel_open = Arc::clone(&channel_open);
                        let remote_host = config_clone.remote_host.clone();
                        let remote_port = config_clone.remote_port;
                        let id = id_clone.clone();

                        connections.spawn(async move {
                            if let Err(e) = Self::handle_local_forward_connection(
                                local_stream,
                                session,
                                channel_open,
                                &remote_host,
                                remote_port,
                                channel_timeout,
                            )
                            .await
                            {
                                log::error!("[{}] Local forward connection error: {}", id, e);
                            }
                        });
                    }
                    Err(e) => {
                        log::error!("Failed to accept connection: {}", e);
                    }
                  },
                  Some(result) = connections.join_next(), if !connections.is_empty() => {
                    if let Err(error) = result {
                        log::debug!("Local forward worker ended: {error}");
                    }
                  }
                }
            }
        });

        Ok(PortForwardHandle {
            id: id.clone(),
            config: bound_config,
            handle,
        })
    }

    async fn handle_local_forward_connection(
        local_stream: tokio::net::TcpStream,
        session: Session,
        channel_open: Arc<ChannelOpenGate>,
        remote_host: &str,
        remote_port: u16,
        channel_timeout: Duration,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut local_stream = local_stream.into_std()?;
        local_stream.set_nonblocking(true)?;
        local_stream.set_nodelay(true)?;
        let owner = RelayOwner::new();
        let cancelled = Arc::clone(&owner.0);
        let remote_host = remote_host.to_owned();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            // A tunnel-only connection never starts a shell (which otherwise
            // switches the session to nonblocking). Blocking reads here would
            // wait for a server response before forwarding its client request.
            let deadline = Instant::now() + channel_timeout;
            let channel = channel_open.open(&cancelled, deadline, || {
                session.set_blocking(false);
                match session.channel_direct_tcpip(&remote_host, remote_port, None) {
                    Ok(channel) => Ok(Some(channel)),
                    Err(error) if error.code() == SshErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                        Ok(None)
                    }
                    Err(error) => Err(format!("Failed to create forwarding channel: {error}")),
                }
            })?;
            let mut channel = ForwardChannel {
                channel,
                session,
                gate: channel_open,
            };
            let result = relay_nonblocking(&mut local_stream, &mut channel, &cancelled);
            // A cancelled/closed relay must not block waiting for its peer to
            // acknowledge channel closure, nor flush/discard received bytes.
            channel.close();
            result.map_err(|error| format!("SSH forwarding relay failed: {error}"))
        })
        .await??;
        Ok(())
    }

    async fn setup_remote_port_forward(
        session: &mut SshSession,
        config: &PortForwardConfig,
        id: String,
    ) -> Result<PortForwardHandle, String> {
        let operation = session.channel_open.operation()?;
        let (listener, actual_port) = operation
            .native_open(|| {
                session.session.channel_forward_listen(
                    config.remote_port,
                    Some(&config.remote_host),
                    None,
                )
            })
            .map_err(|e| format!("Failed to setup remote port forward: {}", e))?;

        let config_clone = config.clone();
        let id_clone = id.clone();

        let bound_port = if actual_port > 0 {
            actual_port
        } else {
            config.remote_port
        };
        if actual_port > 0 && actual_port != config.remote_port {
            log::info!(
                "Remote port forward bound to {} (requested {})",
                actual_port,
                config.remote_port
            );
        }

        let handle = tokio::spawn(async move {
            log::info!(
                "Remote port forward listening on {}:{} -> {}:{}",
                config_clone.remote_host,
                bound_port,
                config_clone.local_host,
                config_clone.local_port
            );

            let listener = std::sync::Arc::new(std::sync::Mutex::new(listener));

            loop {
                let channel = match tokio::task::spawn_blocking({
                    let listener = listener.clone();
                    move || {
                        let mut listener =
                            listener.lock().map_err(|e| format!("Lock error: {}", e))?;
                        listener
                            .accept()
                            .map_err(|e| format!("Accept error: {}", e))
                    }
                })
                .await
                {
                    Ok(Ok(channel)) => channel,
                    Ok(Err(e)) => {
                        log::debug!("[{}] Forward accept error: {}", id_clone, e);
                        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                        continue;
                    }
                    Err(e) => {
                        log::error!("[{}] Task error: {}", id_clone, e);
                        break Err(format!("Task join error: {}", e).into());
                    }
                };

                log::debug!("[{}] Accepted remote forward connection", id_clone);

                let local_host = config_clone.local_host.clone();
                let local_port = config_clone.local_port;
                let id = id_clone.clone();

                tokio::spawn(async move {
                    if let Err(e) =
                        Self::handle_remote_forward_connection(channel, &local_host, local_port)
                            .await
                    {
                        log::error!("[{}] Remote forward connection error: {}", id, e);
                    }
                });
            }
        });

        Ok(PortForwardHandle {
            id: id.clone(),
            config: config.clone(),
            handle,
        })
    }

    async fn handle_remote_forward_connection(
        mut channel: ssh2::Channel,
        local_host: &str,
        local_port: u16,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let local_stream = tokio::net::TcpStream::connect(format!("{}:{}", local_host, local_port))
            .await
            .map_err(|e| format!("Failed to connect to local target: {}", e))?;

        let (mut local_read, mut local_write) = local_stream.into_split();

        let (tx_to_local, mut rx_to_local) = mpsc::channel::<Vec<u8>>(RELAY_CHANNEL_CAPACITY);
        let (tx_to_remote, mut rx_to_remote) = mpsc::channel::<Vec<u8>>(RELAY_CHANNEL_CAPACITY);

        let ssh_thread = std::thread::spawn(move || {
            let mut buf = [0u8; 32768];

            loop {
                let mut progressed = false;

                while let Ok(data) = rx_to_remote.try_recv() {
                    progressed = true;
                    if let Err(e) = channel.write_all(&data) {
                        log::debug!("Remote forward SSH write error: {}", e);
                        return;
                    }
                    let _ = channel.flush();
                }

                match channel.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        progressed = true;
                        // blocking_send applies backpressure: if the local writer is
                        // behind, this parks the relay thread (which stops draining the
                        // SSH channel and closes the TCP window) rather than buffering
                        // unboundedly.
                        if tx_to_local.blocking_send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(e) if e.kind() == ErrorKind::TimedOut => {}
                    Err(_) => break,
                }

                if channel.eof() {
                    break;
                }

                // Only idle-sleep when neither direction moved data this pass; under
                // active load we loop immediately so the poll adds no latency.
                if !progressed {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }

            let _ = channel.close();
            let _ = channel.wait_close();
        });

        let local_to_remote = tokio::spawn(async move {
            let mut buf = [0u8; 32768];
            loop {
                match local_read.read(&mut buf).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if tx_to_remote.send(buf[..n].to_vec()).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let remote_to_local = tokio::spawn(async move {
            while let Some(data) = rx_to_local.recv().await {
                if local_write.write_all(&data).await.is_err() {
                    break;
                }
            }
        });

        tokio::select! {
            _ = local_to_remote => {}
            _ = remote_to_local => {}
        }

        let _ = tokio::task::spawn_blocking(move || {
            let _ = ssh_thread.join();
        })
        .await;

        Ok(())
    }

    async fn setup_dynamic_port_forward(
        session: &mut SshSession,
        config: &PortForwardConfig,
        id: String,
    ) -> Result<PortForwardHandle, String> {
        let (listener, bound_config, bound_addr) = Self::bind_forward_listener(config, "SOCKS")?;

        let session_clone = session.session.clone();
        let channel_open = Arc::clone(&session.channel_open);
        let channel_timeout = clamped_ssh_establishment_timeout(session.config.connect_timeout);
        let id_clone = id.clone();

        let handle = tokio::spawn(async move {
            let listener = tokio::net::TcpListener::from_std(listener).map_err(
                |e| -> Box<dyn std::error::Error + Send + Sync> {
                    format!("Failed to convert listener: {}", e).into()
                },
            )?;

            log::info!("SOCKS5 proxy started on {}", bound_addr);

            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                  accepted = listener.accept() => match accepted {
                    Ok((client_stream, peer_addr)) => {
                        log::debug!("[{}] SOCKS5 client connected from {}", id_clone, peer_addr);

                        let session = session_clone.clone();
                        let channel_open = Arc::clone(&channel_open);
                        let id = id_clone.clone();

                        connections.spawn(async move {
                            if let Err(e) =
                                Self::handle_socks5_connection(client_stream, session, channel_open, channel_timeout).await
                            {
                                log::debug!("[{}] SOCKS5 connection error: {}", id, e);
                            }
                        });
                    }
                    Err(e) => {
                        log::error!("SOCKS5 accept error: {}", e);
                    }
                  },
                  Some(_) = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        });

        Ok(PortForwardHandle {
            id: id.clone(),
            config: bound_config,
            handle,
        })
    }

    async fn handle_socks5_connection(
        mut client_stream: tokio::net::TcpStream,
        session: Session,
        channel_open: Arc<ChannelOpenGate>,
        channel_timeout: Duration,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut buf = [0u8; 258];
        let n = client_stream.read(&mut buf).await?;

        if n < 2 || buf[0] != 0x05 {
            return Err("Invalid SOCKS version".into());
        }

        let n_methods = buf[1] as usize;
        if n < 2 + n_methods {
            return Err("Invalid SOCKS auth methods".into());
        }

        let methods = &buf[2..2 + n_methods];
        if !methods.contains(&0x00) {
            client_stream.write_all(&[0x05, 0xFF]).await?;
            return Err("No acceptable auth method".into());
        }

        client_stream.write_all(&[0x05, 0x00]).await?;

        let n = client_stream.read(&mut buf).await?;
        if n < 4 {
            return Err("Invalid SOCKS request".into());
        }

        if buf[0] != 0x05 {
            return Err("Invalid SOCKS version in request".into());
        }

        let cmd = buf[1];
        let atype = buf[3];

        if cmd != 0x01 {
            client_stream
                .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await?;
            return Err(format!("Unsupported SOCKS command: {}", cmd).into());
        }

        let (target_host, target_port, _addr_end) = match atype {
            0x01 => {
                if n < 10 {
                    return Err("Invalid IPv4 address length".into());
                }
                let addr = format!("{}.{}.{}.{}", buf[4], buf[5], buf[6], buf[7]);
                let port = u16::from_be_bytes([buf[8], buf[9]]);
                (addr, port, 10)
            }
            0x03 => {
                let domain_len = buf[4] as usize;
                if n < 5 + domain_len + 2 {
                    return Err("Invalid domain name length".into());
                }
                let domain = String::from_utf8_lossy(&buf[5..5 + domain_len]).to_string();
                let port = u16::from_be_bytes([buf[5 + domain_len], buf[6 + domain_len]]);
                (domain, port, 7 + domain_len)
            }
            0x04 => {
                if n < 22 {
                    return Err("Invalid IPv6 address length".into());
                }
                let addr = format!(
                    "{:x}:{:x}:{:x}:{:x}:{:x}:{:x}:{:x}:{:x}",
                    u16::from_be_bytes([buf[4], buf[5]]),
                    u16::from_be_bytes([buf[6], buf[7]]),
                    u16::from_be_bytes([buf[8], buf[9]]),
                    u16::from_be_bytes([buf[10], buf[11]]),
                    u16::from_be_bytes([buf[12], buf[13]]),
                    u16::from_be_bytes([buf[14], buf[15]]),
                    u16::from_be_bytes([buf[16], buf[17]]),
                    u16::from_be_bytes([buf[18], buf[19]])
                );
                let port = u16::from_be_bytes([buf[20], buf[21]]);
                (addr, port, 22)
            }
            _ => {
                client_stream
                    .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await?;
                return Err(format!("Unsupported address type: {}", atype).into());
            }
        };

        log::debug!("SOCKS5 CONNECT to {}:{}", target_host, target_port);

        let owner = RelayOwner::new();
        let cancelled = Arc::clone(&owner.0);
        let channel = match tokio::task::spawn_blocking({
            let session = session.clone();
            let host = target_host.clone();
            let gate = Arc::clone(&channel_open);
            move || {
                gate.open(&cancelled, Instant::now() + channel_timeout, || {
                    session.set_blocking(false);
                    match session.channel_direct_tcpip(&host, target_port, None) {
                        Ok(channel) => Ok(Some(channel)),
                        Err(error)
                            if error.code() == SshErrorCode::Session(LIBSSH2_ERROR_EAGAIN) =>
                        {
                            Ok(None)
                        }
                        Err(error) => Err(format!(
                            "Failed to create SOCKS forwarding channel: {error}"
                        )),
                    }
                })
            }
        })
        .await?
        {
            Ok(ch) => ch,
            Err(e) => {
                client_stream
                    .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await?;
                return Err(format!("Failed to connect via SSH: {}", e).into());
            }
        };

        let response = [0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
        client_stream.write_all(&response).await?;

        Self::forward_socks5_traffic(
            client_stream,
            ForwardChannel {
                channel,
                session,
                gate: channel_open,
            },
            &owner,
        )
        .await
    }

    async fn forward_socks5_traffic(
        client_stream: tokio::net::TcpStream,
        mut channel: ForwardChannel,
        owner: &RelayOwner,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut client = client_stream.into_std()?;
        client.set_nonblocking(true)?;
        client.set_nodelay(true)?;
        let cancelled = Arc::clone(&owner.0);
        tokio::task::spawn_blocking(move || {
            let result = relay_nonblocking(&mut client, &mut channel, &cancelled);
            channel.close();
            result
        })
        .await??;
        Ok(())
    }

    pub async fn list_directory(
        &mut self,
        session_id: &str,
        path: &str,
    ) -> Result<Vec<SftpDirEntry>, String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        let operation = session.channel_open.operation()?;

        session.last_activity = Utc::now();

        let sftp = operation
            .native_open(|| session.session.sftp())
            .map_err(|e| format!("Failed to create SFTP session: {}", e))?;

        let entries = sftp
            .readdir(Path::new(path))
            .map_err(|e| format!("Failed to read directory: {}", e))?;

        Ok(entries
            .into_iter()
            .map(|(path, stat)| SftpDirEntry {
                path: path.to_string_lossy().to_string(),
                file_type: if stat.is_dir() { "directory" } else { "file" }.to_string(),
                size: stat.size.unwrap_or(0),
                modified: stat.mtime.unwrap_or(0),
            })
            .collect())
    }

    pub async fn upload_file(
        &mut self,
        session_id: &str,
        local_path: &str,
        remote_path: &str,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        let operation = session.channel_open.operation()?;

        session.last_activity = Utc::now();

        let sftp = operation
            .native_open(|| session.session.sftp())
            .map_err(|e| format!("Failed to create SFTP session: {}", e))?;

        let mut local_file = std::fs::File::open(local_path)
            .map_err(|e| format!("Failed to open local file: {}", e))?;

        let mut remote_file = sftp
            .create(Path::new(remote_path))
            .map_err(|e| format!("Failed to create remote file: {}", e))?;

        std::io::copy(&mut local_file, &mut remote_file)
            .map_err(|e| format!("Failed to copy file: {}", e))?;

        Ok(())
    }

    pub async fn download_file(
        &mut self,
        session_id: &str,
        remote_path: &str,
        local_path: &str,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        let operation = session.channel_open.operation()?;

        session.last_activity = Utc::now();

        let sftp = operation
            .native_open(|| session.session.sftp())
            .map_err(|e| format!("Failed to create SFTP session: {}", e))?;

        let mut remote_file = sftp
            .open(Path::new(remote_path))
            .map_err(|e| format!("Failed to open remote file: {}", e))?;

        let mut local_file = std::fs::File::create(local_path)
            .map_err(|e| format!("Failed to create local file: {}", e))?;

        std::io::copy(&mut remote_file, &mut local_file)
            .map_err(|e| format!("Failed to copy file: {}", e))?;

        Ok(())
    }

    pub async fn get_session_info(&self, session_id: &str) -> Result<SshSessionInfo, String> {
        let session = self.sessions.get(session_id).ok_or("Session not found")?;

        Ok(SshSessionInfo {
            id: session.id.clone(),
            config: session.config.clone(),
            connected_at: session.connected_at,
            last_activity: session.last_activity,
            is_alive: self.is_session_alive(session_id),
        })
    }

    pub fn route_health(
        &self,
        session_id: &str,
    ) -> Result<sorng_core::route_health::RouteHealthSnapshot, String> {
        let session = self
            .sessions
            .get(session_id)
            .ok_or("SSH route actor is unavailable")?;
        Ok(super::route_health::snapshot(
            session,
            self.is_session_alive(session_id),
        ))
    }

    pub async fn list_sessions(&self) -> Vec<SshSessionInfo> {
        self.sessions
            .values()
            .map(|session| SshSessionInfo {
                id: session.id.clone(),
                config: session.config.clone(),
                connected_at: session.connected_at,
                last_activity: session.last_activity,
                is_alive: self.is_session_alive(&session.id),
            })
            .collect()
    }

    // ── Mixed-chain helpers exposed to commands layer ───────────────────

    /// Validate a mixed chain config and return per-hop info.
    pub fn validate_mixed_chain(chain: &MixedChainConfig) -> Result<MixedChainStatus, String> {
        if chain.hops.is_empty() {
            return Err("Mixed chain has no hops".to_string());
        }

        let mut ssh_jump_count = 0usize;
        let mut proxy_count = 0usize;
        let mut hops = Vec::with_capacity(chain.hops.len());

        for (i, hop) in chain.hops.iter().enumerate() {
            let (hop_type, host, port) = match hop {
                ChainHop::SshJump(j) => {
                    ssh_jump_count += 1;
                    ("ssh_jump".to_string(), j.host.clone(), j.port)
                }
                ChainHop::Proxy(p) => {
                    proxy_count += 1;
                    (
                        format!("{:?}", p.proxy_type).to_lowercase(),
                        p.host.clone(),
                        p.port,
                    )
                }
            };
            hops.push(ChainHopInfo {
                index: i,
                label: hop.label(),
                hop_type,
                host,
                port,
            });
        }

        Ok(MixedChainStatus {
            total_hops: chain.hops.len(),
            ssh_jump_count,
            proxy_count,
            hops,
        })
    }

    /// Build a MixedChainConfig from the legacy `jump_hosts` field.
    pub fn jump_hosts_to_mixed_chain(jump_hosts: &[JumpHostConfig]) -> MixedChainConfig {
        MixedChainConfig {
            hops: jump_hosts.iter().cloned().map(ChainHop::SshJump).collect(),
            hop_timeout_ms: 10000,
        }
    }

    /// Build a MixedChainConfig from the legacy `proxy_chain` field.
    pub fn proxy_chain_to_mixed_chain(proxy_chain: &ProxyChainConfig) -> MixedChainConfig {
        MixedChainConfig {
            hops: proxy_chain
                .proxies
                .iter()
                .cloned()
                .map(ChainHop::Proxy)
                .collect(),
            hop_timeout_ms: proxy_chain.hop_timeout_ms,
        }
    }

    // Advanced SSH features

    /// Execute a script on the remote server by writing it to a temp file,
    /// making it executable, running it, capturing stdout/stderr/exit-code,
    /// and cleaning up.
    pub(crate) fn prepare_script_execution(
        &mut self,
        session_id: &str,
        script: &str,
        interpreter: Option<&str>,
    ) -> Result<ScriptExecutionJob, String> {
        let operation = self
            .sessions
            .get(session_id)
            .ok_or("Session not found")?
            .channel_open
            .operation()?;
        let shell_pause = ShellIoPause(self.pause_shell_io(session_id));
        let native_io = self
            .shells
            .get(session_id)
            .map(|shell| Arc::clone(&shell.native_io))
            .unwrap_or_default();
        let entry = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        entry.last_activity = Utc::now();
        Ok(ScriptExecutionJob {
            session: entry.session.clone(),
            operation,
            shell_pause,
            native_io,
            script: script.to_owned(),
            interpreter: interpreter.unwrap_or("bash").to_owned(),
            remote_path: format!(
                "/tmp/.sorng_script_{}",
                &Uuid::new_v4().simple().to_string()[..16]
            ),
            deadline: Instant::now() + SCRIPT_EXECUTION_TIMEOUT,
        })
    }

    pub async fn execute_script(
        &mut self,
        session_id: &str,
        script: &str,
        interpreter: Option<&str>,
    ) -> Result<super::types::ScriptExecutionResult, String> {
        self.prepare_script_execution(session_id, script, interpreter)?
            .run()
    }

    /// Streaming variant of [`SshService::execute_script`]. Uploads and starts
    /// the script under the service lock, then returns the execution id while
    /// a worker thread streams `ssh-script-output` chunks and finally one
    /// `ssh-script-finished` event. See the module notes above
    /// `SCRIPT_STREAM_CHUNK_BYTES` for the threading invariant.
    pub fn execute_script_stream(
        &mut self,
        session_id: &str,
        script: &str,
        interpreter: Option<&str>,
        execution_id: Option<String>,
    ) -> Result<String, String> {
        let emitter = self
            .event_emitter
            .clone()
            .ok_or_else(|| "No event emitter configured".to_string())?;
        let execution_id = validate_script_execution_id(execution_id)?;
        let interpreter = interpreter.unwrap_or("bash");
        let script_id = Uuid::new_v4().to_string().replace('-', "");
        let mut remote_path = format!("/tmp/.sorng_script_{}", &script_id[..16]);

        if !self.sessions.contains_key(session_id) {
            return Err("Session not found".to_string());
        }
        let session_operation = self
            .sessions
            .get(session_id)
            .ok_or("Session not found")?
            .channel_open
            .operation()?;

        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut executions = self
                .script_executions
                .lock()
                .map_err(|_| "Script execution registry is poisoned".to_string())?;
            if executions.contains_key(&execution_id) {
                return Err("A script execution with this id is already running".to_string());
            }
            executions.insert(execution_id.clone(), Arc::clone(&cancelled));
        }

        let shell_pause = ShellIoPause(self.pause_shell_io(session_id));
        let registry = Arc::clone(&self.script_executions);
        let started = Instant::now();

        let prepared = (|| -> Result<(ssh2::Channel, Session, bool), String> {
            let session_entry = self
                .sessions
                .get_mut(session_id)
                .ok_or("Session not found")?;
            session_entry.last_activity = chrono::Utc::now();
            let session = session_entry.session.clone();
            let was_blocking = session.is_blocking();
            session.set_blocking(true);

            let setup = (|| -> Result<ssh2::Channel, String> {
                remote_path = upload_script_via_scp(
                    &session,
                    &session_operation,
                    &remote_path,
                    script,
                    interpreter,
                    started + SCRIPT_EXECUTION_TIMEOUT,
                )?;
                let exec_command = wrap_script_invocation_with_exit_sentinel(
                    &build_script_invocation(&remote_path, interpreter),
                );
                let mut exec_ch = session_operation
                    .native_open(|| session.channel_session())
                    .map_err(|e| format!("Failed to create exec channel: {}", e))?;
                session.set_timeout(SCRIPT_EXECUTION_TIMEOUT.as_millis() as u32);
                exec_ch
                    .exec(&exec_command)
                    .map_err(|e| format!("Failed to execute script: {}", e))?;
                let _ = exec_ch.send_eof();
                Ok(exec_ch)
            })();

            match setup {
                Ok(exec_ch) => {
                    // Non-blocking reads for the concurrent stdout/stderr drain.
                    session.set_blocking(false);
                    Ok((exec_ch, session, was_blocking))
                }
                Err(error) => {
                    remove_remote_script(&session, &session_operation, &remote_path);
                    if !was_blocking {
                        session.set_blocking(false);
                    }
                    session.set_timeout(0);
                    Err(error)
                }
            }
        })();

        let (exec_ch, session, was_blocking) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => {
                registry_remove(&registry, &execution_id);
                drop(shell_pause);
                return Err(error);
            }
        };

        let deadline = started + SCRIPT_EXECUTION_TIMEOUT;
        let worker_execution_id = execution_id.clone();
        let worker_session_id = session_id.to_string();
        let worker_emitter = emitter.clone();
        let worker_registry = Arc::clone(&registry);
        let spawn_result = std::thread::Builder::new()
            .name(format!("ssh-script-{}", &script_id[..8]))
            .spawn(move || {
                let operation = session_operation;
                let mut guard = ScriptWorkerGuard {
                    registry: worker_registry,
                    execution_id: worker_execution_id.clone(),
                    session_id: worker_session_id.clone(),
                    emitter: worker_emitter.clone(),
                    shell_pause,
                    started,
                    finished: None,
                };
                let mut exec_ch = exec_ch;
                let sink = ScriptEventSink::new(
                    worker_emitter,
                    worker_execution_id.clone(),
                    worker_session_id.clone(),
                );

                let outcome = stream_script_output_bounded(
                    exec_ch.stream(0),
                    exec_ch.stderr(),
                    SCRIPT_OUTPUT_LIMIT_BYTES,
                    deadline,
                    cancelled,
                    &sink,
                );
                session.set_blocking(true);

                if outcome.error.is_some() || Instant::now() >= deadline {
                    session.set_timeout(SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS);
                    let _ = exec_ch.close();
                    let _ = exec_ch.wait_close();
                } else {
                    let remaining_ms = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .clamp(1, u32::MAX as u128) as u32;
                    session.set_timeout(remaining_ms);
                    if exec_ch.wait_close().is_err() {
                        let _ = exec_ch.close();
                        session.set_timeout(SCRIPT_CHANNEL_CLEANUP_TIMEOUT_MS);
                        let _ = exec_ch.wait_close();
                    }
                }
                let raw_exit = exec_ch.exit_status().unwrap_or(-1);
                drop(exec_ch);

                remove_remote_script(&session, &operation, &remote_path);
                if !was_blocking {
                    session.set_blocking(false);
                }
                session.set_timeout(0);

                let exit_code = match outcome.error {
                    None => Some(outcome.sentinel_exit_code.unwrap_or(raw_exit)),
                    Some(_) => None,
                };
                guard.finished = Some(ScriptExecutionFinished {
                    execution_id: worker_execution_id,
                    session_id: worker_session_id,
                    exit_code,
                    stdout_bytes: outcome.stdout_bytes,
                    stderr_bytes: outcome.stderr_bytes,
                    truncated: outcome.error == Some(ScriptOutputReadError::OutputLimitExceeded),
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: outcome.error.map(|error| error.user_message().to_string()),
                });
                // `guard` drops here: deregister, resume shell IO, emit finished.
            });

        match spawn_result {
            Ok(_) => Ok(execution_id),
            Err(error) => {
                // The closure was never run: dropping it resumes shell IO via
                // `ShellIoPause` and frees the channel; the remote temp file is
                // left for the next successful run's cleanup pattern
                // (`/tmp/.sorng_script_*`, best effort).
                registry_remove(&registry, &execution_id);
                Err(format!("Failed to spawn SSH script worker: {error}"))
            }
        }
    }

    /// Requests cancellation of an in-flight streamed script execution.
    /// Returns `false` when no such execution is running (already finished or
    /// unknown); the worker still emits its `ssh-script-finished` event.
    pub fn cancel_script_execution(&self, execution_id: &str) -> bool {
        let executions = match self.script_executions.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        match executions.get(execution_id) {
            Some(flag) => {
                flag.store(true, Ordering::Release);
                true
            }
            None => false,
        }
    }

    pub async fn transfer_file_scp(
        &mut self,
        session_id: &str,
        local_path: &str,
        remote_path: &str,
        direction: TransferDirection,
    ) -> Result<(), String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or("Session not found")?;
        let operation = session.channel_open.operation()?;

        session.last_activity = Utc::now();

        match direction {
            TransferDirection::Upload => {
                let _scp_command = format!("scp -t {}", remote_path);
                let file_size = std::fs::metadata(local_path)
                    .map_err(|e| format!("Failed to get file metadata: {}", e))?
                    .len() as u64;
                let mut channel = operation
                    .native_open(|| {
                        session
                            .session
                            .scp_send(Path::new(remote_path), 0o644, file_size, None)
                    })
                    .map_err(|e| format!("Failed to initiate SCP upload: {}", e))?;

                let content = std::fs::read(local_path)
                    .map_err(|e| format!("Failed to read local file: {}", e))?;

                channel
                    .write_all(&content)
                    .map_err(|e| format!("Failed to write file content: {}", e))?;

                channel
                    .send_eof()
                    .map_err(|e| format!("Failed to send EOF: {}", e))?;

                channel
                    .wait_eof()
                    .map_err(|e| format!("Failed to wait for EOF: {}", e))?;

                channel
                    .close()
                    .map_err(|e| format!("Failed to close channel: {}", e))?;

                channel
                    .wait_close()
                    .map_err(|e| format!("Failed to wait for close: {}", e))?;
            }
            TransferDirection::Download => {
                let (mut channel, stat) = operation
                    .native_open(|| session.session.scp_recv(Path::new(remote_path)))
                    .map_err(|e| format!("Failed to initiate SCP download: {}", e))?;

                let file_size = stat.size();
                let mut content = Vec::with_capacity(file_size as usize);

                std::io::copy(&mut channel, &mut content)
                    .map_err(|e| format!("Failed to read file content: {}", e))?;

                std::fs::write(local_path, content)
                    .map_err(|e| format!("Failed to write local file: {}", e))?;
            }
        }

        Ok(())
    }

    pub async fn monitor_process(
        &mut self,
        session_id: &str,
        process_name: &str,
    ) -> Result<Vec<ProcessInfo>, String> {
        let command = format!(
            "ps aux | grep {} | grep -v grep",
            shell_escape::escape(process_name.into())
        );
        let output = self.execute_command(session_id, command, None).await?;

        let mut processes = Vec::new();
        for line in output.lines().skip(1) {
            if let Ok(process) = self.parse_process_line(line) {
                processes.push(process);
            }
        }

        Ok(processes)
    }

    fn parse_process_line(&self, line: &str) -> Result<ProcessInfo, String> {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 11 {
            return Err("Invalid process line format".to_string());
        }

        Ok(ProcessInfo {
            user: parts[0].to_string(),
            pid: parts[1].parse().map_err(|_| "Invalid PID")?,
            cpu_percent: parts[2].parse().unwrap_or(0.0),
            mem_percent: parts[3].parse().unwrap_or(0.0),
            command: parts[10..].join(" "),
        })
    }

    pub async fn get_system_info(&mut self, session_id: &str) -> Result<SystemInfo, String> {
        let uname_output = self
            .execute_command(session_id, "uname -a".to_string(), None)
            .await?;
        let cpu_info = self
            .execute_command(session_id, "cat /proc/cpuinfo | head -5".to_string(), None)
            .await?;
        let mem_info = self
            .execute_command(session_id, "free -h".to_string(), None)
            .await?;
        let disk_info = self
            .execute_command(session_id, "df -h".to_string(), None)
            .await?;

        Ok(SystemInfo {
            uname: uname_output.trim().to_string(),
            cpu_info: cpu_info.trim().to_string(),
            memory_info: mem_info.trim().to_string(),
            disk_info: disk_info.trim().to_string(),
        })
    }

    // ===============================
    // Compression Support
    // ===============================

    /// Apply the full compression configuration to an `ssh2::Session` before
    /// handshake.  This sets `set_compress`, negotiates algorithms via
    /// `MethodType::CompCs` / `CompSc`, and validates the compression level.
    fn apply_compression_config(
        &self,
        sess: &mut Session,
        config: &SshConnectionConfig,
    ) -> Result<(), String> {
        let comp = &config.compression_config;

        // If the new config is explicitly disabled and the legacy flag is also off, bail out.
        if !comp.enabled && !config.compression {
            // Make sure no compression algorithm is offered except "none".
            sess.method_pref(MethodType::CompCs, "none")
                .map_err(|e| format!("Failed to disable C→S compression: {e}"))?;
            sess.method_pref(MethodType::CompSc, "none")
                .map_err(|e| format!("Failed to disable S→C compression: {e}"))?;
            return Ok(());
        }

        // Enable the underlying libssh2 compression flag.
        sess.set_compress(true);

        // Determine per-direction algorithm preference strings.
        let cs_pref = comp
            .client_to_server
            .as_ref()
            .map(|d| d.algorithm.to_method_pref().to_string())
            .unwrap_or_else(|| comp.algorithm.to_method_pref().to_string());

        let sc_pref = comp
            .server_to_client
            .as_ref()
            .map(|d| d.algorithm.to_method_pref().to_string())
            .unwrap_or_else(|| comp.algorithm.to_method_pref().to_string());

        sess.method_pref(MethodType::CompCs, &cs_pref)
            .map_err(|e| format!("Failed to set C→S compression algorithm preference: {e}"))?;
        sess.method_pref(MethodType::CompSc, &sc_pref)
            .map_err(|e| format!("Failed to set S→C compression algorithm preference: {e}"))?;

        Ok(())
    }

    /// After handshake, inspect negotiated compression methods and populate the
    /// initial compression stats on the session.
    fn populate_compression_stats(session: &mut SshSession) {
        let comp = &session.config.compression_config;
        if !comp.enabled && !session.config.compression {
            return;
        }

        let cs_algo = session
            .session
            .methods(MethodType::CompCs)
            .map(|s| s.to_string())
            .unwrap_or_else(|| "none".to_string());
        let sc_algo = session
            .session
            .methods(MethodType::CompSc)
            .map(|s| s.to_string())
            .unwrap_or_else(|| "none".to_string());

        let active = cs_algo != "none" || sc_algo != "none";

        session.compression_stats = SshCompressionStats {
            negotiated_cs_algorithm: cs_algo,
            negotiated_sc_algorithm: sc_algo,
            compression_active: active,
            ..Default::default()
        };
    }

    /// Retrieve compression information for a live session.
    pub fn get_compression_info(&self, session_id: &str) -> Result<SshCompressionInfo, String> {
        let session = self
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("Session not found: {session_id}"))?;

        Ok(SshCompressionInfo {
            session_id: session_id.to_string(),
            config: session.config.compression_config.clone(),
            stats: session.compression_stats.clone(),
            negotiated_cs_algorithm: session.compression_stats.negotiated_cs_algorithm.clone(),
            negotiated_sc_algorithm: session.compression_stats.negotiated_sc_algorithm.clone(),
        })
    }

    /// Update the compression config stored on a live session.
    ///
    /// Note: SSH compression algorithms are negotiated at handshake time and
    /// cannot be changed mid-session at the transport level.  This method
    /// updates the stored config for informational / UI purposes and adjusts
    /// adaptive-compression parameters that do not require re-negotiation.
    pub fn update_compression_config(
        &mut self,
        session_id: &str,
        new_config: SshCompressionConfig,
    ) -> Result<SshCompressionInfo, String> {
        let current = self
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("Session not found: {session_id}"))?;

        if !current.config.compression_config.allow_runtime_update {
            return Err("Runtime compression updates are not allowed for this session".to_string());
        }

        let mut next_config = current.config.clone();
        // Update only the mutable parts (adaptive settings, tracking, etc.)
        next_config.compression_config.adaptive = new_config.adaptive;
        next_config.compression_config.track_statistics = new_config.track_statistics;
        next_config.compression_config.compress_sftp = new_config.compress_sftp;

        let retained_bytes =
            retained_ssh_config_bytes(&next_config).map_err(|error| error.to_string())?;
        let limit = self.connection_admission.limits.max_config_bytes;
        if retained_bytes > limit {
            return Err(SshConnectionAdmissionError::ConfigTooLarge {
                bytes: retained_bytes,
                limit,
            }
            .to_string());
        }

        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("Session not found: {session_id}"))?;
        session.config = next_config;

        Ok(SshCompressionInfo {
            session_id: session_id.to_string(),
            config: session.config.compression_config.clone(),
            stats: session.compression_stats.clone(),
            negotiated_cs_algorithm: session.compression_stats.negotiated_cs_algorithm.clone(),
            negotiated_sc_algorithm: session.compression_stats.negotiated_sc_algorithm.clone(),
        })
    }

    /// Reset the compression statistics counters for a session.
    pub fn reset_compression_stats(&mut self, session_id: &str) -> Result<(), String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("Session not found: {session_id}"))?;

        let old = &session.compression_stats;
        session.compression_stats = SshCompressionStats {
            negotiated_cs_algorithm: old.negotiated_cs_algorithm.clone(),
            negotiated_sc_algorithm: old.negotiated_sc_algorithm.clone(),
            compression_active: old.compression_active,
            ..Default::default()
        };
        Ok(())
    }

    /// Return a list of compression algorithms supported by the linked libssh2.
    pub fn list_supported_compression_algorithms() -> Vec<String> {
        vec![
            "none".to_string(),
            "zlib".to_string(),
            "zlib@openssh.com".to_string(),
        ]
    }

    /// Determine whether SFTP transfer data should be compressed based on the
    /// session's `SshCompressionConfig` and the file being transferred.
    pub fn should_compress_sftp_transfer(
        config: &SshCompressionConfig,
        file_name: Option<&str>,
    ) -> bool {
        if !config.enabled || !config.compress_sftp {
            return false;
        }

        // If adaptive compression is enabled, check against incompressible extensions.
        if config.adaptive.enabled {
            if let Some(name) = file_name {
                let lower = name.to_lowercase();
                for ext in &config.adaptive.incompressible_extensions {
                    if lower.ends_with(&format!(".{ext}")) {
                        return false;
                    }
                }
            }
        }

        true
    }

    /// Check whether a payload of the given size should be compressed based on
    /// the adaptive compression settings.
    pub fn should_compress_payload(config: &SshCompressionConfig, payload_size: u64) -> bool {
        if !config.enabled {
            return false;
        }
        if !config.adaptive.enabled {
            return true; // always compress when adaptive is off
        }
        payload_size >= config.adaptive.min_payload_bytes
    }
}

/// App-layer disconnect entry point. The shared service mutex is held only
/// long enough to detach the session's resources and create a cleanup plan;
/// all cancellation, native drops, completion waits, and joins run afterward.
#[doc(hidden)]
pub async fn disconnect_ssh_on_state(
    state: &SshServiceState,
    session_id: &str,
) -> Result<(), String> {
    disconnect_ssh_on_state_with_timeout(state, session_id, SHELL_STOP_TIMEOUT).await
}

async fn disconnect_ssh_on_state_with_timeout(
    state: &SshServiceState,
    session_id: &str,
    timeout: Duration,
) -> Result<(), String> {
    let plan = {
        let mut service = state.lock().await;
        service.detach_disconnect(session_id)?
    };
    plan.execute(timeout).await
}

/// App-layer connection entry point that keeps connection establishment
/// cancellable without holding the shared service lock.
///
/// This must remain public because the Tauri app compiles its command wrapper
/// in a separate crate and reaches this function through a public re-export.
#[doc(hidden)]
pub async fn connect_ssh_on_state(
    state: &SshServiceState,
    config: SshConnectionConfig,
) -> Result<String, String> {
    connect_ssh_on_state_observed(state, config, SshEstablishmentOrigin::Other).await
}

/// Diagnostic origin is assigned by trusted Rust call sites, never renderer fields.
#[doc(hidden)]
pub async fn connect_ssh_on_state_observed(
    state: &SshServiceState,
    config: SshConnectionConfig,
    origin: SshEstablishmentOrigin,
) -> Result<String, String> {
    connect_ssh_on_state_with_origin(
        state,
        config,
        origin,
        None,
        establish_ssh_in_blocking_worker,
    )
    .await
}

/// Executes only the exact command approved for this provisional actor.
#[doc(hidden)]
pub async fn connect_ssh_on_state_reviewed(
    state: &SshServiceState,
    config: SshConnectionConfig,
    review: super::proxy_command::ReviewedProxyCommand,
) -> Result<String, String> {
    connect_ssh_on_state_with_origin(
        state,
        config,
        SshEstablishmentOrigin::NativeBrowser,
        Some(review),
        establish_ssh_in_blocking_worker,
    )
    .await
}

/// Test an SSH path under the same process-wide admission and blocking-worker
/// contract as a retained connection, without holding the shared service lock.
pub async fn test_ssh_connection_on_state(
    state: &SshServiceState,
    config: SshConnectionConfig,
) -> Result<String, String> {
    let (connector, attempt) = {
        let service = state.lock().await;
        service.begin_connection_attempt(&config)?
    };
    run_admitted_ssh_connection_test(connector, attempt, config).await
}

async fn finish_timed_out_proxy_command_cleanup(
    session_id: String,
    admission_lease: Arc<SshSessionAdmissionLease>,
) {
    const CLEANUP_WAIT: Duration = Duration::from_millis(2_500);
    let deadline = tokio::time::Instant::now() + CLEANUP_WAIT;
    let cleanup_session_id = session_id.clone();
    let cleanup = tokio::task::spawn_blocking(move || {
        let _admission_lease = admission_lease;
        super::proxy_command::stop_proxy_command_and_wait(&cleanup_session_id)
    });
    let _ = tokio::time::timeout_at(deadline, cleanup).await;

    // The establishment worker may have won the cleanup race. In that case its
    // stop call owns the registry entry until native relay joins finish, so wait
    // for the same bounded cleanup instead of returning a typed timeout while a
    // visible helper entry is still retained.
    while tokio::time::Instant::now() < deadline {
        match super::proxy_command::get_proxy_command_status(&session_id) {
            Ok(None) | Err(_) => return,
            Ok(Some(_)) => tokio::time::sleep(Duration::from_millis(5)).await,
        }
    }
}

async fn run_admitted_ssh_connection_test(
    connector: SshService,
    mut attempt: SshConnectionAttempt,
    config: SshConnectionConfig,
) -> Result<String, String> {
    let session_id = attempt.session_id.clone();
    let cancellation = Arc::clone(&attempt.cancellation);
    let control = connector
        .establishment_control
        .as_ref()
        .cloned()
        .ok_or_else(|| "SSH connection test is missing establishment control".to_string())?;
    let worker_lease = attempt.take_worker_lease();
    let timeout_session_id = session_id.clone();
    let timeout_session_lease = Arc::clone(&attempt.session_lease);
    let runtime = tokio::runtime::Handle::current();
    let worker = tokio::task::spawn_blocking(move || {
        let mut worker_lease = worker_lease;
        let cleanup_key = worker_lease.cleanup_key.clone();
        let proxy_command_reservation = worker_lease._proxy_command_reservation.take();
        let result = runtime.block_on(connector.test_ssh_connection_inner(
            session_id,
            config,
            cleanup_key,
            proxy_command_reservation,
        ));
        drop(worker_lease);
        result
    });
    let result = tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err("SSH connection cancelled".to_string()),
        _ = control.overall_deadline_elapsed() => {
            control.trigger(ESTABLISHMENT_TIMED_OUT);
            finish_timed_out_proxy_command_cleanup(
                timeout_session_id,
                timeout_session_lease,
            ).await;
            Err(control.overall_timeout_error())
        },
        result = worker => result
            .map_err(|error| format!("SSH connection test worker failed: {error}"))?,
    };
    let (cancelled, session_lease) = attempt.finish();
    drop(session_lease);
    if cancelled {
        drop(result);
        return Err("SSH connection cancelled".to_string());
    }
    result
}

async fn establish_ssh_in_blocking_worker(
    mut connector: SshService,
    session_id: String,
    config: SshConnectionConfig,
    worker_lease: SshConnectionWorkerLease,
) -> Result<EstablishedSshConnection, String> {
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        // Both permits belong to the real native worker. Dropping the async
        // JoinHandle cannot release capacity while DNS, TCP, proxy, libssh2
        // handshake, host-key verification, or authentication is still alive.
        let mut worker_lease = worker_lease;
        let cleanup_key = worker_lease.cleanup_key.clone();
        let proxy_command_reservation = worker_lease._proxy_command_reservation.take();
        let result = runtime.block_on(connector.establish_ssh_connection(
            session_id,
            config,
            cleanup_key,
            proxy_command_reservation,
        ));
        drop(worker_lease);
        result
    })
    .await
    .map_err(|error| format!("SSH connection worker failed: {error}"))?
}

#[cfg(test)]
async fn connect_ssh_on_state_with<F, Fut>(
    state: &SshServiceState,
    config: SshConnectionConfig,
    establish: F,
) -> Result<String, String>
where
    F: FnOnce(SshService, String, SshConnectionConfig, SshConnectionWorkerLease) -> Fut,
    Fut: Future<Output = Result<EstablishedSshConnection, String>>,
{
    connect_ssh_on_state_with_origin(
        state,
        config,
        SshEstablishmentOrigin::Other,
        None,
        establish,
    )
    .await
}

async fn connect_ssh_on_state_with_origin<F, Fut>(
    state: &SshServiceState,
    config: SshConnectionConfig,
    origin: SshEstablishmentOrigin,
    review: Option<super::proxy_command::ReviewedProxyCommand>,
    establish: F,
) -> Result<String, String>
where
    F: FnOnce(SshService, String, SshConnectionConfig, SshConnectionWorkerLease) -> Fut,
    Fut: Future<Output = Result<EstablishedSshConnection, String>>,
{
    validate_vault_ssh_config(&config)?;
    let (connector, mut attempt) = {
        let service = state.lock().await;
        service.begin_connection_attempt(&config)?
    };
    let session_id = attempt.session_id.clone();
    let cancellation = attempt.cancellation.clone();
    let control = connector
        .establishment_control
        .as_ref()
        .cloned()
        .ok_or_else(|| "SSH connection attempt is missing establishment control".to_string())?;
    control
        .diagnostics
        .get_or_init(Default::default)
        .set_origin(origin);
    control
        .diagnostics
        .get_or_init(Default::default)
        .set_route(&config);
    let mut worker_lease = attempt.take_worker_lease();
    if let Some(review) = review {
        worker_lease
            ._proxy_command_reservation
            .as_mut()
            .ok_or_else(|| "ProxyCommand review has no execution reservation".to_string())?
            .install_review(review)?;
    }
    let timeout_session_id = session_id.clone();
    let timeout_session_lease = Arc::clone(&attempt.session_lease);

    let result = tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err("SSH connection cancelled".to_string()),
        _ = control.overall_deadline_elapsed() => {
            control.trigger(ESTABLISHMENT_TIMED_OUT);
            finish_timed_out_proxy_command_cleanup(
                timeout_session_id,
                timeout_session_lease,
            ).await;
            Err(control.overall_timeout_error())
        },
        result = establish(connector, session_id, config, worker_lease) => result,
    };

    // Keep the attempt registered until the service lock is reacquired. This
    // makes adoption atomic with a concurrent disconnect of the provisional id.
    let mut service = state.lock().await;
    let (cancelled, session_lease) = attempt.finish();
    if cancelled {
        drop(result);
        control
            .diagnostics
            .get_or_init(Default::default)
            .completed(false);
        return Err("SSH connection cancelled".to_string());
    }

    let adopted = result.and_then(|connection| service.adopt_connection(connection, session_lease));
    control
        .diagnostics
        .get_or_init(Default::default)
        .completed(adopted.is_ok());
    adopted
}

#[cfg(test)]
mod connection_admission_tests {
    use super::*;
    use serde_json::json;
    use std::sync::{Condvar, Mutex};
    use tokio::net::TcpListener as TokioTcpListener;

    #[derive(Default)]
    struct BlockingGate {
        open: Mutex<bool>,
        changed: Condvar,
    }

    impl BlockingGate {
        fn wait(&self) {
            let mut open = self.open.lock().expect("gate mutex poisoned");
            while !*open {
                open = self.changed.wait(open).expect("gate mutex poisoned");
            }
        }

        fn open(&self) {
            *self.open.lock().expect("gate mutex poisoned") = true;
            self.changed.notify_all();
        }
    }

    fn config() -> SshConnectionConfig {
        serde_json::from_value(json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "admission-test",
            "password": null,
            "private_key_path": null,
            "private_key_passphrase": null,
            "jump_hosts": [],
            "proxy_config": null,
            "proxy_chain": null,
            "mixed_chain": null,
            "openvpn_config": null,
            "connect_timeout": 1,
            "keep_alive_interval": 30,
            "strict_host_key_checking": false,
            "known_hosts_path": null,
            "totp_secret": null,
            "keyboard_interactive_responses": []
        }))
        .expect("valid SSH admission test config")
    }

    #[tokio::test]
    async fn route_health_control_records_actual_loopback_transport_phase() {
        use sorng_core::route_health::{HopEvidence, HopStage, HopState};
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut config = config();
        config.port = address.port();
        let control =
            SshEstablishmentControl::new(&config, Arc::new(PendingSshConnection::new())).unwrap();
        let service = SshService::new();
        let stream = service
            .lock()
            .await
            .connect_establishment_addresses(
                vec![address],
                &control,
                "direct-tcp-connect",
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        assert_eq!(stream.peer_addr().unwrap(), address);
        let snapshot = control.health.snapshot("actor");
        assert_eq!(snapshot.hops[0].stage, HopStage::Tcp);
        assert_eq!(snapshot.hops[0].state, HopState::Waiting);
        assert_eq!(
            snapshot.hops[0].endpoint.as_ref().unwrap().port,
            address.port()
        );
        let result: Result<(), String> = control
            .run_async_phase("final-ssh-authentication", Duration::from_secs(1), async {
                Err("fixture-only".into())
            })
            .await;
        assert!(result.is_err());
        assert_eq!(
            control.health.snapshot("actor").hops[0].evidence,
            HopEvidence::NegotiationFailed
        );
        assert!(!serde_json::to_string(&control.health.snapshot("actor"))
            .unwrap()
            .contains("fixture-only"));
    }

    fn limits(max_sessions: usize, max_handshakes: usize) -> SshConnectionAdmissionLimits {
        SshConnectionAdmissionLimits {
            max_sessions,
            max_handshakes,
            max_config_bytes: MAX_SSH_RETAINED_CONFIG_BYTES,
            config_budget_bytes: max_sessions * MAX_SSH_RETAINED_CONFIG_BYTES,
        }
    }

    async fn await_proxy_disconnect_cleanup(
        handle: tokio::task::JoinHandle<Result<(), String>>,
        stage: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(3), handle)
            .await
            .unwrap_or_else(|_| panic!("{stage} ProxyCommand cleanup timed out"))
            .unwrap_or_else(|error| panic!("{stage} ProxyCommand cleanup task failed: {error}"))
            .unwrap_or_else(|error| panic!("{stage} ProxyCommand cleanup failed: {error}"));
    }

    #[test]
    fn timeout_contract_is_clamped_typed_and_secret_free() {
        assert_eq!(
            clamped_ssh_establishment_timeout(None),
            DEFAULT_SSH_ESTABLISHMENT_TIMEOUT
        );
        assert_eq!(
            clamped_ssh_establishment_timeout(Some(0)),
            MIN_SSH_ESTABLISHMENT_TIMEOUT
        );
        assert_eq!(
            clamped_ssh_establishment_timeout(Some(u64::MAX)),
            MAX_SSH_ESTABLISHMENT_TIMEOUT
        );
        assert_eq!(clamped_ssh_hop_timeout(0), MIN_SSH_HOP_TIMEOUT);
        assert_eq!(clamped_ssh_hop_timeout(u64::MAX), MAX_SSH_HOP_TIMEOUT);

        let error = SshConnectionTimeoutError::Phase {
            phase: "final-ssh-authentication".to_string(),
            timeout_ms: 1_250,
        }
        .to_string();
        assert_eq!(
            error,
            "SSH_CONNECTION_TIMEOUT: SSH establishment phase 'final-ssh-authentication' exceeded its 1250 ms deadline"
        );
        let contextual = contextualize_ssh_connection_error("Chain hop 2 failed", error.clone());
        assert!(contextual.starts_with(SSH_CONNECTION_TIMEOUT_ERROR_CODE));
        assert!(contextual.contains("Chain hop 2 failed"));
        assert!(contextual.contains("final-ssh-authentication"));
        for sensitive in ["secret-password", "private-user", "sensitive.example"] {
            assert!(!error.contains(sensitive));
            assert!(!contextual.contains(sensitive));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn four_stalled_resolvers_block_a_fifth_spawn_and_recover_accounting() {
        let local_admission = Arc::new(Semaphore::new(MAX_CONCURRENT_SSH_LOCAL_PHASES));
        let admission = SshConnectionAdmission::new(limits(8, 1));
        let gate = Arc::new(BlockingGate::default());
        let entered = Arc::new(AtomicUsize::new(0));
        let mut workers = Vec::new();

        for _ in 0..MAX_CONCURRENT_SSH_LOCAL_PHASES {
            let control = SshEstablishmentControl::new_with_timeout(
                Duration::from_secs(5),
                Arc::new(PendingSshConnection::new()),
            )
            .unwrap();
            let session_lease = admission.reserve_session(&config()).unwrap();
            let worker_gate = Arc::clone(&gate);
            let worker_entered = Arc::clone(&entered);
            let worker_admission = Arc::clone(&local_admission);
            workers.push(tokio::spawn(async move {
                let result = control
                    .run_isolated_local_phase_with_admission(
                        "dns-resolution",
                        Duration::from_secs(5),
                        Some(session_lease),
                        worker_admission,
                        move |context| {
                            context.ensure_active()?;
                            worker_entered.fetch_add(1, Ordering::AcqRel);
                            worker_gate.wait();
                            context.ensure_active()
                        },
                    )
                    .await;
                if result.is_ok() {
                    control.complete().unwrap();
                }
                result
            }));
        }

        tokio::time::timeout(Duration::from_secs(2), async {
            while entered.load(Ordering::Acquire) != MAX_CONCURRENT_SSH_LOCAL_PHASES {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("four injected resolver workers should enter the local lane");
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot {
                active_or_pending: MAX_CONCURRENT_SSH_LOCAL_PHASES,
                active_handshakes: 0,
                retained_config_bytes: MAX_CONCURRENT_SSH_LOCAL_PHASES
                    * MAX_SSH_RETAINED_CONFIG_BYTES,
            }
        );

        let fifth_started = Arc::new(AtomicUsize::new(0));
        let fifth_started_worker = Arc::clone(&fifth_started);
        let fifth_control = SshEstablishmentControl::new_with_timeout(
            Duration::from_millis(50),
            Arc::new(PendingSshConnection::new()),
        )
        .unwrap();
        let fifth_error = fifth_control
            .run_isolated_local_phase_with_admission(
                "dns-resolution",
                Duration::from_millis(50),
                Some(admission.reserve_session(&config()).unwrap()),
                Arc::clone(&local_admission),
                move |_context| {
                    fifth_started_worker.fetch_add(1, Ordering::AcqRel);
                    Ok(())
                },
            )
            .await
            .unwrap_err();
        assert!(fifth_error.starts_with(SSH_CONNECTION_TIMEOUT_ERROR_CODE));
        assert_eq!(
            fifth_started.load(Ordering::Acquire),
            0,
            "the fifth resolver operation must not spawn without a local permit"
        );

        gate.open();
        for worker in workers {
            worker.await.unwrap().unwrap();
        }
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
    }

    #[test]
    fn detached_cleanup_executor_init_fails_closed_at_first_and_partial_worker() {
        let first = build_detached_ssh_cleanup_executor(|_, _| {
            Err(std::io::Error::other(
                "injected first cleanup worker failure",
            ))
        });
        assert!(matches!(first, Err(error) if error.contains("worker 0")));

        let partial = build_detached_ssh_cleanup_executor(|index, shared| {
            if index == 1 {
                Err(std::io::Error::other(
                    "injected partial cleanup worker failure",
                ))
            } else {
                std::thread::Builder::new()
                    .name("ssh-test-partial-cleanup".to_string())
                    .spawn(move || detached_ssh_cleanup_worker(shared))
            }
        });
        assert!(matches!(partial, Err(error) if error.contains("worker 1")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn saturated_cleanup_queue_deduplicates_all_producer_side_requests() {
        let executor = Arc::new(
            build_detached_ssh_cleanup_executor(|index, shared| {
                std::thread::Builder::new()
                    .name(format!("ssh-test-saturated-cleanup-{index}"))
                    .spawn(move || detached_ssh_cleanup_worker(shared))
            })
            .expect("test cleanup executor should initialize"),
        );
        let admission = SshConnectionAdmission::new(limits(
            MAX_ACTIVE_OR_PENDING_SSH_SESSIONS,
            MAX_CONCURRENT_SSH_HANDSHAKES,
        ));
        let mut cleanup_keys = Vec::with_capacity(MAX_ACTIVE_OR_PENDING_SSH_SESSIONS);
        let mut producer_gates = Vec::with_capacity(MAX_ACTIVE_OR_PENDING_SSH_SESSIONS);
        let mut duplicate_leases = Vec::with_capacity(MAX_ACTIVE_OR_PENDING_SSH_SESSIONS);
        for _ in 0..MAX_ACTIVE_OR_PENDING_SSH_SESSIONS {
            let cleanup_key =
                PendingSshCleanupKey::new(&format!("saturated-dedup-{}", Uuid::new_v4()));
            let producer_released = Arc::new(AtomicBool::new(false));
            let cleanup_released = Arc::clone(&producer_released);
            let lease = admission.reserve_session(&config()).unwrap();
            duplicate_leases.push(Arc::clone(&lease));
            cleanup_keys.push(cleanup_key.clone());
            producer_gates.push(producer_released);
            let task_executor = Arc::clone(&executor);
            dispatch_deduplicated_pending_ssh_cleanup(
                &cleanup_key,
                Some(lease),
                move || {
                    while !cleanup_released.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    Ok(())
                },
                move |slot| task_executor.enqueue(slot),
            );
        }
        {
            let state = executor
                .shared
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(
                state.tasks.len() + state.in_flight,
                MAX_ACTIVE_OR_PENDING_SSH_SESSIONS
            );
        }
        assert_eq!(
            admission.snapshot().active_or_pending,
            MAX_ACTIVE_OR_PENDING_SSH_SESSIONS
        );
        assert!(cleanup_keys
            .iter()
            .all(|key| pending_ssh_artifact_cleanups_lock().contains(key)));

        let duplicate_enqueues = Arc::new(AtomicUsize::new(0));
        let enqueued_duplicates = Arc::clone(&duplicate_enqueues);
        let duplicate_executor = Arc::clone(&executor);
        let (duplicates_done, duplicates_finished) = std::sync::mpsc::channel();
        let duplicate_keys = cleanup_keys.clone();
        let duplicates = std::thread::spawn(move || {
            for (cleanup_key, lease) in duplicate_keys.iter().zip(duplicate_leases) {
                let executor = Arc::clone(&duplicate_executor);
                let enqueue_count = Arc::clone(&enqueued_duplicates);
                dispatch_deduplicated_pending_ssh_cleanup(
                    cleanup_key,
                    Some(lease),
                    || Ok(()),
                    move |slot| {
                        enqueue_count.fetch_add(1, Ordering::AcqRel);
                        executor.enqueue(slot)
                    },
                );
            }
            duplicates_done.send(()).unwrap();
        });

        let duplicates_returned_before_release = duplicates_finished
            .recv_timeout(Duration::from_secs(1))
            .is_ok();
        let duplicate_enqueue_count_before_release = duplicate_enqueues.load(Ordering::Acquire);
        let retained_before_release = admission.snapshot().active_or_pending;
        let executor_load_before_release = {
            let state = executor
                .shared
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.tasks.len() + state.in_flight
        };

        for gate in &producer_gates {
            gate.store(true, Ordering::Release);
        }
        duplicates
            .join()
            .expect("duplicate producer should not panic");

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let drained = {
                    let state = executor
                        .shared
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.tasks.is_empty() && state.in_flight == 0
                };
                if drained {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("test cleanup executor should drain");
        {
            let mut state = executor
                .shared
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.shutting_down = true;
        }
        executor.shared.changed.notify_all();
        let executor = match Arc::try_unwrap(executor) {
            Ok(executor) => executor,
            Err(_) => panic!("test cleanup executor should have one owner"),
        };
        for worker in executor._workers {
            worker.join().expect("test cleanup worker should stop");
        }

        assert!(
            duplicates_returned_before_release,
            "all duplicate producer-side requests must return while the queue is saturated"
        );
        assert_eq!(duplicate_enqueue_count_before_release, 0);
        assert_eq!(retained_before_release, MAX_ACTIVE_OR_PENDING_SSH_SESSIONS);
        assert_eq!(
            executor_load_before_release,
            MAX_ACTIVE_OR_PENDING_SSH_SESSIONS
        );
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot::default()
        );
        assert!(cleanup_keys
            .iter()
            .all(|key| !pending_ssh_artifact_cleanups_lock().contains(key)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn setup_guard_acknowledges_exact_proxy_generation_before_cleanup() {
        let session_id = format!("proxy-setup-guard-ack-{}", Uuid::new_v4());
        let cleanup_key = PendingSshCleanupKey::new(&session_id);
        let reservation =
            super::super::proxy_command::reserve_proxy_command_session(&session_id).unwrap();
        let guard = SshConnectionSetupGuard::new(cleanup_key.clone(), None, Some(reservation));

        drop(guard);
        assert!(
            !super::super::proxy_command::has_proxy_command_lifecycle_for_test(&session_id),
            "armed setup guard must acknowledge its exact reservation before dispatch"
        );
        tokio::time::timeout(Duration::from_secs(2), async {
            while pending_ssh_artifact_cleanups_lock().contains(&cleanup_key) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("setup-guard cleanup should drain its generation key");
    }

    #[test]
    fn deduplicated_cleanup_enqueue_failure_retries_and_clears_generation_key() {
        let admission = SshConnectionAdmission::new(limits(2, 1));
        let cleanup_key =
            PendingSshCleanupKey::new(&format!("dedup-enqueue-failure-{}", Uuid::new_v4()));
        let attempts = Arc::new(AtomicUsize::new(0));
        let cleanup_attempts = Arc::clone(&attempts);
        let mut panic_once = true;

        dispatch_deduplicated_pending_ssh_cleanup(
            &cleanup_key,
            Some(admission.reserve_session(&config()).unwrap()),
            move || {
                cleanup_attempts.fetch_add(1, Ordering::AcqRel);
                if panic_once {
                    panic_once = false;
                    panic!("injected deduplicated cleanup panic");
                }
                Ok(())
            },
            |_| Err("injected deduplicated cleanup enqueue failure".to_string()),
        );

        assert_eq!(attempts.load(Ordering::Acquire), 2);
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot::default()
        );
        assert!(!pending_ssh_artifact_cleanups_lock().contains(&cleanup_key));
    }

    #[test]
    fn detached_cleanup_enqueue_failure_joins_bridge_and_releases_lease_once() {
        let admission = SshConnectionAdmission::new(limits(2, 1));
        let lease = admission.reserve_session(&config()).unwrap();
        let bridge_exits = Arc::new(AtomicUsize::new(0));
        let bridge_exited = Arc::clone(&bridge_exits);
        let bridge = std::thread::spawn(move || {
            bridge_exited.fetch_add(1, Ordering::AcqRel);
        });
        let cleanup_runs = Arc::new(AtomicUsize::new(0));
        let cleanup_ran = Arc::clone(&cleanup_runs);
        let mut bridge = Some(bridge);
        let mut lease = Some(lease);

        dispatch_detached_ssh_cleanup_with(
            move || {
                cleanup_ran.fetch_add(1, Ordering::AcqRel);
                if let Some(bridge) = bridge.take() {
                    let _ = bridge.join();
                }
                drop(lease.take());
                DetachedSshCleanupOutcome::Complete
            },
            |_| Err("injected cleanup worker spawn failure".to_string()),
        );

        assert_eq!(cleanup_runs.load(Ordering::Acquire), 1);
        assert_eq!(bridge_exits.load(Ordering::Acquire), 1);
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot::default()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn detached_cleanup_panic_retries_bridge_and_next_task_exactly_once() {
        detached_ssh_cleanup_executor().expect("cleanup executor should initialize");
        let admission = SshConnectionAdmission::new(limits(4, 1));
        let gate = Arc::new(BlockingGate::default());
        let bridge_gate = Arc::clone(&gate);
        let bridge_exits = Arc::new(AtomicUsize::new(0));
        let bridge_exited = Arc::clone(&bridge_exits);
        let bridge = std::thread::spawn(move || {
            bridge_gate.wait();
            bridge_exited.fetch_add(1, Ordering::AcqRel);
        });
        let mut bridge_handles = vec![bridge];
        let mut lease = Some(admission.reserve_session(&config()).unwrap());
        let mut panic_once = true;
        dispatch_detached_ssh_cleanup(move || {
            if panic_once {
                panic_once = false;
                panic!("injected detached SSH task panic after claim");
            }
            while let Some(handle) = bridge_handles.pop() {
                let _ = handle.join();
            }
            drop(lease.take());
            DetachedSshCleanupOutcome::Complete
        });
        assert_eq!(admission.snapshot().active_or_pending, 1);
        gate.open();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        assert_eq!(bridge_exits.load(Ordering::Acquire), 1);

        let next_runs = Arc::new(AtomicUsize::new(0));
        let next_ran = Arc::clone(&next_runs);
        dispatch_detached_ssh_cleanup(move || {
            next_ran.fetch_add(1, Ordering::AcqRel);
            DetachedSshCleanupOutcome::Complete
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while next_runs.load(Ordering::Acquire) != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cleanup worker should continue after recovered panic");
        assert_eq!(next_runs.load(Ordering::Acquire), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn detached_cleanup_retry_requeues_fairly_before_later_complete_task() {
        detached_ssh_cleanup_executor().expect("cleanup executor should initialize");
        let retry_open = Arc::new(AtomicBool::new(false));
        let retry_gate = Arc::clone(&retry_open);
        let retry_attempts = Arc::new(AtomicUsize::new(0));
        let attempts = Arc::clone(&retry_attempts);
        let retry_returns = Arc::new(AtomicUsize::new(0));
        let retry_returned = Arc::clone(&retry_returns);
        let first_completions = Arc::new(AtomicUsize::new(0));
        let first_completed = Arc::clone(&first_completions);
        dispatch_detached_ssh_cleanup(move || {
            attempts.fetch_add(1, Ordering::AcqRel);
            if !retry_gate.load(Ordering::Acquire) {
                retry_returned.fetch_add(1, Ordering::AcqRel);
                return DetachedSshCleanupOutcome::Retry;
            }
            first_completed.fetch_add(1, Ordering::AcqRel);
            DetachedSshCleanupOutcome::Complete
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while retry_returns.load(Ordering::Acquire) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("retrying cleanup should make its first attempt");

        let second_completions = Arc::new(AtomicUsize::new(0));
        let second_completed = Arc::clone(&second_completions);
        dispatch_detached_ssh_cleanup(move || {
            second_completed.fetch_add(1, Ordering::AcqRel);
            DetachedSshCleanupOutcome::Complete
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while second_completions.load(Ordering::Acquire) != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("later cleanup must not be starved by a retrying task");
        assert_eq!(first_completions.load(Ordering::Acquire), 0);
        assert!(retry_attempts.load(Ordering::Acquire) >= 1);

        retry_open.store(true, Ordering::Release);
        tokio::time::timeout(Duration::from_secs(2), async {
            while first_completions.load(Ordering::Acquire) != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("retrying cleanup should complete after its gate opens");
        assert_eq!(first_completions.load(Ordering::Acquire), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn proxy_disconnect_dispatch_covers_absent_reserved_active_and_stopping() {
        let admission = SshConnectionAdmission::new(limits(4, 1));

        let absent_id = format!("proxy-dispatch-absent-{}", Uuid::new_v4());
        let absent = dispatch_proxy_command_disconnect_cleanup(
            absent_id,
            Some(admission.reserve_session(&config()).unwrap()),
        );
        assert!(absent.is_none(), "absent lifecycle must dispatch no worker");
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot::default()
        );

        let reserved_id = format!("proxy-dispatch-reserved-{}", Uuid::new_v4());
        let reservation =
            super::super::proxy_command::reserve_proxy_command_session(&reserved_id).unwrap();
        let reserved = dispatch_proxy_command_disconnect_cleanup(
            reserved_id.clone(),
            Some(admission.reserve_session(&config()).unwrap()),
        )
        .expect("reserved lifecycle must dispatch cleanup");
        assert_eq!(admission.snapshot().active_or_pending, 1);
        drop(reservation);
        await_proxy_disconnect_cleanup(reserved, "reserved").await;
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;

        let active_id = format!("proxy-dispatch-active-{}", Uuid::new_v4());
        let (release_active, blocked_active) = std::sync::mpsc::channel();
        super::super::proxy_command::install_blocked_relay_for_accounting_test(
            &active_id,
            blocked_active,
        )
        .unwrap();
        let active = dispatch_proxy_command_disconnect_cleanup(
            active_id,
            Some(admission.reserve_session(&config()).unwrap()),
        )
        .expect("active lifecycle must dispatch cleanup");
        assert_eq!(admission.snapshot().active_or_pending, 1);
        release_active.send(()).unwrap();
        await_proxy_disconnect_cleanup(active, "active").await;
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;

        let stopping_id = format!("proxy-dispatch-stopping-{}", Uuid::new_v4());
        let (release_stopping, blocked_stopping) = std::sync::mpsc::channel();
        super::super::proxy_command::install_blocked_relay_for_accounting_test(
            &stopping_id,
            blocked_stopping,
        )
        .unwrap();
        super::super::proxy_command::begin_proxy_command_cleanup_for_test(&stopping_id).unwrap();
        let stopping = dispatch_proxy_command_disconnect_cleanup(
            stopping_id,
            Some(admission.reserve_session(&config()).unwrap()),
        )
        .expect("stopping lifecycle must dispatch cleanup");
        assert_eq!(admission.snapshot().active_or_pending, 1);
        release_stopping.send(()).unwrap();
        await_proxy_disconnect_cleanup(stopping, "stopping").await;
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rejected_proxy_cleanup_keeps_admission_until_retry_and_actual_join() {
        let admission = SshConnectionAdmission::new(limits(4, 1));
        let session_id = format!("proxy-retry-accounting-{}", Uuid::new_v4());
        let (release, blocked_relay) = std::sync::mpsc::channel();
        super::super::proxy_command::install_blocked_relay_for_accounting_test(
            &session_id,
            blocked_relay,
        )
        .unwrap();
        super::super::proxy_command::reject_next_cleanup_enqueue_for_test(&session_id).unwrap();
        let lease = admission.reserve_session(&config()).unwrap();
        cleanup_pending_connection_artifacts(&PendingSshCleanupKey::new(&session_id), Some(lease));

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(super::super::proxy_command::has_proxy_command_lifecycle_for_test(&session_id));
        assert_eq!(admission.snapshot().active_or_pending, 1);

        release.send(()).unwrap();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        assert!(!super::super::proxy_command::has_proxy_command_lifecycle_for_test(&session_id));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pre_adoption_bridge_reaper_retains_capacity_until_native_exit() {
        let admission = SshConnectionAdmission::new(limits(4, 1));
        let gate = Arc::new(BlockingGate::default());
        let worker_gate = Arc::clone(&gate);
        let exited = Arc::new(AtomicBool::new(false));
        let worker_exited = Arc::clone(&exited);
        let handle = std::thread::spawn(move || {
            worker_gate.wait();
            worker_exited.store(true, Ordering::Release);
        });
        let cleanup = EstablishmentBridgeCleanup::from_parts(
            Vec::new(),
            vec![handle],
            Some(admission.reserve_session(&config()).unwrap()),
        );
        drop(cleanup);

        assert_eq!(admission.snapshot().active_or_pending, 1);
        gate.open();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        assert!(exited.load(Ordering::Acquire));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn blocked_proxy_relay_retains_session_accounting_through_actual_join() {
        let admission = SshConnectionAdmission::new(limits(4, 1));
        let session_id = format!("proxy-accounting-{}", Uuid::new_v4());
        let (release, blocked_relay) = std::sync::mpsc::channel();
        super::super::proxy_command::install_blocked_relay_for_accounting_test(
            &session_id,
            blocked_relay,
        )
        .unwrap();
        let session_lease = admission.reserve_session(&config()).unwrap();
        let cleanup_session_id = session_id.clone();
        let cleanup = tokio::task::spawn_blocking(move || {
            let _session_lease = session_lease;
            super::super::proxy_command::stop_proxy_command_and_wait(&cleanup_session_id)
        });

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if super::super::proxy_command::get_proxy_command_status(&session_id)
                    .unwrap()
                    .is_none()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("blocked relay should enter stopping state");
        tokio::time::sleep(Duration::from_millis(2_100)).await;
        assert!(!cleanup.is_finished());
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot {
                active_or_pending: 1,
                active_handshakes: 0,
                retained_config_bytes: MAX_SSH_RETAINED_CONFIG_BYTES,
            }
        );

        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(3), cleanup)
            .await
            .expect("actual ProxyCommand relay cleanup should complete")
            .unwrap()
            .unwrap();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        assert!(
            super::super::proxy_command::get_proxy_command_status(&session_id)
                .unwrap()
                .is_none()
        );
    }

    async fn assert_stalling_proxy_protocol_times_out(proxy_type: ProxyType, expected_phase: &str) {
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let peer = tokio::spawn(async move {
            let (mut peer, _) = listener.accept().await.unwrap();
            let mut first_request = [0_u8; 256];
            let read = peer.read(&mut first_request).await.unwrap();
            assert!(read > 0, "proxy client should send its negotiation request");
            std::future::pending::<()>().await;
        });
        let proxy = ProxyConfig {
            proxy_type,
            host: "127.0.0.1".to_string(),
            port: address.port(),
            username: None,
            password: None,
        };
        let control = SshEstablishmentControl::new_with_timeout(
            Duration::from_millis(200),
            Arc::new(PendingSshConnection::new()),
        )
        .unwrap();
        let state = SshService::new();
        let service = state.lock().await;
        let error = service
            .establish_proxy_connection_with_control(
                &config(),
                &proxy,
                &control,
                Duration::from_millis(50),
            )
            .await
            .unwrap_err();
        assert!(
            error.starts_with(&format!(
                "{SSH_CONNECTION_TIMEOUT_ERROR_CODE}: SSH establishment phase '{expected_phase}'"
            )),
            "unexpected proxy timeout: {error}"
        );
        peer.abort();
        let _ = peer.await;
    }

    #[tokio::test]
    async fn stalled_socks5_and_http_negotiations_have_typed_deadlines() {
        assert_stalling_proxy_protocol_times_out(ProxyType::Socks5, "socks5-proxy-negotiation")
            .await;
        assert_stalling_proxy_protocol_times_out(ProxyType::Http, "http-proxy-negotiation").await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn oversized_http_connect_line_is_bounded_and_releases_accounting() {
        let state = SshService::new_with_connection_limits(limits(4, 1));
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let peer = tokio::spawn(async move {
            let (mut peer, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 1024];
            let read = peer.read(&mut request).await.unwrap();
            assert!(read > 0, "HTTP proxy should receive CONNECT request");
            peer.write_all(&vec![b'A'; MAX_HTTP_PROXY_RESPONSE_LINE_BYTES + 1])
                .await
                .unwrap();
            peer.shutdown().await.unwrap();
        });

        let mut attempt_config = config();
        attempt_config.connect_timeout = Some(2);
        attempt_config.proxy_config = Some(ProxyConfig {
            proxy_type: ProxyType::Http,
            host: "127.0.0.1".to_string(),
            port: address.port(),
            username: None,
            password: None,
        });
        let error = connect_ssh_on_state(&state, attempt_config)
            .await
            .unwrap_err();
        assert_eq!(error, HTTP_PROXY_RESPONSE_LIMIT_ERROR);
        peer.await.unwrap();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
    }

    #[tokio::test]
    async fn cancellation_broadcast_wakes_every_waiter_and_closes_tracked_socket() {
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let client = AsyncTcpStream::connect(address).await.unwrap();
        let (mut peer, _) = listener.accept().await.unwrap();
        let client = client.into_std().unwrap();
        client.set_nonblocking(false).unwrap();
        let cancellation = Arc::new(PendingSshConnection::new());
        let control = SshEstablishmentControl::new_with_timeout(
            Duration::from_secs(10),
            Arc::clone(&cancellation),
        )
        .unwrap();
        control
            .track_blocking_socket(&client, "cancellation-broadcast-test")
            .unwrap();

        let mut waiters = Vec::new();
        for _ in 0..8 {
            let waiter = Arc::clone(&cancellation);
            waiters.push(tokio::spawn(async move { waiter.cancelled().await }));
        }
        tokio::task::yield_now().await;
        cancellation.cancel();
        tokio::time::timeout(Duration::from_secs(1), async {
            for waiter in waiters {
                waiter.await.unwrap();
            }
        })
        .await
        .expect("broadcast cancellation did not wake every waiter");

        let mut byte = [0_u8; 1];
        let closure = tokio::time::timeout(Duration::from_secs(1), peer.read(&mut byte))
            .await
            .expect("tracked socket did not close after broadcast cancellation");
        assert!(
            matches!(closure, Ok(0))
                || closure.as_ref().is_err_and(|error| {
                    error.kind() == std::io::ErrorKind::ConnectionReset
                        || error.kind() == std::io::ErrorKind::ConnectionAborted
                        || error.raw_os_error() == Some(10053)
                        || error.raw_os_error() == Some(10054)
                }),
            "unexpected tracked-socket closure result: {closure:?}"
        );
        assert_eq!(
            control.outcome.load(Ordering::Acquire),
            ESTABLISHMENT_CANCELLED
        );
    }

    #[tokio::test]
    async fn standalone_direct_helper_clears_socket_deadlines_before_return() {
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accept = tokio::spawn(async move { listener.accept().await.unwrap().0 });
        let mut direct_config = config();
        direct_config.port = address.port();
        let state = SshService::new();
        let stream = state
            .lock()
            .await
            .establish_direct_connection(&direct_config)
            .await
            .unwrap();
        assert_eq!(stream.read_timeout().unwrap(), None);
        assert_eq!(stream.write_timeout().unwrap(), None);
        drop(stream);
        drop(accept.await.unwrap());
    }

    #[tokio::test]
    async fn expired_socket_tracking_returns_typed_timeout_not_invalid_input() {
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let client = AsyncTcpStream::connect(address).await.unwrap();
        let (_peer, _) = listener.accept().await.unwrap();
        let client = client.into_std().unwrap();
        client.set_nonblocking(false).unwrap();
        let control = SshEstablishmentControl::new_with_timeout(
            Duration::from_millis(10),
            Arc::new(PendingSshConnection::new()),
        )
        .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let error = control
            .track_blocking_socket(&client, "expired-track")
            .unwrap_err();
        assert!(error.starts_with(SSH_CONNECTION_TIMEOUT_ERROR_CODE));
        assert!(!error.contains("Invalid argument"));
    }

    fn fake_connection(
        session_id: String,
        config: SshConnectionConfig,
    ) -> EstablishedSshConnection {
        let session = ssh2::Session::new().expect("create fake SSH session");
        EstablishedSshConnection {
            session_id: session_id.clone(),
            session: Some(SshSession {
                route_health: Default::default(),
                selected_health_proxy_index: 0,
                id: session_id,
                session,
                channel_open: Arc::new(ChannelOpenGate::default()),
                config,
                connected_at: Utc::now(),
                last_activity: Utc::now(),
                port_forwards: HashMap::new(),
                keep_alive_handle: None,
                intermediate_sessions: Vec::new(),
                bridge_handles: Vec::new(),
                compression_stats: SshCompressionStats::default(),
            }),
            cleanup_session_lease: None,
        }
    }

    async fn wait_for_snapshot(
        admission: &SshConnectionAdmission,
        expected: SshConnectionAdmissionSnapshot,
    ) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if admission.snapshot() == expected {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "SSH admission did not reach {expected:?}; current snapshot: {:?}",
                admission.snapshot()
            )
        });
    }

    async fn connect_fake(state: &SshServiceState, config: SshConnectionConfig) -> String {
        connect_ssh_on_state_with(
            state,
            config,
            |_connector, session_id, config, worker_lease| async move {
                let _worker_lease = worker_lease;
                Ok(fake_connection(session_id, config))
            },
        )
        .await
        .expect("fake SSH connection should be adopted")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn state_wrapper_100_500_1000_pressure_is_fail_fast_and_exactly_bounded() {
        for attempts in [100_usize, 500, 1_000] {
            let state = SshService::new_with_connection_limits(limits(
                MAX_ACTIVE_OR_PENDING_SSH_SESSIONS,
                MAX_CONCURRENT_SSH_HANDSHAKES,
            ));
            let admission = Arc::clone(&state.lock().await.connection_admission);
            let gate = Arc::new(tokio::sync::Semaphore::new(0));
            let entered = Arc::new(AtomicUsize::new(0));
            let rejected_settled = Arc::new(AtomicUsize::new(0));
            let mut tasks = Vec::with_capacity(attempts);

            for _ in 0..attempts {
                let connecting_state = Arc::clone(&state);
                let worker_gate = Arc::clone(&gate);
                let worker_entered = Arc::clone(&entered);
                let task_rejected_settled = Arc::clone(&rejected_settled);
                tasks.push(tokio::spawn(async move {
                    let result = connect_ssh_on_state_with(
                        &connecting_state,
                        config(),
                        move |_connector, session_id, config, worker_lease| async move {
                            let _worker_lease = worker_lease;
                            worker_entered.fetch_add(1, Ordering::AcqRel);
                            let _gate_permit = worker_gate
                                .acquire()
                                .await
                                .expect("fake establishment gate should remain open");
                            Ok(fake_connection(session_id, config))
                        },
                    )
                    .await;
                    if result.is_err() {
                        task_rejected_settled.fetch_add(1, Ordering::AcqRel);
                    }
                    result
                }));
            }

            tokio::time::timeout(Duration::from_secs(5), async {
                while entered.load(Ordering::Acquire) + rejected_settled.load(Ordering::Acquire)
                    != attempts
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("all bounded fake establishment tasks should enter");

            assert_eq!(
                admission.snapshot(),
                SshConnectionAdmissionSnapshot {
                    active_or_pending: MAX_CONCURRENT_SSH_HANDSHAKES,
                    active_handshakes: MAX_CONCURRENT_SSH_HANDSHAKES,
                    retained_config_bytes: MAX_CONCURRENT_SSH_HANDSHAKES
                        * MAX_SSH_RETAINED_CONFIG_BYTES,
                }
            );

            gate.add_permits(MAX_CONCURRENT_SSH_HANDSHAKES);
            let mut sessions = Vec::with_capacity(MAX_CONCURRENT_SSH_HANDSHAKES);
            let mut rejected = 0_usize;
            for task in tasks {
                match task.await.expect("wrapper task should not panic") {
                    Ok(session_id) => sessions.push(session_id),
                    Err(error) => {
                        assert!(
                            error.starts_with(SSH_HANDSHAKE_CAPACITY_ERROR_CODE),
                            "unexpected wrapper rejection: {error}"
                        );
                        rejected += 1;
                    }
                }
            }
            assert_eq!(sessions.len(), MAX_CONCURRENT_SSH_HANDSHAKES);
            assert_eq!(rejected, attempts - MAX_CONCURRENT_SSH_HANDSHAKES);

            for session_id in sessions {
                disconnect_ssh_on_state(&state, &session_id).await.unwrap();
            }
            wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        }
    }

    #[test]
    fn vault_inline_keys_are_bounded_redacted_and_counted() {
        let mut value = config();
        let key = "-----BEGIN OPENSSH PRIVATE KEY-----\nFIXTURE-PRIVATE-KEY\n-----END OPENSSH PRIVATE KEY-----";
        value.private_key_content = Some(SecretString::from(key.to_string()));
        value.allow_agent_auth = false;
        assert!(validate_vault_ssh_config(&value).is_ok());
        let public = serde_json::to_string(&value).unwrap();
        assert!(!public.contains("FIXTURE-PRIVATE-KEY"));
        assert!(!format!("{value:?}").contains("FIXTURE-PRIVATE-KEY"));
        assert_eq!(
            retained_ssh_config_bytes(&value).unwrap(),
            public.len() + key.len()
        );
        value.private_key_path = Some("ignored-local-key".into());
        assert!(validate_vault_ssh_config(&value).is_err());
        value.private_key_path = None;
        value.private_key_content = Some(SecretString::from("x".repeat(65_537)));
        assert!(validate_vault_ssh_config(&value).is_err());
    }

    #[test]
    fn vault_totp_parameters_support_configured_algorithms_and_refuse_invalid_values() {
        let mut value = config();
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        value.totp_secret = Some(SecretString::from(secret.to_string()));
        for algorithm in ["sha1", "sha256", "sha512"] {
            value.totp_options = Some(SshTotpOptions {
                algorithm: algorithm.into(),
                digits: 8,
                period: 60,
            });
            assert!(validate_vault_ssh_config(&value).is_ok());
            let code = generate_configured_totp_code(secret, value.totp_options.as_ref()).unwrap();
            assert_eq!(code.len(), 8);
            assert!(code.bytes().all(|byte| byte.is_ascii_digit()));
        }
        value.totp_options.as_mut().unwrap().period = 0;
        assert!(validate_vault_ssh_config(&value).is_err());
        assert!(generate_configured_totp_code(secret, value.totp_options.as_ref()).is_err());
    }

    #[test]
    fn retained_config_counts_secrets_and_enforces_per_session_and_aggregate_budgets() {
        let mut with_secret = config();
        with_secret.password = Some(SecretString::from("secret-value".to_string()));
        let public_bytes = serde_json::to_vec(&with_secret).unwrap().len();
        let retained_bytes = retained_ssh_config_bytes(&with_secret).unwrap();
        assert_eq!(retained_bytes, public_bytes + "secret-value".len());

        let admission = SshConnectionAdmission::new(SshConnectionAdmissionLimits {
            max_sessions: 4,
            max_handshakes: 1,
            max_config_bytes: retained_bytes,
            config_budget_bytes: retained_bytes * 2,
        });
        let first = admission.reserve_session(&with_secret).unwrap();
        let second = admission.reserve_session(&with_secret).unwrap();
        assert_eq!(first._retained_config_bytes, retained_bytes);
        assert_eq!(second._retained_config_bytes, retained_bytes);
        assert_eq!(
            admission.reserve_session(&with_secret).unwrap_err(),
            SshConnectionAdmissionError::ConfigBudget {
                bytes: retained_bytes,
                limit: retained_bytes * 2,
            }
        );
        drop((first, second));
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot::default()
        );

        let mut oversized = config();
        oversized
            .environment
            .insert("PAYLOAD".into(), "x".repeat(MAX_SSH_RETAINED_CONFIG_BYTES));
        assert!(matches!(
            SshConnectionAdmission::new(SshConnectionAdmissionLimits::default())
                .reserve_session(&oversized),
            Err(SshConnectionAdmissionError::ConfigTooLarge {
                limit: MAX_SSH_RETAINED_CONFIG_BYTES,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn runtime_config_growth_is_rejected_transactionally_for_auth_and_compression() {
        let mut initial_config = config();
        initial_config.compression_config.allow_runtime_update = true;
        let retained_bytes = retained_ssh_config_bytes(&initial_config).unwrap();
        let per_session_limit = retained_bytes + 128;
        let state = SshService::new_with_connection_limits(SshConnectionAdmissionLimits {
            max_sessions: 4,
            max_handshakes: 1,
            max_config_bytes: per_session_limit,
            config_budget_bytes: per_session_limit * 4,
        });
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let session_id = connect_fake(&state, initial_config).await;

        let mut service = state.lock().await;
        let auth_error = service
            .update_session_auth(
                &session_id,
                Some("secret".repeat(per_session_limit)),
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(auth_error.starts_with(SSH_CONFIG_CAPACITY_ERROR_CODE));
        assert!(service.sessions[&session_id].config.password.is_none());

        let original_extensions = service.sessions[&session_id]
            .config
            .compression_config
            .adaptive
            .incompressible_extensions
            .clone();
        let mut compression = service.sessions[&session_id]
            .config
            .compression_config
            .clone();
        compression.adaptive.incompressible_extensions =
            vec!["extension".repeat(per_session_limit)];
        let compression_error = service
            .update_compression_config(&session_id, compression)
            .unwrap_err();
        assert!(compression_error.starts_with(SSH_CONFIG_CAPACITY_ERROR_CODE));
        assert_eq!(
            service.sessions[&session_id]
                .config
                .compression_config
                .adaptive
                .incompressible_extensions,
            original_extensions
        );
        drop(service);

        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot {
                active_or_pending: 1,
                active_handshakes: 0,
                retained_config_bytes: per_session_limit,
            }
        );
        disconnect_ssh_on_state(&state, &session_id).await.unwrap();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_attempt_keeps_worker_owned_capacity_until_native_work_exits() {
        let state = SshService::new_with_connection_limits(limits(4, 1));
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let gate = Arc::new(BlockingGate::default());
        let worker_gate = Arc::clone(&gate);
        let (session_id_tx, session_id_rx) = tokio::sync::oneshot::channel();
        let connecting_state = Arc::clone(&state);
        let connect = tokio::spawn(async move {
            connect_ssh_on_state_with(
                &connecting_state,
                config(),
                move |_connector, session_id, _config, worker_lease| async move {
                    tokio::task::spawn_blocking(move || {
                        let _worker_lease = worker_lease;
                        session_id_tx
                            .send(session_id)
                            .expect("publish provisional session id");
                        worker_gate.wait();
                        Err("fake native worker stopped".to_string())
                    })
                    .await
                    .expect("fake native worker should not panic")
                },
            )
            .await
        });

        let session_id = session_id_rx.await.expect("worker should start");
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot {
                active_or_pending: 1,
                active_handshakes: 1,
                retained_config_bytes: MAX_SSH_RETAINED_CONFIG_BYTES,
            }
        );
        disconnect_ssh_on_state(&state, &session_id)
            .await
            .expect("pending connect cancellation should succeed");
        assert_eq!(
            connect
                .await
                .expect("connect task should not panic")
                .unwrap_err(),
            "SSH connection cancelled"
        );
        assert_eq!(
            admission.snapshot().active_or_pending,
            1,
            "detached native worker must retain its session permit"
        );
        assert_eq!(admission.snapshot().active_handshakes, 1);

        gate.open();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
    }

    #[tokio::test]
    async fn adoption_and_disconnect_churn_transfer_and_release_the_same_lease() {
        let state = SshService::new_with_connection_limits(limits(4, 2));
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let config = config();
        // Duplicate endpoints remain valid SSH sessions; admission is strictly
        // resource-based and does not silently introduce VNC-style deduping.
        let first = connect_fake(&state, config.clone()).await;
        let second = connect_fake(&state, config.clone()).await;
        assert_ne!(first, second);
        assert_eq!(
            admission.snapshot(),
            SshConnectionAdmissionSnapshot {
                active_or_pending: 2,
                active_handshakes: 0,
                retained_config_bytes: MAX_SSH_RETAINED_CONFIG_BYTES * 2,
            }
        );
        disconnect_ssh_on_state(&state, &first).await.unwrap();
        disconnect_ssh_on_state(&state, &second).await.unwrap();
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;

        for _ in 0..100 {
            let session_id = connect_fake(&state, config.clone()).await;
            assert_eq!(admission.snapshot().active_or_pending, 1);
            disconnect_ssh_on_state(&state, &session_id).await.unwrap();
            assert_eq!(
                admission.snapshot(),
                SshConnectionAdmissionSnapshot::default()
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn watchdog_reaps_all_sixteen_stalled_workers_before_next_admission() {
        let state = SshService::new_with_connection_limits(limits(32, 16));
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut tasks = Vec::with_capacity(16);

        for _ in 0..16 {
            let connecting_state = Arc::clone(&state);
            let mut attempt_config = config();
            attempt_config.port = address.port();
            attempt_config.connect_timeout = Some(2);
            tasks.push(tokio::spawn(async move {
                connect_ssh_on_state(&connecting_state, attempt_config).await
            }));
        }

        let mut stalled_peers = Vec::with_capacity(16);
        tokio::time::timeout(Duration::from_secs(2), async {
            while stalled_peers.len() < 16 {
                stalled_peers.push(listener.accept().await.unwrap().0);
            }
        })
        .await
        .expect("all sixteen bounded workers should reach the loopback listener");
        assert_eq!(admission.snapshot().active_handshakes, 16);

        for task in tasks {
            let error = tokio::time::timeout(Duration::from_secs(4), task)
                .await
                .expect("watchdog did not stop a stalled SSH worker")
                .expect("stalled SSH worker task should not panic")
                .unwrap_err();
            assert!(
                error.starts_with(SSH_CONNECTION_TIMEOUT_ERROR_CODE),
                "stalled worker returned an untyped error: {error}"
            );
        }
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        drop(stalled_peers);

        let connecting_state = Arc::clone(&state);
        let mut next_config = config();
        next_config.port = address.port();
        next_config.connect_timeout = Some(2);
        let next =
            tokio::spawn(async move { connect_ssh_on_state(&connecting_state, next_config).await });
        let (mut next_peer, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .expect("the seventeenth attempt was not admitted")
            .unwrap();
        assert_eq!(admission.snapshot().active_handshakes, 1);
        let _ = next_peer.write_all(b"not-an-ssh-server\r\n").await;
        let _ = next_peer.shutdown().await;
        drop(next_peer);
        let error = next.await.unwrap().unwrap_err();
        assert!(!error.starts_with(SSH_HANDSHAKE_CAPACITY_ERROR_CODE));
        assert!(!error.starts_with(SSH_SESSION_CAPACITY_ERROR_CODE));
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
    }

    #[cfg(windows)]
    fn process_is_alive(pid: u32) -> bool {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
        const SYNCHRONIZE_ACCESS: u32 = 0x0010_0000;

        // SAFETY: the handle is checked for null and closed on every successful
        // OpenProcess path; no ownership escapes this helper.
        unsafe {
            let process = OpenProcess(SYNCHRONIZE_ACCESS, 0, pid);
            if process.is_null() {
                return false;
            }
            let alive = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
            CloseHandle(process);
            alive
        }
    }

    #[cfg(not(windows))]
    fn process_is_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .is_ok_and(|status| status.success())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn proxy_command_timeout_reaps_helper_and_registry_before_capacity_release() {
        #[cfg(windows)]
        let command =
            "powershell.exe -NoLogo -NoProfile -NonInteractive -Command Start-Sleep -Seconds 60"
                .to_string();
        #[cfg(not(windows))]
        let command = "sleep 60".to_string();

        let mut attempt_config = config();
        attempt_config.connect_timeout = Some(1);
        attempt_config.proxy_command = Some(ProxyCommandConfig {
            command: Some(command.clone()),
            template: None,
            proxy_host: None,
            proxy_port: None,
            proxy_username: None,
            proxy_password: None,
            proxy_type: None,
            timeout_secs: Some(1),
            command_confirmed: false,
        });
        super::super::proxy_command::mark_proxy_command_confirmed(&command);

        let state = SshService::new_with_connection_limits(limits(4, 1));
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let connecting_state = Arc::clone(&state);
        let connect =
            tokio::spawn(
                async move { connect_ssh_on_state(&connecting_state, attempt_config).await },
            );

        let session_id = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(session_id) = state
                    .lock()
                    .await
                    .pending_connections
                    .lock()
                    .unwrap()
                    .keys()
                    .next()
                    .cloned()
                {
                    break session_id;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ProxyCommand attempt should register");
        let helper_pid = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(status) =
                    super::super::proxy_command::get_proxy_command_status(&session_id).unwrap()
                {
                    break status.pid.expect("ProxyCommand helper should have a pid");
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ProxyCommand helper should become visible");

        let error = tokio::time::timeout(Duration::from_secs(4), connect)
            .await
            .expect("ProxyCommand timeout did not stop its worker")
            .expect("ProxyCommand connection task should not panic")
            .unwrap_err();
        assert!(error.starts_with(SSH_CONNECTION_TIMEOUT_ERROR_CODE));
        // Connection errors return before detached native cleanup finishes by
        // design. The admission lease is retained until stop-and-wait has
        // reaped the helper, so capacity release is the observable cleanup
        // completion barrier for callers and for this regression.
        wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        assert!(
            super::super::proxy_command::get_proxy_command_status(&session_id)
                .unwrap()
                .is_none(),
            "timed-out ProxyCommand must leave no registry entry"
        );
        assert!(
            !process_is_alive(helper_pid),
            "timed-out ProxyCommand helper process {helper_pid} is still alive"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_loopback_cancellation_closes_worker_socket_before_capacity_releases() {
        let state = SshService::new_with_connection_limits(limits(4, 1));
        let admission = Arc::clone(&state.lock().await.connection_admission);
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();

        for _ in 0..8 {
            let mut attempt_config = config();
            attempt_config.port = address.port();
            let connecting_state = Arc::clone(&state);
            let connect = tokio::spawn(async move {
                connect_ssh_on_state(&connecting_state, attempt_config).await
            });
            let (mut peer, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
                .await
                .expect("real loopback connect timed out")
                .unwrap();
            let pending = Arc::clone(&state.lock().await.pending_connections);
            let session_id = pending
                .lock()
                .unwrap()
                .keys()
                .next()
                .cloned()
                .expect("provisional loopback session should be registered");
            assert_eq!(
                admission.snapshot(),
                SshConnectionAdmissionSnapshot {
                    active_or_pending: 1,
                    active_handshakes: 1,
                    retained_config_bytes: MAX_SSH_RETAINED_CONFIG_BYTES,
                }
            );

            disconnect_ssh_on_state(&state, &session_id).await.unwrap();
            assert_eq!(
                connect.await.unwrap().unwrap_err(),
                "SSH connection cancelled"
            );
            let _ = peer.write_all(b"not-an-ssh-server\r\n").await;
            let _ = peer.shutdown().await;
            let mut observed_client_bytes = 0_usize;
            tokio::time::timeout(Duration::from_secs(3), async {
                let mut bytes = [0_u8; 256];
                loop {
                    match peer.read(&mut bytes).await {
                        Ok(0) => break,
                        Ok(read) => {
                            observed_client_bytes = observed_client_bytes.saturating_add(read);
                            assert!(
                                observed_client_bytes <= 4 * 1024,
                                "invalid loopback server received unbounded client handshake bytes"
                            );
                        }
                        Err(error)
                            if error.kind() == std::io::ErrorKind::ConnectionReset
                                || error.kind() == std::io::ErrorKind::ConnectionAborted
                                || error.raw_os_error() == Some(10053)
                                || error.raw_os_error() == Some(10054) =>
                        {
                            break;
                        }
                        Err(error) => panic!("unexpected loopback peer read error: {error}"),
                    }
                }
            })
            .await
            .expect("SSH loopback worker did not close its socket");
            wait_for_snapshot(&admission, SshConnectionAdmissionSnapshot::default()).await;
        }
    }
}

#[cfg(test)]
mod host_key_prompt_tests {
    use super::*;
    use serde_json::json;
    use sorng_core::events::{AppEventEmitter, DynEventEmitter};
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct RecordingEmitter {
        events: Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl AppEventEmitter for RecordingEmitter {
        fn emit_event(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
            self.events
                .lock()
                .expect("recording emitter mutex poisoned")
                .push((event.to_string(), payload));
            Ok(())
        }
    }

    fn test_service(emitter: DynEventEmitter) -> SshService {
        SshService {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: HashMap::new(),
            shells: HashMap::new(),
            event_emitter: Some(emitter),
            pending_connections: std::sync::Arc::new(StdMutex::new(HashMap::new())),
            connection_admission: SshConnectionAdmission::new(
                SshConnectionAdmissionLimits::default(),
            ),
            establishment_control: None,
            establishment_session_lease: None,
            shell_admission: Arc::new(ShellAdmission::new(DEFAULT_MAX_ACTIVE_SSH_SHELLS)),
            script_executions: new_script_execution_registry(),
        }
    }

    fn test_config() -> SshConnectionConfig {
        serde_json::from_value(json!({
            "host": "example.com",
            "port": 22,
            "username": "tester",
            "password": null,
            "private_key_path": null,
            "private_key_passphrase": null,
            "jump_hosts": [],
            "proxy_config": null,
            "proxy_chain": null,
            "mixed_chain": null,
            "openvpn_config": null,
            "connect_timeout": 15,
            "keep_alive_interval": 30,
            "strict_host_key_checking": true,
            "known_hosts_path": null,
            "totp_secret": null,
            "keyboard_interactive_responses": []
        }))
        .expect("valid ssh config json")
    }

    fn test_host_key_info() -> SshHostKeyInfo {
        SshHostKeyInfo {
            fingerprint: "SHA256:test-fingerprint".to_string(),
            key_type: Some("ssh-ed25519".to_string()),
            key_bits: Some(256),
            public_key: Some("AAAAC3NzaC1lZDI1NTE5AAAAITestKey".to_string()),
        }
    }

    fn clear_pending_prompt(session_id: &str) {
        PENDING_HOST_KEY_PROMPTS
            .lock()
            .expect("pending host-key prompt map poisoned")
            .remove(session_id);
    }

    async fn wait_for_pending_prompt(session_id: &str) {
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let contains_session = PENDING_HOST_KEY_PROMPTS
                    .lock()
                    .expect("pending host-key prompt map poisoned")
                    .contains_key(session_id);
                if contains_session {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("pending host-key prompt never appeared");
    }

    fn respond_to_prompt(session_id: &str, decision: SshHostKeyPromptDecision) {
        let sender = PENDING_HOST_KEY_PROMPTS
            .lock()
            .expect("pending host-key prompt map poisoned")
            .remove(session_id)
            .expect("expected pending host-key prompt sender");
        sender
            .send(decision)
            .expect("decision receiver should still be waiting");
    }

    #[tokio::test]
    async fn prompt_for_host_key_decision_emits_payload_and_accepts_save() {
        clear_pending_prompt("session-accept-save");

        let emitter = Arc::new(RecordingEmitter::default());
        let service = test_service(emitter.clone());
        let config = test_config();
        let session_id = "session-accept-save".to_string();

        let prompt_task = tokio::spawn(async move {
            service
                .prompt_for_host_key_decision_with_timeout(
                    &session_id,
                    &config,
                    &test_host_key_info(),
                    SshHostKeyPromptStatus::FirstUse,
                    Duration::from_secs(1),
                )
                .await
        });

        wait_for_pending_prompt("session-accept-save").await;

        {
            let events = emitter
                .events
                .lock()
                .expect("recording emitter mutex poisoned");
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].0, "ssh://host-key-prompt");
            assert_eq!(events[0].1["session_id"], "session-accept-save");
            assert!(events[0].1.get("host_key_prompt_id").is_none());
            assert_eq!(events[0].1["host"], "example.com");
            assert_eq!(events[0].1["status"], "first_use");
            assert_eq!(events[0].1["fingerprint"], "SHA256:test-fingerprint");
        }

        respond_to_prompt(
            "session-accept-save",
            SshHostKeyPromptDecision::AcceptAndSave,
        );

        assert_eq!(
            prompt_task.await.expect("prompt task should complete"),
            Ok(SshHostKeyPromptDecision::AcceptAndSave),
        );
        clear_pending_prompt("session-accept-save");
    }

    #[tokio::test]
    async fn simultaneous_host_key_prompts_echo_attempt_ids_and_resolve_by_backend_session() {
        let emitter = Arc::new(RecordingEmitter::default());
        let mut prompts = Vec::new();

        for (attempt_id, status) in [
            ("tab-1-attempt-1", SshHostKeyPromptStatus::FirstUse),
            ("tab-2-attempt-1", SshHostKeyPromptStatus::Mismatch),
        ] {
            let service = test_service(emitter.clone());
            let mut config = test_config();
            config.host_key_prompt_id = Some(attempt_id.to_string());
            let session_id = uuid::Uuid::new_v4().to_string();
            let pending_session_id = session_id.clone();
            let task = tokio::spawn(async move {
                service
                    .prompt_for_host_key_decision_with_timeout(
                        &pending_session_id,
                        &config,
                        &test_host_key_info(),
                        status,
                        Duration::from_secs(5),
                    )
                    .await
            });
            wait_for_pending_prompt(&session_id).await;
            prompts.push((session_id, attempt_id, status, task));
        }

        {
            let events = emitter
                .events
                .lock()
                .expect("recording emitter mutex poisoned");
            assert_eq!(events.len(), 2);
            let pending = PENDING_HOST_KEY_PROMPTS
                .lock()
                .expect("pending host-key prompt map poisoned");
            for (session_id, attempt_id, status, task) in &prompts {
                let (event, payload) = events
                    .iter()
                    .find(|(_, payload)| payload["session_id"] == session_id.as_str())
                    .expect("each backend session should emit its own prompt");
                assert_eq!(event, "ssh://host-key-prompt");
                assert_eq!(payload["host_key_prompt_id"], *attempt_id);
                assert_eq!(payload["host"], "example.com");
                assert_eq!(payload["port"], 22);
                assert_eq!(payload["username"], "tester");
                assert_eq!(payload["status"], serde_json::to_value(status).unwrap());
                assert!(pending.contains_key(session_id));
                assert!(!pending.contains_key(*attempt_id));
                assert!(!task.is_finished());
            }
        }

        // Resolve the later tab first; its response must not resolve the first tab.
        let (second_session_id, _, _, second_task) = prompts.pop().unwrap();
        respond_to_prompt(&second_session_id, SshHostKeyPromptDecision::Reject);
        assert_eq!(
            second_task.await.unwrap(),
            Ok(SshHostKeyPromptDecision::Reject)
        );
        let (first_session_id, _, _, first_task) = prompts.pop().unwrap();
        assert!(!first_task.is_finished());
        assert!(PENDING_HOST_KEY_PROMPTS
            .lock()
            .unwrap()
            .contains_key(&first_session_id));
        respond_to_prompt(&first_session_id, SshHostKeyPromptDecision::AcceptOnce);
        assert_eq!(
            first_task.await.unwrap(),
            Ok(SshHostKeyPromptDecision::AcceptOnce)
        );
        let pending = PENDING_HOST_KEY_PROMPTS.lock().unwrap();
        assert!(!pending.contains_key(&first_session_id));
        assert!(!pending.contains_key(&second_session_id));
    }

    #[tokio::test]
    async fn prompt_for_host_key_decision_accept_once_roundtrips() {
        clear_pending_prompt("session-accept-once");

        let emitter = Arc::new(RecordingEmitter::default());
        let service = test_service(emitter);
        let config = test_config();
        let session_id = "session-accept-once".to_string();

        let prompt_task = tokio::spawn(async move {
            service
                .prompt_for_host_key_decision_with_timeout(
                    &session_id,
                    &config,
                    &test_host_key_info(),
                    SshHostKeyPromptStatus::FirstUse,
                    Duration::from_secs(1),
                )
                .await
        });

        wait_for_pending_prompt("session-accept-once").await;
        respond_to_prompt("session-accept-once", SshHostKeyPromptDecision::AcceptOnce);

        assert_eq!(
            prompt_task.await.expect("prompt task should complete"),
            Ok(SshHostKeyPromptDecision::AcceptOnce),
        );
        clear_pending_prompt("session-accept-once");
    }

    #[tokio::test]
    async fn prompt_for_host_key_decision_reject_roundtrips() {
        clear_pending_prompt("session-reject");

        let emitter = Arc::new(RecordingEmitter::default());
        let service = test_service(emitter);
        let config = test_config();
        let session_id = "session-reject".to_string();

        let prompt_task = tokio::spawn(async move {
            service
                .prompt_for_host_key_decision_with_timeout(
                    &session_id,
                    &config,
                    &test_host_key_info(),
                    SshHostKeyPromptStatus::Mismatch,
                    Duration::from_secs(1),
                )
                .await
        });

        wait_for_pending_prompt("session-reject").await;
        respond_to_prompt("session-reject", SshHostKeyPromptDecision::Reject);

        assert_eq!(
            prompt_task.await.expect("prompt task should complete"),
            Ok(SshHostKeyPromptDecision::Reject),
        );
        clear_pending_prompt("session-reject");
    }

    #[tokio::test]
    async fn prompt_for_host_key_decision_times_out_and_clears_pending_entry() {
        clear_pending_prompt("session-timeout");

        let emitter = Arc::new(RecordingEmitter::default());
        let service = test_service(emitter);
        let config = test_config();

        let result = service
            .prompt_for_host_key_decision_with_timeout(
                "session-timeout",
                &config,
                &test_host_key_info(),
                SshHostKeyPromptStatus::FirstUse,
                Duration::from_millis(10),
            )
            .await;

        let error = result.expect_err("prompt should time out without a response");
        assert!(error.contains("timed out"));
        assert!(!PENDING_HOST_KEY_PROMPTS
            .lock()
            .expect("pending host-key prompt map poisoned")
            .contains_key("session-timeout"));
        clear_pending_prompt("session-timeout");
    }

    #[tokio::test]
    async fn pending_host_key_prompt_does_not_starve_service_or_block_cancellation() {
        let emitter = Arc::new(RecordingEmitter::default());
        let state = Arc::new(tokio::sync::Mutex::new(test_service(emitter)));
        let config = test_config();
        let (session_id_tx, session_id_rx) = tokio::sync::oneshot::channel();
        let connecting_state = state.clone();

        let connect_task = tokio::spawn(async move {
            connect_ssh_on_state_with(
                &connecting_state,
                config,
                move |connector, session_id, config, worker_lease| async move {
                    let _worker_lease = worker_lease;
                    session_id_tx
                        .send(session_id.clone())
                        .expect("test should receive provisional session id");
                    connector
                        .prompt_for_host_key_decision_with_timeout(
                            &session_id,
                            &config,
                            &test_host_key_info(),
                            SshHostKeyPromptStatus::FirstUse,
                            Duration::from_secs(30),
                        )
                        .await?;
                    Err("test connection stopped after prompt".to_string())
                },
            )
            .await
        });

        let session_id = session_id_rx
            .await
            .expect("connect task should expose its provisional session id");
        wait_for_pending_prompt(&session_id).await;

        let sessions = tokio::time::timeout(Duration::from_secs(1), async {
            state.lock().await.list_sessions().await
        })
        .await
        .expect("session status should not wait behind a host-key prompt");
        assert!(sessions.is_empty());

        tokio::time::timeout(
            Duration::from_secs(1),
            disconnect_ssh_on_state(&state, &session_id),
        )
        .await
        .expect("disconnect should not wait behind a host-key prompt")
        .expect("pending connection cancellation should succeed");

        let error = tokio::time::timeout(Duration::from_secs(1), connect_task)
            .await
            .expect("cancelled connection should finish promptly")
            .expect("connect task should not panic")
            .expect_err("cancelled connection should fail");
        assert_eq!(error, "SSH connection cancelled");
        assert!(!PENDING_HOST_KEY_PROMPTS
            .lock()
            .expect("pending host-key prompt map poisoned")
            .contains_key(&session_id));
    }
}

impl SshService {
    /// Update running compression statistics after data transfer.
    pub fn update_compression_stats(
        stats: &mut SshCompressionStats,
        direction: &str, // "send" or "recv"
        original_bytes: u64,
        compressed_bytes: u64,
    ) {
        match direction {
            "send" => {
                stats.bytes_sent_uncompressed += original_bytes;
                stats.bytes_sent_compressed += compressed_bytes;
                if stats.bytes_sent_uncompressed > 0 {
                    stats.send_ratio =
                        stats.bytes_sent_compressed as f64 / stats.bytes_sent_uncompressed as f64;
                }
            }
            "recv" => {
                stats.bytes_recv_uncompressed += original_bytes;
                stats.bytes_recv_compressed += compressed_bytes;
                if stats.bytes_recv_uncompressed > 0 {
                    stats.recv_ratio =
                        stats.bytes_recv_compressed as f64 / stats.bytes_recv_uncompressed as f64;
                }
            }
            _ => {}
        }
    }
}

// ── Unit tests for execute_script helper logic ──────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::output_state::{
        is_recording_active, record_output_entry, start_recording_state, stop_recording_state,
        terminal_buffer_snapshot, terminal_buffer_text,
    };
    use crate::ssh::types::ScriptExecutionResult;
    use serde_json::json;

    #[test]
    fn transport_cause_markers_are_fixed_and_preserve_the_existing_error_prefix() {
        for (kind, cause) in [
            (ErrorKind::ConnectionRefused, "connection-refused"),
            (ErrorKind::PermissionDenied, "permission-denied"),
            (ErrorKind::TimedOut, "timed-out"),
            (ErrorKind::AddrNotAvailable, "address-unavailable"),
            (ErrorKind::Other, "other"),
        ] {
            let error = std::io::Error::new(kind, "private-endpoint-and-detail");
            assert_eq!(establishment_transport_cause(&error), cause);
            assert_eq!(
                establishment_transport_error(&error),
                format!("Failed to connect to SSH establishment endpoint: [{cause}] private-endpoint-and-detail")
            );
            assert!(!establishment_transport_cause(&error).contains("private"));
        }
    }

    #[test]
    fn transport_unreachable_markers_use_only_this_platforms_known_codes() {
        #[cfg(windows)]
        let codes = (10051, 10065);
        #[cfg(target_os = "linux")]
        let codes = (101, 113);
        #[cfg(target_os = "macos")]
        let codes = (51, 65);
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        {
            assert_eq!(
                establishment_transport_cause(&std::io::Error::from_raw_os_error(codes.0)),
                "network-unreachable"
            );
            assert_eq!(
                establishment_transport_cause(&std::io::Error::from_raw_os_error(codes.1)),
                "host-unreachable"
            );
        }
        assert_eq!(
            establishment_transport_cause(&std::io::Error::other(
                "[network-unreachable] private-host"
            )),
            "other",
            "free text must never select the marker"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn script_job_blocked_worker_releases_global_service_but_keepsoperation() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let id = connect_fake_service_session(&state).await;
        let gate = Arc::clone(&state.lock().await.sessions[&id].channel_open);
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let working = Arc::clone(&state);
        let task = tokio::spawn(async move {
            execute_script_with_worker(&working, &id, "unused", None, move |job| {
                let _ = started_tx.send(());
                release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                drop(job);
                Ok(ScriptExecutionResult {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit_code: 0,
                    remote_path: String::new(),
                })
            })
            .await
        });
        started_rx.await.unwrap();
        let lock = tokio::time::timeout(Duration::from_millis(250), state.lock()).await;
        let conflict = gate.operation().is_err();
        release_tx.send(()).unwrap();
        assert!(
            lock.is_ok(),
            "blocked remote worker retained global SSH service guard"
        );
        assert!(
            conflict,
            "same-session native operations must remain serialized"
        );
        drop(lock);
        task.await.unwrap().unwrap();
        assert!(gate.operation().is_ok());
    }

    #[tokio::test]
    async fn script_job_dropped_unrun_preserves_mode_timeout_pause_and_original_actor() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let id = connect_fake_service_session(&state).await;
        let mut service = state.lock().await;
        let session = service.sessions[&id].session.clone();
        let gate = Arc::clone(&service.sessions[&id].channel_open);
        session.set_blocking(false);
        session.set_timeout(1234);
        let mut job = service
            .prepare_script_execution(&id, "unused", None)
            .unwrap();
        let pause = Arc::new(AtomicUsize::new(1));
        job.shell_pause = ShellIoPause(Some(Arc::clone(&pause)));
        assert!(gate.operation().is_err());
        assert!(!session.is_blocking());
        assert_eq!(session.timeout(), 1234);
        // Removing the service map entry must not retarget or release the old
        // operation before its original worker/job is dropped.
        service.sessions.remove(&id);
        assert!(gate.operation().is_err());
        drop(job);
        assert_eq!(pause.load(Ordering::Acquire), 0);
        assert!(!session.is_blocking());
        assert_eq!(session.timeout(), 1234);
        assert!(gate.operation().is_ok());
    }

    #[tokio::test]
    async fn command_job_prepare_releases_global_service_and_keeps_operation_until_dropped() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let id = connect_fake_service_session(&state).await;
        let gate = Arc::clone(&state.lock().await.sessions[&id].channel_open);
        let job = {
            let mut service = state.lock().await;
            service
                .prepare_command_execution(&id, "uptime".into(), Some(500), 1024, None)
                .unwrap()
        };
        // Stats-style exec: the service registry is free while the job is
        // pending, but the per-session native operation stays serialized.
        let lock = tokio::time::timeout(Duration::from_millis(250), state.lock()).await;
        assert!(
            lock.is_ok(),
            "pending exec job retained the global SSH service guard"
        );
        assert!(gate.operation().is_err());
        drop(lock);
        drop(job);
        assert!(gate.operation().is_ok());
    }

    #[tokio::test]
    async fn command_exec_failure_is_isolated_from_session_state() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let id = connect_fake_service_session(&state).await;
        let (session, gate) = {
            let service = state.lock().await;
            (
                service.sessions[&id].session.clone(),
                Arc::clone(&service.sessions[&id].channel_open),
            )
        };
        session.set_blocking(false);
        session.set_timeout(777);
        // The fake session is not connected, so the exec cannot open a channel.
        let result = execute_command_on_state(&state, &id, "uptime".into(), Some(500)).await;
        assert!(result.is_err());
        let service = state.lock().await;
        assert!(
            service.sessions.contains_key(&id),
            "failed stats exec removed the session"
        );
        assert!(!session.is_blocking(), "blocking mode not restored");
        assert_eq!(session.timeout(), 0);
        // The unconnected fake session fails with a socket-class error. A
        // hard transport failure on an auxiliary exec must neither poison the
        // channel gate nor hold its permit: the shell and later execs keep
        // working and the shell reader alone decides if the transport died.
        assert!(
            gate.operation().is_ok(),
            "aux exec transport failure poisoned the channel gate"
        );
    }

    #[test]
    fn script_job_mode_timeout_restore_on_success_and_unwind() {
        for panic in [false, true] {
            let session = Session::new().unwrap();
            session.set_blocking(false);
            session.set_timeout(4321);
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _restore = ScriptSessionMode::enter(&session);
                assert!(session.is_blocking());
                session.set_timeout(17);
                assert!(session.clone().is_blocking());
                if panic {
                    panic!("synthetic worker failure");
                }
            }));
            assert_eq!(outcome.is_err(), panic);
            assert!(!session.is_blocking());
            assert_eq!(session.timeout(), 4321);
        }
    }

    #[tokio::test]
    async fn script_job_expired_before_upload_does_not_open_native_channel() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let id = connect_fake_service_session(&state).await;
        let mut service = state.lock().await;
        let session = service.sessions[&id].session.clone();
        let gate = Arc::clone(&service.sessions[&id].channel_open);
        session.set_blocking(false);
        session.set_timeout(71);
        let mut job = service
            .prepare_script_execution(&id, "unused", None)
            .unwrap();
        job.deadline = Instant::now() - Duration::from_secs(1);
        assert!(job
            .run()
            .unwrap_err()
            .contains("timed out before execution"));
        assert!(!session.is_blocking());
        assert_eq!(session.timeout(), 71);
        assert!(
            gate.operation().is_ok(),
            "expired queue entry opened/poisoned a native channel"
        );
    }

    #[test]
    fn script_job_pause_retains_queued_shell_input_and_resize_but_close_wins() {
        let (sender, mut receiver) = shell_mailbox(ShellMailboxLimits::default());
        sender
            .send(SshShellCommand::Input("queued".into()))
            .unwrap();
        sender.send(SshShellCommand::Resize(100, 30)).unwrap();
        let suspended = AtomicUsize::new(1);
        let barrier = StdMutex::new(());
        assert!(matches!(
            shell_io_tick(|| receiver.close_requested(), &suspended, &barrier).unwrap(),
            ShellIoTick::Paused
        ));
        suspended.store(0, Ordering::Release);
        let tick = shell_io_tick(|| receiver.close_requested(), &suspended, &barrier).unwrap();
        assert!(matches!(tick, ShellIoTick::Ready(_)));
        assert_eq!(receiver.take_latest_resize(), Some((100, 30)));
        assert_eq!(receiver.drain_input_tick(1, 128).len(), 1);
        drop(tick);
        let held = barrier.lock().unwrap();
        sender.send(SshShellCommand::Close).unwrap();
        suspended.store(1, Ordering::Release);
        assert!(matches!(
            shell_io_tick(|| receiver.close_requested(), &suspended, &barrier).unwrap(),
            ShellIoTick::Close
        ));
        drop(held);
    }

    #[test]
    fn script_job_worker_waits_for_native_shell_tick_before_changing_shared_mode() {
        let session = Session::new().unwrap();
        session.set_blocking(false);
        session.set_timeout(321);
        let barrier = Arc::new(StdMutex::new(()));
        let suspended = Arc::new(AtomicUsize::new(0));
        let active_tick = shell_io_tick(|| false, &suspended, &barrier).unwrap();
        assert!(matches!(active_tick, ShellIoTick::Ready(_)));
        suspended.store(1, Ordering::Release);
        let worker_session = session.clone();
        let worker_barrier = Arc::clone(&barrier);
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _barrier = worker_barrier.lock().unwrap();
            let _mode = ScriptSessionMode::enter(&worker_session);
            worker_session.set_timeout(77);
            started_tx.send(()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        });
        assert!(started_rx.try_recv().is_err());
        assert!(
            !session.is_blocking(),
            "worker changed mode while shell tick owned native I/O"
        );
        assert_eq!(session.timeout(), 321);
        drop(active_tick);
        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(session.is_blocking());
        assert!(matches!(
            shell_io_tick(|| false, &suspended, &barrier).unwrap(),
            ShellIoTick::Paused
        ));
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(!session.is_blocking());
        assert_eq!(session.timeout(), 321);
        suspended.store(0, Ordering::Release);
        assert!(matches!(
            shell_io_tick(|| false, &suspended, &barrier).unwrap(),
            ShellIoTick::Ready(_)
        ));
    }

    #[test]
    fn script_job_upload_timeout_uses_remaining_absolute_deadline() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(5);
        assert_eq!(script_timeout_ms(deadline, now).unwrap(), 5000);
        assert_eq!(
            script_timeout_ms(deadline, now + Duration::from_secs(4)).unwrap(),
            1000
        );
        assert!(script_timeout_ms(deadline, deadline).is_err());
        assert_eq!(
            script_timeout_ms(deadline, deadline - Duration::from_nanos(1)).unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn forward_relay_poisoned_session_rejects_every_public_runtime_opener() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let id = connect_fake_service_session(&state).await;
        let mut service = state.lock().await;
        let gate = Arc::clone(&service.sessions[&id].channel_open);
        let cancelled = AtomicBool::new(false);
        assert!(gate
            .open::<()>(&cancelled, Instant::now() + Duration::from_secs(1), || {
                cancelled.store(true, Ordering::Release);
                Ok(None)
            })
            .is_err());
        assert!(!service.is_session_alive(&id));
        let emitter: DynEventEmitter = Arc::new(RecordingScriptEmitter::default());
        service.event_emitter = Some(Arc::clone(&emitter));
        let errors = [
            service
                .execute_command(&id, "unused".into(), None)
                .await
                .unwrap_err(),
            service
                .execute_command_interactive(&id, "unused".into())
                .await
                .unwrap_err(),
            service.start_shell(&id, emitter).await.unwrap_err(),
            service.list_directory(&id, "/unused").await.unwrap_err(),
            service
                .upload_file(&id, "unused", "/unused")
                .await
                .unwrap_err(),
            service
                .download_file(&id, "/unused", "unused")
                .await
                .unwrap_err(),
            service
                .transfer_file_scp(&id, "unused", "/unused", TransferDirection::Upload)
                .await
                .unwrap_err(),
            service
                .transfer_file_scp(&id, "unused", "/unused", TransferDirection::Download)
                .await
                .unwrap_err(),
            service
                .execute_script(&id, "unused", None)
                .await
                .unwrap_err(),
            service
                .execute_script_stream(&id, "unused", None, None)
                .unwrap_err(),
        ];
        for error in errors {
            assert!(error.contains("reconnect"), "{error}");
        }
        for direction in [
            PortForwardDirection::Local,
            PortForwardDirection::Dynamic,
            PortForwardDirection::Remote,
        ] {
            let mut config = forward_config("127.0.0.1", false);
            config.direction = direction;
            assert!(service
                .setup_port_forward(&id, config)
                .await
                .unwrap_err()
                .contains("reconnect"));
        }
        assert!(service.sessions[&id].port_forwards.is_empty());
        assert!(service.script_executions.lock().unwrap().is_empty());
        assert!(service.shells.is_empty());
    }

    #[tokio::test]
    async fn forward_relay_tunnel_only_session_is_nonblocking_even_when_channel_open_fails() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let peer = tokio::net::TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (local, _) = listener.accept().await.unwrap();
        let session = Session::new().unwrap();
        assert!(session.is_blocking(), "tunnel-only sessions start blocking");
        // No SSH server or credentials: opening a channel must fail, but the
        // actual production entry point must first set nonblocking mode and
        // never restore blocking on this shared session when its worker ends.
        let result = SshService::handle_local_forward_connection(
            local,
            session.clone(),
            Arc::new(ChannelOpenGate::default()),
            "127.0.0.1",
            3389,
            Duration::from_millis(50),
        )
        .await;
        assert!(result.is_err());
        assert!(!session.is_blocking());
        drop(peer);
    }

    fn credential_input_fixture() -> (
        SshServiceState,
        super::super::shell_runtime::ShellMailboxReceiver,
    ) {
        let (sender, receiver) = shell_mailbox(ShellMailboxLimits::default());
        let mut service = empty_test_service();
        service.shells.insert(
            "session".into(),
            SshShellHandle {
                id: "captured-shell".into(),
                sender,
                thread: std::thread::spawn(|| {}),
                suspend_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                native_io: Arc::default(),
                completion: ShellCompletion::new(),
                generation: 1,
            },
        );
        (Arc::new(tokio::sync::Mutex::new(service)), receiver)
    }

    #[tokio::test]
    async fn reviewed_line_is_bound_to_one_shell_and_has_one_enter() {
        let (state, mut receiver) = credential_input_fixture();
        let mut service = state.lock().await;
        let (stop, wait) = std::sync::mpsc::channel::<()>();
        service.shells.get_mut("session").unwrap().thread = std::thread::spawn(move || {
            let _ = wait.recv();
        });
        for (shell, text) in [
            ("stale-shell", "uptime"),
            ("captured-shell", "uptime\nwhoami"),
        ] {
            assert!(service
                .submit_reviewed_line("session", shell, text.into())
                .await
                .is_err());
            assert!(receiver.try_recv_input().is_none());
        }
        service
            .submit_reviewed_line("session", "captured-shell", "uptime".into())
            .await
            .unwrap();
        assert!(
            matches!(receiver.try_recv_input(), Some(SshShellCommand::Input(value)) if value == "uptime\r")
        );
        assert!(receiver.try_recv_input().is_none());
        drop(stop);
    }

    #[tokio::test]
    async fn credential_input_rejects_shell_replaced_while_waiting_for_service_lock() {
        let (state, mut receiver) = credential_input_fixture();
        let mut guard = state.lock().await;
        let queued_state = Arc::clone(&state);
        let (started, waiting) = tokio::sync::oneshot::channel();
        let pending = tokio::spawn(async move {
            started.send(()).unwrap();
            let mut service = queued_state.lock().await;
            service.send_shell_bound_secret_input(
                "session",
                "captured-shell",
                zeroize::Zeroizing::new("private".into()),
                None,
            )
        });
        waiting.await.unwrap();
        guard.shells.get_mut("session").unwrap().id = "replacement-shell".into();
        drop(guard);
        assert!(pending
            .await
            .unwrap()
            .unwrap_err()
            .contains("shell changed"));
        assert!(receiver.try_recv_input().is_none());
    }

    #[tokio::test]
    async fn credential_input_rejects_expiry_and_missing_binding_without_queueing() {
        let (state, mut receiver) = credential_input_fixture();
        let mut service = state.lock().await;
        let now = Utc::now().timestamp_millis();
        for (shell_id, validity) in [
            ("", None),
            (
                "captured-shell",
                Some(SshCredentialInputValidity {
                    starts: 0,
                    expires: now,
                }),
            ),
            (
                "captured-shell",
                Some(SshCredentialInputValidity {
                    starts: now + 60_000,
                    expires: now + 120_000,
                }),
            ),
        ] {
            assert!(service
                .send_shell_bound_secret_input(
                    "session",
                    shell_id,
                    zeroize::Zeroizing::new("123456".into()),
                    validity
                )
                .is_err());
            assert!(receiver.try_recv_input().is_none());
        }
        service
            .send_shell_bound_secret_input(
                "session",
                "captured-shell",
                zeroize::Zeroizing::new("123456".into()),
                Some(SshCredentialInputValidity {
                    starts: now,
                    expires: now + 60_000,
                }),
            )
            .unwrap();
        assert!(
            matches!(receiver.try_recv_input(), Some(SshShellCommand::SecretInput(value)) if value.as_str() == "123456")
        );
        service
            .send_shell_input("session", "ordinary\n".into())
            .await
            .unwrap();
        assert!(
            matches!(receiver.try_recv_input(), Some(SshShellCommand::Input(value)) if value == "ordinary\n")
        );
    }

    #[test]
    fn credential_input_validity_boundaries_and_malformed_metadata() {
        let validity = SshCredentialInputValidity {
            starts: 100,
            expires: 200,
        };
        assert!(validity.assert_current(99).is_err());
        assert!(validity.assert_current(100).is_ok());
        assert!(validity.assert_current(199).is_ok());
        assert!(validity.assert_current(200).is_err());
        assert!(SshCredentialInputValidity {
            starts: -1,
            expires: 200
        }
        .assert_current(100)
        .is_err());
        for value in [
            json!({"starts": 1}),
            json!({"starts": 1.5, "expires": 2}),
            json!({"starts": "1", "expires": 2}),
        ] {
            assert!(serde_json::from_value::<SshCredentialInputValidity>(value).is_err());
        }
    }

    fn output_deadline() -> Instant {
        Instant::now() + Duration::from_secs(1)
    }

    #[test]
    fn script_output_accepts_exact_combined_limit() {
        let cancellation = Arc::new(AtomicBool::new(false));
        let output = read_script_output_bounded(
            std::io::Cursor::new(b"abc".to_vec()),
            std::io::Cursor::new(b"de".to_vec()),
            5,
            output_deadline(),
            cancellation,
        )
        .expect("the exact combined limit must be accepted");

        assert_eq!(output.0, b"abc");
        assert_eq!(output.1, b"de");
    }

    #[test]
    fn script_output_overflow_returns_only_the_fixed_limit_error() {
        let secret = b"secret-output".to_vec();
        let error = read_script_output_bounded(
            std::io::Cursor::new(secret.clone()),
            std::io::Cursor::new(Vec::new()),
            secret.len() - 1,
            output_deadline(),
            Arc::new(AtomicBool::new(false)),
        )
        .expect_err("output beyond the combined limit must fail");

        assert_eq!(error, ScriptOutputReadError::OutputLimitExceeded);
        assert_eq!(error.user_message(), SCRIPT_OUTPUT_LIMIT_ERROR);
        assert!(!error.user_message().contains("secret-output"));
    }

    #[test]
    fn script_output_drains_stderr_independently() {
        let output = read_script_output_bounded(
            std::io::Cursor::new(Vec::new()),
            std::io::Cursor::new(b"stderr-only".to_vec()),
            64,
            output_deadline(),
            Arc::new(AtomicBool::new(false)),
        )
        .expect("stderr should be drained even when stdout is empty");

        assert!(output.0.is_empty());
        assert_eq!(output.1, b"stderr-only");
    }

    #[test]
    fn script_output_keeps_binary_bytes_bounded_and_utf8_safe() {
        let binary = vec![0xff, 0xfe, b'a', 0x00];
        let output = read_script_output_bounded(
            std::io::Cursor::new(binary.clone()),
            std::io::Cursor::new(Vec::new()),
            binary.len(),
            output_deadline(),
            Arc::new(AtomicBool::new(false)),
        )
        .expect("binary output within the limit should be retained");

        assert_eq!(output.0, binary);
        assert_eq!(String::from_utf8_lossy(&output.0), "\u{fffd}\u{fffd}a\0");
    }

    struct CancellingReader {
        inner: std::io::Cursor<Vec<u8>>,
        cancellation: Arc<AtomicBool>,
    }

    impl Read for CancellingReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            let count = std::io::Read::read(&mut self.inner, buffer)?;
            if count > 0 {
                self.cancellation.store(true, Ordering::Release);
            }
            Ok(count)
        }
    }

    #[test]
    fn script_output_cancellation_stops_both_readers() {
        let cancellation = Arc::new(AtomicBool::new(false));
        let error = read_script_output_bounded(
            CancellingReader {
                inner: std::io::Cursor::new(vec![b'x'; 32]),
                cancellation: Arc::clone(&cancellation),
            },
            std::io::Cursor::new(vec![b'y'; 32]),
            128,
            output_deadline(),
            cancellation,
        )
        .expect_err("shared cancellation must stop output collection");

        assert_eq!(error, ScriptOutputReadError::Cancelled);
    }

    // ── Streaming script execution ──────────────────────────────────────

    #[derive(Default)]
    struct RecordingSink {
        chunks: StdMutex<Vec<(ScriptOutputStreamKind, String)>>,
    }

    impl ScriptChunkSink for RecordingSink {
        fn emit_chunk(&self, stream: ScriptOutputStreamKind, data: String) {
            self.chunks
                .lock()
                .expect("recording sink poisoned")
                .push((stream, data));
        }
    }

    impl RecordingSink {
        fn text(&self, wanted: ScriptOutputStreamKind) -> String {
            self.chunks
                .lock()
                .expect("recording sink poisoned")
                .iter()
                .filter(|(stream, _)| *stream == wanted)
                .map(|(_, data)| data.as_str())
                .collect()
        }

        fn len(&self) -> usize {
            self.chunks.lock().expect("recording sink poisoned").len()
        }
    }

    #[derive(Default)]
    struct RecordingScriptEmitter {
        events: StdMutex<Vec<(String, serde_json::Value)>>,
    }

    impl sorng_core::events::AppEventEmitter for RecordingScriptEmitter {
        fn emit_event(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
            self.events
                .lock()
                .expect("recording emitter poisoned")
                .push((event.to_string(), payload));
            Ok(())
        }
    }

    impl RecordingScriptEmitter {
        fn events(&self) -> Vec<(String, serde_json::Value)> {
            self.events
                .lock()
                .expect("recording emitter poisoned")
                .clone()
        }
    }

    /// Yields `step` bytes per read so multi-byte tokens straddle reads.
    struct DribbleReader {
        data: Vec<u8>,
        offset: usize,
        step: usize,
    }

    impl Read for DribbleReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            if self.offset >= self.data.len() {
                return Ok(0);
            }
            let end = (self.offset + self.step).min(self.data.len());
            let count = (end - self.offset).min(buffer.len());
            buffer[..count].copy_from_slice(&self.data[self.offset..self.offset + count]);
            self.offset += count;
            Ok(count)
        }
    }

    fn stream_deadline() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }

    #[test]
    fn script_stream_sentinel_filter_holds_only_sentinel_shaped_tail() {
        let mut filter = ScriptSentinelFilter::default();
        assert_eq!(filter.push(b"hello\n"), b"hello\n");
        // A partial ordinary line is released immediately (progress output).
        assert_eq!(filter.push(b"loading 50%"), b"loading 50%");
        // Blank lines are held until a real line follows them.
        assert_eq!(filter.push(b"\n\n"), b"");
        assert_eq!(filter.push(b"done\n"), b"\n\ndone\n");
        // A sentinel prefix split across reads never leaks.
        assert_eq!(filter.push(b"\n__S"), b"");
        assert_eq!(filter.push(b"ORNG_EXIT:4"), b"");
        assert_eq!(filter.push(b"2\n"), b"");
        let (tail, code) = filter.finish();
        assert!(tail.is_empty(), "sentinel tail leaked: {tail:?}");
        assert_eq!(code, Some(42));
    }

    #[test]
    fn script_stream_sentinel_filter_releases_everything_without_sentinel() {
        let mut filter = ScriptSentinelFilter::default();
        assert_eq!(filter.push(b"a\n\n"), b"a\n");
        let (tail, code) = filter.finish();
        assert_eq!(tail, b"\n");
        assert_eq!(code, None);
    }

    #[test]
    fn script_stream_strips_sentinel_split_across_chunks() {
        let sink = RecordingSink::default();
        let stdout = DribbleReader {
            data: b"hello\nworld\n\n__SORNG_EXIT:7\n".to_vec(),
            offset: 0,
            step: 3,
        };
        let outcome = stream_script_output_bounded(
            stdout,
            std::io::Cursor::new(Vec::new()),
            SCRIPT_OUTPUT_LIMIT_BYTES,
            stream_deadline(),
            Arc::new(AtomicBool::new(false)),
            &sink,
        );

        assert_eq!(outcome.error, None);
        assert_eq!(outcome.sentinel_exit_code, Some(7));
        assert_eq!(sink.text(ScriptOutputStreamKind::Stdout), "hello\nworld\n");
        assert_eq!(outcome.stdout_bytes, "hello\nworld\n".len() as u64);
        for (_, data) in sink.chunks.lock().unwrap().iter() {
            assert!(
                !data.contains("__SORNG"),
                "sentinel leaked into chunk {data:?}"
            );
        }
    }

    #[test]
    fn script_stream_emits_ordered_sequence_across_interleaved_streams() {
        let emitter = Arc::new(RecordingScriptEmitter::default());
        let sink = ScriptEventSink::new(
            emitter.clone() as DynEventEmitter,
            "exec-1".to_string(),
            "sess-1".to_string(),
        );
        let stdout = DribbleReader {
            data: b"out-1\nout-2\nout-3\n__SORNG_EXIT:0\n".to_vec(),
            offset: 0,
            step: 4,
        };
        let stderr = DribbleReader {
            data: b"err-1\nerr-2\n".to_vec(),
            offset: 0,
            step: 4,
        };
        let outcome = stream_script_output_bounded(
            stdout,
            stderr,
            SCRIPT_OUTPUT_LIMIT_BYTES,
            stream_deadline(),
            Arc::new(AtomicBool::new(false)),
            &sink,
        );
        assert_eq!(outcome.error, None);
        assert_eq!(outcome.sentinel_exit_code, Some(0));

        let events = emitter.events();
        assert!(!events.is_empty());
        let mut stdout_text = String::new();
        let mut stderr_text = String::new();
        for (index, (name, payload)) in events.iter().enumerate() {
            assert_eq!(name, SSH_SCRIPT_OUTPUT_EVENT);
            let chunk: ScriptOutputChunk =
                serde_json::from_value(payload.clone()).expect("chunk payload shape");
            assert_eq!(
                chunk.sequence, index as u64,
                "sequence must follow emission order"
            );
            assert_eq!(chunk.execution_id, "exec-1");
            assert_eq!(chunk.session_id, "sess-1");
            match chunk.stream {
                ScriptOutputStreamKind::Stdout => stdout_text.push_str(&chunk.data),
                ScriptOutputStreamKind::Stderr => stderr_text.push_str(&chunk.data),
            }
        }
        assert_eq!(stdout_text, "out-1\nout-2\nout-3\n");
        assert_eq!(stderr_text, "err-1\nerr-2\n");
        assert_eq!(outcome.stderr_bytes, stderr_text.len() as u64);
        // Wire format is snake_case with a lowercase stream tag.
        let first = &events[0].1;
        assert!(first.get("execution_id").is_some());
        assert!(matches!(
            first.get("stream").and_then(|v| v.as_str()),
            Some("stdout") | Some("stderr")
        ));
    }

    #[test]
    fn script_stream_caps_chunks_and_coalesces_small_reads() {
        let sink = RecordingSink::default();
        let line_count = 20_000; // 40 KB of "a\n"
        let payload: Vec<u8> = b"a\n".repeat(line_count);
        let outcome = stream_script_output_bounded(
            std::io::Cursor::new(payload.clone()),
            DribbleReader {
                data: b"e\n".repeat(200),
                offset: 0,
                step: 1,
            },
            SCRIPT_OUTPUT_LIMIT_BYTES,
            stream_deadline(),
            Arc::new(AtomicBool::new(false)),
            &sink,
        );
        assert_eq!(outcome.error, None);
        let chunks = sink.chunks.lock().unwrap();
        let stdout_chunks: Vec<&String> = chunks
            .iter()
            .filter(|(s, _)| *s == ScriptOutputStreamKind::Stdout)
            .map(|(_, d)| d)
            .collect();
        let stderr_chunks: Vec<&String> = chunks
            .iter()
            .filter(|(s, _)| *s == ScriptOutputStreamKind::Stderr)
            .map(|(_, d)| d)
            .collect();
        assert!(stdout_chunks.len() >= 3, "40 KB must split into ≥3 chunks");
        for data in &stdout_chunks {
            assert!(
                data.len() <= SCRIPT_STREAM_CHUNK_BYTES + 3,
                "chunk exceeds cap: {}",
                data.len()
            );
        }
        let stdout_total: usize = stdout_chunks.iter().map(|d| d.len()).sum();
        assert_eq!(stdout_total, payload.len());
        // 400 one-byte reads inside the 16 ms window coalesce into few events.
        assert!(
            stderr_chunks.len() < 40,
            "one-byte reads were not coalesced: {} events",
            stderr_chunks.len()
        );
        assert_eq!(stderr_chunks.iter().map(|d| d.len()).sum::<usize>(), 400);
    }

    #[test]
    fn script_stream_budget_overflow_reports_limit_error_and_keeps_prefix() {
        let sink = RecordingSink::default();
        let outcome = stream_script_output_bounded(
            DribbleReader {
                data: b"line-1\nline-2\nline-3\n".to_vec(),
                offset: 0,
                step: 7,
            },
            std::io::Cursor::new(Vec::new()),
            15,
            stream_deadline(),
            Arc::new(AtomicBool::new(false)),
            &sink,
        );
        assert_eq!(
            outcome.error,
            Some(ScriptOutputReadError::OutputLimitExceeded)
        );
        assert_eq!(outcome.sentinel_exit_code, None);
        // Bytes accepted within the budget are still delivered.
        assert_eq!(
            sink.text(ScriptOutputStreamKind::Stdout),
            "line-1\nline-2\n"
        );
    }

    #[test]
    fn script_stream_cancel_stops_both_readers() {
        let cancellation = Arc::new(AtomicBool::new(false));
        let sink = RecordingSink::default();
        let outcome = stream_script_output_bounded(
            CancellingReader {
                inner: std::io::Cursor::new(vec![b'x'; 32]),
                cancellation: Arc::clone(&cancellation),
            },
            std::io::Cursor::new(vec![b'y'; 32]),
            SCRIPT_OUTPUT_LIMIT_BYTES,
            stream_deadline(),
            cancellation,
            &sink,
        );
        assert_eq!(outcome.error, Some(ScriptOutputReadError::Cancelled));
        assert_eq!(outcome.sentinel_exit_code, None);
    }

    struct NeverReadyReader;

    impl Read for NeverReadyReader {
        fn read(&mut self, _buffer: &mut [u8]) -> std::io::Result<usize> {
            Err(std::io::Error::from(ErrorKind::WouldBlock))
        }
    }

    #[test]
    fn script_stream_deadline_stops_readers() {
        let sink = RecordingSink::default();
        let outcome = stream_script_output_bounded(
            NeverReadyReader,
            NeverReadyReader,
            SCRIPT_OUTPUT_LIMIT_BYTES,
            Instant::now() + Duration::from_millis(30),
            Arc::new(AtomicBool::new(false)),
            &sink,
        );
        assert_eq!(outcome.error, Some(ScriptOutputReadError::DeadlineExceeded));
        assert_eq!(sink.len(), 0);
    }

    fn registry_with(execution_id: &str) -> (ScriptExecutionRegistry, Arc<AtomicBool>) {
        let registry = new_script_execution_registry();
        let flag = Arc::new(AtomicBool::new(false));
        registry
            .lock()
            .unwrap()
            .insert(execution_id.to_string(), Arc::clone(&flag));
        (registry, flag)
    }

    #[test]
    fn script_worker_guard_resumes_shell_io_deregisters_and_emits_finished() {
        let emitter = Arc::new(RecordingScriptEmitter::default());
        let suspend_count = Arc::new(AtomicUsize::new(1));
        let (registry, _flag) = registry_with("exec-9");

        let guard = ScriptWorkerGuard {
            registry: Arc::clone(&registry),
            execution_id: "exec-9".to_string(),
            session_id: "sess-9".to_string(),
            emitter: emitter.clone() as DynEventEmitter,
            shell_pause: ShellIoPause(Some(Arc::clone(&suspend_count))),
            started: Instant::now(),
            finished: Some(ScriptExecutionFinished {
                execution_id: "exec-9".to_string(),
                session_id: "sess-9".to_string(),
                exit_code: Some(3),
                stdout_bytes: 10,
                stderr_bytes: 2,
                truncated: false,
                duration_ms: 5,
                error: None,
            }),
        };
        drop(guard);

        assert_eq!(
            suspend_count.load(Ordering::Acquire),
            0,
            "shell IO not resumed"
        );
        assert!(
            registry.lock().unwrap().is_empty(),
            "execution not deregistered"
        );
        let events = emitter.events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, SSH_SCRIPT_FINISHED_EVENT);
        let finished: ScriptExecutionFinished =
            serde_json::from_value(events[0].1.clone()).expect("finished payload shape");
        assert_eq!(finished.exit_code, Some(3));
        assert!(
            events[0].1.get("error").is_none(),
            "error must be omitted when None"
        );
    }

    #[test]
    fn script_worker_guard_emits_failure_when_worker_dies_before_finishing() {
        let emitter = Arc::new(RecordingScriptEmitter::default());
        let suspend_count = Arc::new(AtomicUsize::new(2));
        let (registry, _flag) = registry_with("exec-panic");

        let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = ScriptWorkerGuard {
                registry: Arc::clone(&registry),
                execution_id: "exec-panic".to_string(),
                session_id: "sess".to_string(),
                emitter: emitter.clone() as DynEventEmitter,
                shell_pause: ShellIoPause(Some(Arc::clone(&suspend_count))),
                started: Instant::now(),
                finished: None,
            };
            panic!("simulated worker panic");
        }));
        assert!(run.is_err());

        assert_eq!(suspend_count.load(Ordering::Acquire), 1);
        assert!(registry.lock().unwrap().is_empty());
        let events = emitter.events();
        assert_eq!(events.len(), 1);
        let finished: ScriptExecutionFinished =
            serde_json::from_value(events[0].1.clone()).expect("finished payload shape");
        assert_eq!(finished.exit_code, None);
        assert!(finished.error.is_some());
    }

    #[test]
    fn shell_io_pause_guard_resumes_when_dropped_unrun() {
        let suspend_count = Arc::new(AtomicUsize::new(1));
        let pause = ShellIoPause(Some(Arc::clone(&suspend_count)));
        let closure = move || {
            let _keep = &pause;
        };
        drop(closure);
        assert_eq!(suspend_count.load(Ordering::Acquire), 0);
    }

    #[test]
    fn cancel_script_execution_flags_only_known_executions() {
        let service = empty_test_service();
        let flag = Arc::new(AtomicBool::new(false));
        service
            .script_executions
            .lock()
            .unwrap()
            .insert("running".to_string(), Arc::clone(&flag));

        assert!(!service.cancel_script_execution("unknown"));
        assert!(!flag.load(Ordering::Acquire));
        assert!(service.cancel_script_execution("running"));
        assert!(flag.load(Ordering::Acquire));
    }

    #[test]
    fn execute_script_stream_rejects_missing_session_emitter_and_bad_ids() {
        let mut service = empty_test_service();
        assert_eq!(
            service.execute_script_stream("missing", "echo hi", None, None),
            Err("No event emitter configured".to_string())
        );

        let emitter = Arc::new(RecordingScriptEmitter::default());
        service.event_emitter = Some(emitter.clone() as DynEventEmitter);
        assert_eq!(
            service.execute_script_stream("missing", "echo hi", None, None),
            Err("Session not found".to_string())
        );
        assert_eq!(
            service.execute_script_stream("missing", "echo hi", None, Some("bad id!".into())),
            Err("Invalid script execution id".to_string())
        );
        assert!(service.script_executions.lock().unwrap().is_empty());
        assert!(emitter.events().is_empty());
    }

    #[test]
    fn validate_script_execution_id_generates_or_accepts_safe_ids() {
        let generated = validate_script_execution_id(None).unwrap();
        assert!(Uuid::parse_str(&generated).is_ok());
        assert_eq!(
            validate_script_execution_id(Some(String::new())).map(|id| id.len()),
            Ok(36)
        );
        assert_eq!(
            validate_script_execution_id(Some("run_1-a".into())),
            Ok("run_1-a".to_string())
        );
        assert!(validate_script_execution_id(Some("x".repeat(129))).is_err());
    }

    fn empty_test_service() -> SshService {
        SshService {
            sessions: HashMap::new(),
            session_admission_leases: HashMap::new(),
            connection_pool: HashMap::new(),
            known_hosts: HashMap::new(),
            shells: HashMap::new(),
            event_emitter: None,
            pending_connections: std::sync::Arc::new(StdMutex::new(HashMap::new())),
            connection_admission: SshConnectionAdmission::new(
                SshConnectionAdmissionLimits::default(),
            ),
            establishment_control: None,
            establishment_session_lease: None,
            shell_admission: Arc::new(ShellAdmission::new(DEFAULT_MAX_ACTIVE_SSH_SHELLS)),
            script_executions: new_script_execution_registry(),
        }
    }

    fn tcp_test_config() -> SshConnectionConfig {
        serde_json::from_value(json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "tester",
            "password": null,
            "private_key_path": null,
            "private_key_passphrase": null,
            "jump_hosts": [],
            "proxy_config": null,
            "proxy_chain": null,
            "mixed_chain": null,
            "openvpn_config": null,
            "connect_timeout": 15,
            "keep_alive_interval": 30,
            "strict_host_key_checking": false,
            "known_hosts_path": null,
            "totp_secret": null,
            "keyboard_interactive_responses": []
        }))
        .expect("valid SSH test config")
    }

    async fn connect_fake_service_session(state: &SshServiceState) -> String {
        connect_ssh_on_state_with(
            state,
            tcp_test_config(),
            |_connector, session_id, config, worker_lease| async move {
                let _worker_lease = worker_lease;
                let session = ssh2::Session::new()
                    .map_err(|error| format!("failed to create test SSH session: {error}"))?;
                Ok(EstablishedSshConnection {
                    session_id: session_id.clone(),
                    session: Some(SshSession {
                        route_health: Default::default(),
                        selected_health_proxy_index: 0,
                        id: session_id,
                        session,
                        channel_open: Arc::new(ChannelOpenGate::default()),
                        config,
                        connected_at: Utc::now(),
                        last_activity: Utc::now(),
                        port_forwards: HashMap::new(),
                        keep_alive_handle: None,
                        intermediate_sessions: Vec::new(),
                        bridge_handles: Vec::new(),
                        compression_stats: SshCompressionStats::default(),
                    }),
                    cleanup_session_lease: None,
                })
            },
        )
        .await
        .expect("fake SSH session should be adopted")
    }

    fn install_stalled_shell(service: &mut SshService, session_id: &str) -> Arc<AtomicBool> {
        let (sender, receiver) = shell_mailbox(ShellMailboxLimits::default());
        let completion = ShellCompletion::new();
        let lease = service
            .shell_admission
            .try_acquire(session_id, sender.cancellation(), Arc::clone(&completion))
            .expect("test shell should receive an admission permit");
        let generation = lease.generation();
        let release = Arc::new(AtomicBool::new(false));
        let release_worker = Arc::clone(&release);
        let completion_for_thread = Arc::clone(&completion);
        let thread = std::thread::spawn(move || {
            let _lease = lease;
            let guard = ShellWorkerCompletionGuard::new(completion_for_thread);
            let _receiver = receiver;
            while !release_worker.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(1));
            }
            guard.complete();
        });
        service.shells.insert(
            session_id.to_string(),
            SshShellHandle {
                id: format!("shell-{generation}"),
                sender,
                thread,
                suspend_count: Arc::new(AtomicUsize::new(0)),
                native_io: Arc::default(),
                completion,
                generation,
            },
        );
        release
    }

    #[tokio::test]
    async fn disconnect_and_reconnect_clean_real_output_and_recording_lifecycle() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let first_session_id = connect_fake_service_session(&state).await;
        let first_generation = ensure_terminal_buffer(&first_session_id).unwrap();
        append_terminal_output(&first_session_id, "first output").unwrap();
        start_recording_state(
            &first_session_id,
            "127.0.0.1".into(),
            "tester".into(),
            80,
            24,
            false,
            RecordingLimits::default(),
            RecordingClosePolicy::Discard,
        )
        .unwrap();
        record_output_entry(&first_session_id, "first output");
        assert!(is_recording_active(&first_session_id).unwrap());

        disconnect_ssh_on_state(&state, &first_session_id)
            .await
            .expect("real disconnect path should clean the first session");
        assert_eq!(terminal_buffer_text(&first_session_id).unwrap(), "");
        let disconnected =
            terminal_buffer_snapshot(&first_session_id, Some(first_generation), Some(0)).unwrap();
        assert!(disconnected.gap);
        assert!(disconnected.generation_changed);
        assert!(!is_recording_active(&first_session_id).unwrap());
        assert!(stop_recording_state(&first_session_id).is_err());

        let second_session_id = connect_fake_service_session(&state).await;
        assert_ne!(second_session_id, first_session_id);
        assert_eq!(terminal_buffer_text(&second_session_id).unwrap(), "");
        let second_generation = ensure_terminal_buffer(&second_session_id).unwrap();
        assert_ne!(second_generation, first_generation);
        let reconnected =
            terminal_buffer_snapshot(&second_session_id, Some(second_generation), Some(0)).unwrap();
        assert_eq!(reconnected.data, "");
        assert!(!reconnected.gap);
        assert!(!reconnected.generation_changed);

        disconnect_ssh_on_state(&state, &second_session_id)
            .await
            .expect("second fake session should cleanly disconnect");
    }

    #[tokio::test]
    async fn synthetic_stalled_worker_disconnect_releases_lock_and_meets_deadline() {
        // The transport/session is real service state, while the deliberately
        // stalled shell worker is synthetic so this test stays deterministic
        // and does not claim external SSH-server coverage.
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let session_id = connect_fake_service_session(&state).await;
        ensure_terminal_buffer(&session_id).unwrap();
        append_terminal_output(&session_id, "before disconnect").unwrap();
        let release = {
            let mut service = state.lock().await;
            install_stalled_shell(&mut service, &session_id)
        };

        let disconnect_state = Arc::clone(&state);
        let disconnect_session_id = session_id.clone();
        let disconnect = tokio::spawn(async move {
            disconnect_ssh_on_state_with_timeout(
                &disconnect_state,
                &disconnect_session_id,
                Duration::from_millis(75),
            )
            .await
        });

        tokio::time::timeout(Duration::from_millis(50), async {
            loop {
                let service = state.lock().await;
                if !service.shells.contains_key(&session_id) {
                    break;
                }
                drop(service);
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("disconnect should detach the shell without monopolizing the service lock");

        let sessions = tokio::time::timeout(Duration::from_millis(25), async {
            state.lock().await.list_sessions().await
        })
        .await
        .expect("status reads must progress while detached cleanup is stalled");
        assert!(sessions.is_empty());
        assert_eq!(
            terminal_buffer_text(&session_id).unwrap(),
            "before disconnect"
        );

        let error = tokio::time::timeout(Duration::from_millis(250), disconnect)
            .await
            .expect("disconnect must return at its cleanup deadline")
            .expect("disconnect task must not panic")
            .expect_err("the deliberately stalled worker must time out");
        assert!(error.contains("worker detached safely"));
        assert_eq!(terminal_buffer_text(&session_id).unwrap(), "");

        // The timed-out generation remains tombstoned, so it cannot overlap a
        // replacement. Releasing the worker lets an idempotent retry observe
        // completion and clear the admission entry without a retained handle.
        let (probe_sender, probe_receiver) = shell_mailbox(ShellMailboxLimits::default());
        let admission_error = state
            .lock()
            .await
            .shell_admission
            .try_acquire(
                &session_id,
                probe_sender.cancellation(),
                ShellCompletion::new(),
            )
            .expect_err("the old generation must retain admission until it exits");
        assert!(admission_error.contains("still stopping"));
        drop((probe_sender, probe_receiver));

        release.store(true, Ordering::Release);
        tokio::time::timeout(
            Duration::from_secs(1),
            disconnect_ssh_on_state(&state, &session_id),
        )
        .await
        .expect("cleanup retry should observe detached worker completion")
        .expect("cleanup retry should succeed");
        assert_eq!(state.lock().await.shell_admission.active_count(), 0);
    }

    #[test]
    fn accept_new_trusts_only_first_seen_host_keys() {
        let mut config = tcp_test_config();
        config.strict_host_key_checking = true;
        config.accept_new_host_keys = true;

        assert!(SshService::should_accept_new_host_key(
            &config,
            ssh2::CheckResult::NotFound
        ));
        assert!(!SshService::should_accept_new_host_key(
            &config,
            ssh2::CheckResult::Mismatch
        ));
    }

    #[test]
    fn accept_new_persists_first_key_and_refuses_mismatch_without_overwrite() {
        let temp = tempfile::tempdir().unwrap();
        let known_hosts_path = temp.path().join("known_hosts");
        let known_hosts_path = known_hosts_path.to_string_lossy().to_string();
        let mut config = tcp_test_config();
        config.strict_host_key_checking = true;
        config.accept_new_host_keys = true;
        config.known_hosts_path = Some(known_hosts_path.clone());
        let first_key = b"first-fixture-host-key";
        let mut session = Session::new().unwrap();
        let service = empty_test_service();
        let persistence = HostKeyPersistenceContext {
            config: &config,
            known_hosts_path: &known_hosts_path,
            host_key: first_key,
            host_key_info: &build_host_key_info(first_key, ssh2::HostKeyType::Ed25519),
            key_type: ssh2::HostKeyType::Ed25519,
            replace_existing: false,
        };

        service
            .persist_host_key(&mut session, &persistence)
            .unwrap();
        let before = std::fs::read(&known_hosts_path).unwrap();
        assert!(!before.is_empty());

        assert!(SshService::accept_new_mismatch_error(&config).contains("refusing to overwrite"));
        assert_eq!(std::fs::read(&known_hosts_path).unwrap(), before);
    }

    #[test]
    fn accept_new_does_not_treat_known_hosts_read_failures_as_first_use() {
        let temp = tempfile::tempdir().unwrap();
        let session = Session::new().unwrap();
        let mut known_hosts = session.known_hosts().unwrap();

        let missing = temp.path().join("missing-known-hosts");
        read_known_hosts_if_present(&mut known_hosts, &missing).unwrap();

        let directory = temp.path();
        let error = read_known_hosts_if_present(&mut known_hosts, directory).unwrap_err();
        assert_eq!(
            error,
            format!(
                "Failed to read known_hosts file {}: path is not a regular file",
                directory.display()
            )
        );
    }

    #[test]
    fn concurrent_first_use_persistence_preserves_both_hosts() {
        let temp = tempfile::tempdir().unwrap();
        let known_hosts_path = temp
            .path()
            .join("known_hosts")
            .to_string_lossy()
            .to_string();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));

        let handles: Vec<_> = [
            ("alpha.example.test", b"alpha-fixture-key".as_slice()),
            ("beta.example.test", b"beta-fixture-key".as_slice()),
        ]
        .into_iter()
        .map(|(host, key)| {
            let barrier = barrier.clone();
            let known_hosts_path = known_hosts_path.clone();
            std::thread::spawn(move || {
                let mut config = tcp_test_config();
                config.host = host.to_string();
                config.port = 22;
                config.known_hosts_path = Some(known_hosts_path.clone());
                let mut session = Session::new().unwrap();
                let service = empty_test_service();
                let persistence = HostKeyPersistenceContext {
                    config: &config,
                    known_hosts_path: &known_hosts_path,
                    host_key: key,
                    host_key_info: &build_host_key_info(key, ssh2::HostKeyType::Ed25519),
                    key_type: ssh2::HostKeyType::Ed25519,
                    replace_existing: false,
                };

                barrier.wait();
                service.persist_host_key(&mut session, &persistence)
            })
        })
        .collect();

        for handle in handles {
            handle.join().unwrap().unwrap();
        }

        let persisted = std::fs::read_to_string(known_hosts_path).unwrap();
        assert!(persisted.contains("alpha.example.test"));
        assert!(persisted.contains("beta.example.test"));
    }

    // ── Trust Center host keys (t62) ────────────────────────────

    use sorng_storage::trust_store::test_support::{
        install_active_runtime_for_tests, install_runtime_for_tests,
    };
    use sorng_storage::trust_store::{CertIdentity, Identity, SyncTrustStore, TrustVerifyResult};

    fn fixture_host_key_info(key: &[u8]) -> SshHostKeyInfo {
        build_host_key_info(key, ssh2::HostKeyType::Ed25519)
    }

    /// Write a real OpenSSH `known_hosts` file through libssh2 so the importer
    /// is exercised against the same encoder the app writes with.
    fn write_fixture_known_hosts(path: &Path, entries: &[(&str, &[u8])]) {
        let session = Session::new().unwrap();
        let mut known_hosts = session.known_hosts().unwrap();
        for (name, key) in entries {
            known_hosts
                .add(
                    name,
                    key,
                    "fixture",
                    known_host_key_format(ssh2::HostKeyType::Ed25519),
                )
                .unwrap();
        }
        known_hosts
            .write_file(path, ssh2::KnownHostFileKind::OpenSSH)
            .unwrap();
    }

    #[test]
    fn also_write_known_hosts_defaults_to_true_when_absent_from_the_payload() {
        let mut payload = serde_json::to_value(tcp_test_config()).unwrap();
        let fields = payload.as_object_mut().unwrap();
        for spelling in ["also_write_known_hosts", "alsoWriteKnownHosts"] {
            fields.remove(spelling);
        }

        let config: SshConnectionConfig = serde_json::from_value(payload)
            .expect("a config saved before t62 must still deserialize");

        assert!(
            config.also_write_known_hosts,
            "existing saved connections must keep writing to ~/.ssh/known_hosts"
        );
    }

    #[test]
    fn trust_states_never_auto_accept_anything_but_an_exact_live_match() {
        let identity = host_key_trust::identity(&fixture_host_key_info(b"trust-state-key"));
        let stale = Identity::Tls(Box::new(CertIdentity {
            fingerprint: "unused".to_string(),
            subject: None,
            issuer: None,
            first_seen: String::new(),
            last_seen: String::new(),
            valid_from: None,
            valid_to: None,
            pem: None,
            serial: None,
            signature_algorithm: None,
            san: None,
            chain_fingerprints: Vec::new(),
            subject_cn: None,
            subject_org: None,
            subject_ou: None,
            subject_country: None,
            subject_state: None,
            subject_locality: None,
            subject_email: None,
            issuer_cn: None,
            issuer_org: None,
            issuer_country: None,
            key_algorithm: None,
            key_size: None,
            version: None,
            chain: None,
        }));

        assert_eq!(
            host_key_trust::classify(&TrustVerifyResult::Trusted),
            host_key_trust::TrustState::Trusted
        );
        assert_eq!(
            host_key_trust::classify(&TrustVerifyResult::FirstUse {
                identity: identity.clone(),
                requires_approval: false,
            }),
            host_key_trust::TrustState::Unknown
        );
        assert_eq!(
            host_key_trust::classify(&TrustVerifyResult::Revoked {
                stored: identity.clone()
            }),
            host_key_trust::TrustState::Revoked
        );
        for changed in [
            TrustVerifyResult::Mismatch {
                stored: stale.clone(),
                presented: identity.clone(),
            },
            TrustVerifyResult::ChainMismatch {
                stored: stale.clone(),
                presented: identity.clone(),
            },
            TrustVerifyResult::RotationGrace {
                stored: stale.clone(),
                presented: identity.clone(),
            },
        ] {
            assert_eq!(
                host_key_trust::classify(&changed),
                host_key_trust::TrustState::Changed,
                "a changed key must never be accepted without a decision"
            );
        }
        for confirm in [
            TrustVerifyResult::FirstUse {
                identity: identity.clone(),
                requires_approval: true,
            },
            TrustVerifyResult::Expired {
                stored: identity.clone(),
                presented: identity.clone(),
            },
            TrustVerifyResult::PendingThreshold {
                identity: identity.clone(),
                current_count: 1,
                required_count: 3,
            },
            TrustVerifyResult::PendingVerification {
                identity: identity.clone(),
            },
        ] {
            assert_eq!(
                host_key_trust::classify(&confirm),
                host_key_trust::TrustState::NeedsConfirmation
            );
        }
    }

    #[test]
    fn a_recorded_host_key_verifies_and_a_changed_one_does_not() {
        let temp = tempfile::tempdir().unwrap();
        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-alpha");
        let info = fixture_host_key_info(b"recorded-host-key");

        assert_eq!(
            host_key_trust::verify("alpha.example.test", 2222, &info).unwrap(),
            host_key_trust::TrustState::Unknown
        );

        host_key_trust::record("alpha.example.test", 2222, &info, true).unwrap();

        assert_eq!(
            host_key_trust::verify("alpha.example.test", 2222, &info).unwrap(),
            host_key_trust::TrustState::Trusted
        );
        // The port is part of the record key: the same host on another port is
        // a different endpoint and must not inherit the decision.
        assert_eq!(
            host_key_trust::verify("alpha.example.test", 22, &info).unwrap(),
            host_key_trust::TrustState::Unknown
        );

        let rotated = fixture_host_key_info(b"a-completely-different-host-key");
        assert_eq!(
            host_key_trust::verify("alpha.example.test", 2222, &rotated).unwrap(),
            host_key_trust::TrustState::Changed
        );
    }

    #[test]
    fn host_keys_are_scoped_to_the_active_database() {
        let temp = tempfile::tempdir().unwrap();
        let guard = install_runtime_for_tests(temp.path().join("databases"), None);
        let info = fixture_host_key_info(b"per-database-host-key");

        guard
            .runtime
            .set_active(Some("db-alpha".to_string()), None)
            .unwrap();
        host_key_trust::record("shared.example.test", 22, &info, true).unwrap();
        assert_eq!(
            host_key_trust::verify("shared.example.test", 22, &info).unwrap(),
            host_key_trust::TrustState::Trusted
        );

        guard
            .runtime
            .set_active(Some("db-beta".to_string()), None)
            .unwrap();
        assert_eq!(
            host_key_trust::verify("shared.example.test", 22, &info).unwrap(),
            host_key_trust::TrustState::Unknown,
            "trust is per database; another database must re-decide"
        );
    }

    #[test]
    fn host_key_verification_fails_closed_with_no_active_database() {
        let temp = tempfile::tempdir().unwrap();
        let guard = install_runtime_for_tests(temp.path().join("databases"), None);
        guard.runtime.set_active(None, None).unwrap();
        let info = fixture_host_key_info(b"no-database-host-key");

        let verify_error = host_key_trust::verify("locked.example.test", 22, &info).unwrap_err();
        assert!(
            verify_error.contains("Trust Center is unavailable"),
            "unexpected error: {verify_error}"
        );
        assert!(verify_error.contains("locked.example.test"));

        let record_error =
            host_key_trust::record("locked.example.test", 22, &info, true).unwrap_err();
        assert!(record_error.contains("Trust Center is unavailable"));
        assert!(record_error.contains("SSH_TRUST_UNAVAILABLE[database_required]"));
    }

    #[test]
    fn host_key_trust_unavailability_has_safe_actionable_categories() {
        for (source, reason, guidance) in [
            (
                "encryption storage transition in progress; retry after it completes",
                "transition",
                "Wait for the operation",
            ),
            (
                "encryption key transition in progress",
                "transition",
                "Wait for the operation",
            ),
            (
                "encryption key transition in progress: recovery required",
                "recovery_required",
                "complete recovery",
            ),
            (
                "encryption key transition failed",
                "unavailable",
                "Check Settings > Security",
            ),
            (
                "master encryption is locked; artifact writes are blocked",
                "locked",
                "Unlock it",
            ),
            (
                "no active trust database; open or unlock a database first",
                "database_required",
                "Open or unlock the owning database",
            ),
            (
                "artifact transition requires recovery; writes are blocked",
                "recovery_required",
                "complete recovery",
            ),
            (
                "parse C:/private/path secret=not-for-ui",
                "unavailable",
                "Check Settings > Security",
            ),
        ] {
            let message = host_key_trust::unavailable_error("fixture.invalid", source);
            assert!(message.contains(&format!("SSH_TRUST_UNAVAILABLE[{reason}]")));
            assert!(message.contains(guidance));
            assert!(message.contains("No server key was accepted"));
            assert!(!message.contains("private/path"));
            assert!(!message.contains("not-for-ui"));
            if reason == "transition" {
                assert!(!message.contains("Open a database"));
            }
        }
    }

    #[test]
    fn known_hosts_names_resolve_to_endpoints_and_patterns_are_refused() {
        assert_eq!(
            parse_known_hosts_name("plain.example.test"),
            vec![("plain.example.test".to_string(), 22)]
        );
        assert_eq!(
            parse_known_hosts_name("[ported.example.test]:2222"),
            vec![("ported.example.test".to_string(), 2222)]
        );
        assert_eq!(
            parse_known_hosts_name("alias.example.test,198.51.100.7"),
            vec![
                ("alias.example.test".to_string(), 22),
                ("198.51.100.7".to_string(), 22),
            ]
        );
        // A pattern covers a set of hosts, so it cannot key a trust record.
        assert!(parse_known_hosts_name("*.example.test").is_empty());
        assert!(parse_known_hosts_name("!denied.example.test").is_empty());
        assert!(parse_known_hosts_name("").is_empty());
    }

    #[test]
    fn known_hosts_entries_fingerprint_the_decoded_key() {
        let raw = b"known-hosts-entry-key";
        let encoded = {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.encode(raw)
        };

        let info = known_hosts_entry_info(&encoded).expect("a valid blob must parse");
        assert_eq!(info.fingerprint, fixture_host_key_info(raw).fingerprint);
        assert_eq!(info.public_key.as_deref(), Some(encoded.as_str()));
        // libssh2 does not expose the algorithm field for a stored entry;
        // recording a guess would mislabel the record.
        assert!(info.key_type.is_none());

        assert!(known_hosts_entry_info("not base64!!").is_none());
        assert!(known_hosts_entry_info("").is_none());
    }

    #[test]
    fn importing_known_hosts_adopts_entries_once_and_leaves_the_file_alone() {
        let temp = tempfile::tempdir().unwrap();
        let known_hosts_path = temp.path().join("known_hosts");
        write_fixture_known_hosts(
            &known_hosts_path,
            &[
                ("import-a.example.test", b"import-a-host-key"),
                ("[import-b.example.test]:2200", b"import-b-host-key"),
            ],
        );
        let before = std::fs::read(&known_hosts_path).unwrap();

        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-import");

        let outcome =
            import_known_hosts(Some(known_hosts_path.to_string_lossy().to_string())).unwrap();
        assert_eq!(outcome.imported, 2);
        assert_eq!(outcome.skipped, 0);

        // The imported keys now verify without any prompt.
        assert_eq!(
            host_key_trust::verify(
                "import-a.example.test",
                22,
                &fixture_host_key_info(b"import-a-host-key")
            )
            .unwrap(),
            host_key_trust::TrustState::Trusted
        );
        assert_eq!(
            host_key_trust::verify(
                "import-b.example.test",
                2200,
                &fixture_host_key_info(b"import-b-host-key")
            )
            .unwrap(),
            host_key_trust::TrustState::Trusted
        );

        // Re-importing is a no-op: existing records win.
        let again =
            import_known_hosts(Some(known_hosts_path.to_string_lossy().to_string())).unwrap();
        assert_eq!(again.imported, 0);
        assert_eq!(again.skipped, 2);

        assert_eq!(
            std::fs::read(&known_hosts_path).unwrap(),
            before,
            "known_hosts is an import source and must never be rewritten"
        );
    }

    #[test]
    fn known_hosts_preview_preserves_revocations_and_skips_non_leaf_host_semantics() {
        use base64::Engine;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("known_hosts");
        let key = base64::engine::general_purpose::STANDARD.encode(b"preview-key-fixture");
        let lines = format!(
            "plain.example.test ssh-rsa {key}\n@revoked revoked.example.test ssh-rsa {key}\n@cert-authority ca.example.test ssh-rsa {key}\n*.wild.example.test ssh-rsa {key}\n!negative.example.test ssh-rsa {key}\n|1|salt|hash ssh-rsa {key}\n"
        );
        std::fs::write(&path, &lines).unwrap();
        let result = preview_known_hosts(Some(path.to_string_lossy().into_owned())).unwrap();
        assert_eq!(result.document.version, 1);
        assert_eq!(result.document.records.len(), 2);
        assert_eq!(result.skipped, 4);
        assert_eq!(result.warnings.len(), 1);
        let revoked = result
            .document
            .records
            .iter()
            .find(|row| row.host == "revoked.example.test:22")
            .unwrap();
        assert!(revoked.revoked);
        assert!(
            !result
                .document
                .records
                .iter()
                .find(|row| row.host == "plain.example.test:22")
                .unwrap()
                .revoked
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), lines);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn known_hosts_preview_is_bounded_and_does_not_choose_ambiguous_endpoint_keys() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("known_hosts");
        write_fixture_known_hosts(
            &path,
            &[
                ("duplicate.example.test", b"first"),
                ("duplicate.example.test", b"second"),
            ],
        );
        let result = preview_known_hosts(Some(path.to_string_lossy().into_owned())).unwrap();
        assert!(result.document.records.is_empty());
        assert_eq!(result.skipped, 2);
        assert!(preview_known_hosts(Some(root.path().to_string_lossy().into_owned())).is_err());
        assert!(preview_known_hosts(Some(
            root.path().join("missing").to_string_lossy().into_owned()
        ))
        .is_err());
        std::fs::File::create(&path)
            .unwrap()
            .set_len(KNOWN_HOSTS_PREVIEW_MAX_BYTES + 1)
            .unwrap();
        assert!(preview_known_hosts(Some(path.to_string_lossy().into_owned())).is_err());
        std::fs::write(
            &path,
            "# fixture\n".repeat(KNOWN_HOSTS_PREVIEW_MAX_ENTRIES + 1),
        )
        .unwrap();
        assert!(preview_known_hosts(Some(path.to_string_lossy().into_owned())).is_err());
    }

    #[test]
    fn importing_a_missing_known_hosts_file_imports_nothing() {
        let temp = tempfile::tempdir().unwrap();
        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-empty");

        let outcome = import_known_hosts(Some(
            temp.path().join("absent").to_string_lossy().to_string(),
        ))
        .unwrap();
        assert_eq!(outcome.imported, 0);
        assert_eq!(outcome.skipped, 0);
    }

    #[test]
    fn accepting_a_host_key_writes_the_trust_center_and_honours_the_known_hosts_opt_out() {
        let temp = tempfile::tempdir().unwrap();
        let known_hosts_path = temp
            .path()
            .join("known_hosts")
            .to_string_lossy()
            .to_string();
        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-accept");

        let host_key = b"accepted-host-key";
        let host_key_info = fixture_host_key_info(host_key);
        let mut config = tcp_test_config();
        config.host = "accepted.example.test".to_string();
        config.port = 22;
        config.known_hosts_path = Some(known_hosts_path.clone());
        config.also_write_known_hosts = false;

        let service = empty_test_service();
        let mut session = Session::new().unwrap();
        let persistence = HostKeyPersistenceContext {
            config: &config,
            known_hosts_path: &known_hosts_path,
            host_key,
            host_key_info: &host_key_info,
            key_type: ssh2::HostKeyType::Ed25519,
            replace_existing: false,
        };

        service
            .apply_host_key_decision(
                &mut session,
                &persistence,
                SshHostKeyPromptDecision::AcceptAndSave,
            )
            .unwrap();

        assert_eq!(
            host_key_trust::verify("accepted.example.test", 22, &host_key_info).unwrap(),
            host_key_trust::TrustState::Trusted
        );
        assert!(
            !Path::new(&known_hosts_path).exists(),
            "also_write_known_hosts=false must leave the OpenSSH file untouched"
        );

        // The default keeps writing both stores.
        let mut sharing = config.clone();
        sharing.host = "shared.example.test".to_string();
        sharing.also_write_known_hosts = true;
        let sharing_info = fixture_host_key_info(b"shared-host-key");
        let sharing_persistence = HostKeyPersistenceContext {
            config: &sharing,
            known_hosts_path: &known_hosts_path,
            host_key: b"shared-host-key",
            host_key_info: &sharing_info,
            key_type: ssh2::HostKeyType::Ed25519,
            replace_existing: false,
        };
        service
            .apply_host_key_decision(
                &mut session,
                &sharing_persistence,
                SshHostKeyPromptDecision::AcceptAndSave,
            )
            .unwrap();

        assert_eq!(
            host_key_trust::verify("shared.example.test", 22, &sharing_info).unwrap(),
            host_key_trust::TrustState::Trusted
        );
        assert!(std::fs::read_to_string(&known_hosts_path)
            .unwrap()
            .contains("shared.example.test"));
    }

    #[test]
    fn accept_once_memorizes_nothing() {
        let temp = tempfile::tempdir().unwrap();
        let known_hosts_path = temp
            .path()
            .join("known_hosts")
            .to_string_lossy()
            .to_string();
        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-once");

        let host_key_info = fixture_host_key_info(b"transient-host-key");
        let mut config = tcp_test_config();
        config.host = "transient.example.test".to_string();
        config.port = 22;
        config.known_hosts_path = Some(known_hosts_path.clone());

        let service = empty_test_service();
        let mut session = Session::new().unwrap();
        let persistence = HostKeyPersistenceContext {
            config: &config,
            known_hosts_path: &known_hosts_path,
            host_key: b"transient-host-key",
            host_key_info: &host_key_info,
            key_type: ssh2::HostKeyType::Ed25519,
            replace_existing: false,
        };

        service
            .apply_host_key_decision(
                &mut session,
                &persistence,
                SshHostKeyPromptDecision::AcceptOnce,
            )
            .unwrap();

        assert_eq!(
            host_key_trust::verify("transient.example.test", 22, &host_key_info).unwrap(),
            host_key_trust::TrustState::Unknown
        );
        assert!(!Path::new(&known_hosts_path).exists());
    }

    #[test]
    fn the_shared_sync_store_sees_keys_recorded_by_the_ssh_verifier() {
        let temp = tempfile::tempdir().unwrap();
        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-shared");
        let info = fixture_host_key_info(b"cross-facade-host-key");

        host_key_trust::record("cross.example.test", 22, &info, true).unwrap();

        // The same façade the Trust Center UI and the TLS verifiers read.
        let result = SyncTrustStore::shared()
            .verify_identity_blocking(
                "cross.example.test:22",
                host_key_trust::RECORD_TYPE,
                host_key_trust::identity(&info),
            )
            .unwrap();
        assert!(matches!(result, TrustVerifyResult::Trusted));
    }

    // ── Sentinel parsing ────────────────────────────────────────

    #[test]
    fn sentinel_extracts_exit_code_zero() {
        let raw = "hello world\n\n__SORNG_EXIT:0\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, -1);
        assert_eq!(stdout, "hello world");
        assert_eq!(code, 0);
    }

    #[test]
    fn sentinel_extracts_nonzero_exit_code() {
        let raw = "some output\n__SORNG_EXIT:42\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, -1);
        assert_eq!(stdout, "some output");
        assert_eq!(code, 42);
    }

    #[test]
    fn sentinel_uses_raw_exit_when_code_unparseable() {
        let raw = "output\n__SORNG_EXIT:NaN\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, 99);
        assert_eq!(stdout, "output");
        assert_eq!(code, 99);
    }

    #[test]
    fn sentinel_missing_falls_back_to_raw() {
        let raw = "just plain output\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, 5);
        assert_eq!(stdout, "just plain output\n");
        assert_eq!(code, 5);
    }

    #[test]
    fn sentinel_empty_stdout() {
        let raw = "__SORNG_EXIT:0\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, -1);
        assert_eq!(stdout, "");
        assert_eq!(code, 0);
    }

    #[test]
    fn sentinel_multiline_output_preserves_content() {
        let raw = "line1\nline2\nline3\n\n__SORNG_EXIT:0\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, -1);
        assert_eq!(stdout, "line1\nline2\nline3");
        assert_eq!(code, 0);
    }

    #[test]
    fn sentinel_uses_last_occurrence() {
        // If script output accidentally contains the sentinel pattern,
        // rfind ensures we use the last one (the real one).
        let raw = "fake: __SORNG_EXIT:99\nreal output\n__SORNG_EXIT:0\n";
        let (stdout, code) = super::parse_script_stdout_and_exit(raw, -1);
        assert_eq!(stdout, "fake: __SORNG_EXIT:99\nreal output");
        assert_eq!(code, 0);
    }

    #[test]
    fn shell_timeout_errors_are_treated_as_transient() {
        let error = std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out");
        assert!(super::is_transient_shell_io_error(&error));
    }

    #[test]
    fn shell_socket_timeout_message_is_treated_as_transient() {
        let error = std::io::Error::other("Timed out waiting on socket");
        assert!(super::is_transient_shell_io_error(&error));
    }

    struct ScriptedWriter {
        script: VecDeque<std::io::Result<usize>>,
        written: Vec<u8>,
    }

    impl ScriptedWriter {
        fn new(script: Vec<std::io::Result<usize>>) -> Self {
            Self {
                script: script.into(),
                written: Vec::new(),
            }
        }
    }

    impl Write for ScriptedWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            match self.script.pop_front() {
                Some(Ok(accepted)) => {
                    let accepted = accepted.min(buf.len());
                    self.written.extend_from_slice(&buf[..accepted]);
                    Ok(accepted)
                }
                Some(Err(error)) => Err(error),
                None => {
                    self.written.extend_from_slice(buf);
                    Ok(buf.len())
                }
            }
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn shell_write_retries_backpressure_and_partial_writes() {
        let mut writer = ScriptedWriter::new(vec![
            Err(std::io::Error::from(std::io::ErrorKind::WouldBlock)),
            Ok(0),
            Ok(2),
            Err(std::io::Error::from(std::io::ErrorKind::TimedOut)),
        ]);
        super::write_all_with_backpressure(&mut writer, b"abcdef", Duration::from_secs(1))
            .expect("back-pressure must not end the shell");
        assert_eq!(writer.written, b"abcdef");
    }

    #[test]
    fn shell_write_fails_fast_on_fatal_errors() {
        let mut writer = ScriptedWriter::new(vec![Err(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ))]);
        let error = super::write_all_with_backpressure(&mut writer, b"a", Duration::from_secs(1))
            .expect_err("a reset is fatal");
        assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset);
    }

    #[test]
    fn shell_write_gives_up_when_the_remote_never_accepts_input() {
        let mut writer = ScriptedWriter::new((0..100_000).map(|_| Ok(0)).collect());
        let error =
            super::write_all_with_backpressure(&mut writer, b"a", Duration::from_millis(20))
                .expect_err("a permanently closed window must not hang the shell");
        assert!(error.to_string().contains("accepted no input"));
    }

    #[test]
    fn libssh2_codes_are_named_in_shell_errors() {
        let recv = ssh2::Error::new(SshErrorCode::Session(-43), "recv");
        assert_eq!(
            super::libssh2_code_label(&recv),
            "libssh2 code -43 LIBSSH2_ERROR_SOCKET_RECV"
        );
        let unknown = ssh2::Error::new(SshErrorCode::Session(-999), "odd");
        assert_eq!(
            super::libssh2_code_label(&unknown),
            "libssh2 code -999 LIBSSH2_ERROR_unmapped"
        );
    }

    #[test]
    fn unrelated_shell_errors_are_not_treated_as_transient() {
        let error = std::io::Error::new(std::io::ErrorKind::ConnectionReset, "connection reset");
        assert!(!super::is_transient_shell_io_error(&error));
    }

    #[test]
    fn shell_close_event_marks_requested_close_as_intentional() {
        let event = super::shell_closed_event(
            "session-requested".to_string(),
            SshShellCloseReason::Requested,
            None,
        );

        assert!(!event.recoverable);
        assert_eq!(
            serde_json::to_value(event).expect("serialize requested close"),
            json!({
                "session_id": "session-requested",
                "reason": "requested",
                "recoverable": false,
                "message": null
            })
        );
    }

    #[test]
    fn shell_read_failure_retries_then_declares_the_transport_dead() {
        let mut tracker = FailureTracker::new(SHELL_READ_RETRY);
        let recv = std::io::Error::other("transport read");
        let class = classify_io_error(&recv, Some(-43));
        assert_eq!(class, SshErrorClass::TransportSuspect);
        for attempt in 1..=SHELL_READ_RETRY.max_attempts {
            assert!(matches!(
                shell_read_failure_outcome(&mut tracker, class),
                ShellReadFailureOutcome::Retry { attempt: got, .. } if got == attempt
            ));
        }
        assert_eq!(
            shell_read_failure_outcome(&mut tracker, class),
            ShellReadFailureOutcome::Fatal {
                attempts: SHELL_READ_RETRY.max_attempts
            }
        );
    }

    #[test]
    fn shell_read_failure_recovers_and_regains_the_full_budget() {
        let mut tracker = FailureTracker::new(SHELL_READ_RETRY);
        let class = SshErrorClass::TransportSuspect;
        shell_read_failure_outcome(&mut tracker, class);
        shell_read_failure_outcome(&mut tracker, class);
        assert!(tracker.on_success(), "recovery must be reported once");
        assert!(!tracker.on_success());
        assert!(matches!(
            shell_read_failure_outcome(&mut tracker, class),
            ShellReadFailureOutcome::Retry { attempt: 1, .. }
        ));
    }

    #[test]
    fn shell_read_peer_close_and_auth_failures_are_fatal_without_retry() {
        for code in [-13, -18] {
            let mut tracker = FailureTracker::new(SHELL_READ_RETRY);
            let class = classify_io_error(&std::io::Error::other("x"), Some(code));
            assert_eq!(
                shell_read_failure_outcome(&mut tracker, class),
                ShellReadFailureOutcome::Fatal { attempts: 0 }
            );
        }
    }

    #[test]
    fn transport_notice_payload_is_distinguishable_from_a_fatal_error() {
        let fatal = serde_json::to_value(&SshShellError {
            session_id: "s".into(),
            message: "boom".into(),
            kind: None,
            attempt: None,
            max_attempts: None,
        })
        .unwrap();
        assert_eq!(
            fatal,
            serde_json::json!({"session_id": "s", "message": "boom"})
        );
        let notice = serde_json::to_value(&SshShellError {
            session_id: "s".into(),
            message: "transport read".into(),
            kind: Some("transport_retrying".into()),
            attempt: Some(2),
            max_attempts: Some(4),
        })
        .unwrap();
        assert_eq!(notice["kind"], "transport_retrying");
        assert_eq!(notice["attempt"], 2);
    }

    #[test]
    fn shell_close_event_marks_transport_failure_as_recoverable() {
        let event = super::shell_closed_event(
            "session-transport".to_string(),
            SshShellCloseReason::TransportError,
            Some("transport read".to_string()),
        );

        assert!(event.recoverable);
        assert_eq!(
            serde_json::to_value(event).expect("serialize transport close"),
            json!({
                "session_id": "session-transport",
                "reason": "transport_error",
                "recoverable": true,
                "message": "transport read"
            })
        );
    }

    #[test]
    fn zero_keepalive_interval_uses_safe_tcp_default() {
        assert_eq!(
            super::normalized_keepalive_interval(Some(0)),
            Duration::from_secs(DEFAULT_TCP_KEEPALIVE_INTERVAL_SECS)
        );
    }

    #[test]
    fn keepalive_probe_count_is_bounded_to_socket_contract() {
        assert_eq!(super::normalized_keepalive_probes(0), 1);
        assert_eq!(super::normalized_keepalive_probes(3), 3);
        assert_eq!(
            super::normalized_keepalive_probes(u32::MAX),
            MAX_TCP_KEEPALIVE_PROBES
        );
    }

    #[test]
    fn configured_tcp_keepalive_is_applied_and_can_be_disabled() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let client = TcpStream::connect(listener.local_addr().expect("listener address"))
            .expect("connect loopback client");
        let (_server, _) = listener.accept().expect("accept loopback client");
        let mut config = tcp_test_config();
        config.tcp_keepalive = true;
        config.keep_alive_interval = Some(30);
        config.keepalive_probes = 7;

        super::configure_tcp_options(&client, &config);
        assert!(SockRef::from(&client)
            .keepalive()
            .expect("read enabled keepalive"));

        #[cfg(windows)]
        {
            use windows_sys::Win32::Networking::WinSock::{
                getsockopt, IPPROTO_TCP, SOCKET_ERROR, TCP_KEEPCNT,
            };

            let mut probes = 0u32;
            let mut probes_len = std::mem::size_of_val(&probes) as i32;
            let result = unsafe {
                getsockopt(
                    client.as_raw_socket() as usize,
                    IPPROTO_TCP,
                    TCP_KEEPCNT,
                    (&mut probes as *mut u32).cast(),
                    &mut probes_len,
                )
            };
            assert_ne!(
                result,
                SOCKET_ERROR,
                "read Windows TCP_KEEPCNT: {}",
                std::io::Error::last_os_error()
            );
            assert_eq!(probes, 7);
        }

        config.tcp_keepalive = false;
        super::configure_tcp_options(&client, &config);
        assert!(!SockRef::from(&client)
            .keepalive()
            .expect("read disabled keepalive"));
    }

    #[test]
    fn finished_shell_handles_are_not_reported_active_and_are_pruned() {
        let mut service = empty_test_service();
        let session_id = "finished-shell";
        let (sender, receiver) = shell_mailbox(ShellMailboxLimits::default());
        let completion = ShellCompletion::new();
        let lease = service
            .shell_admission
            .try_acquire(session_id, sender.cancellation(), Arc::clone(&completion))
            .unwrap();
        let generation = lease.generation();
        let completion_for_thread = Arc::clone(&completion);
        let thread = std::thread::spawn(move || {
            let _lease = lease;
            let guard = ShellWorkerCompletionGuard::new(completion_for_thread);
            drop(receiver);
            guard.complete();
        });
        service.shells.insert(
            session_id.to_string(),
            SshShellHandle {
                id: "shell-id".to_string(),
                sender,
                thread,
                suspend_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                native_io: Arc::default(),
                completion,
                generation,
            },
        );
        while !service.shells[session_id].is_finished() {
            std::thread::yield_now();
        }

        assert_eq!(service.active_shell_id(session_id), None);
        service.prune_finished_shell(session_id);
        assert!(!service.shells.contains_key(session_id));
    }

    #[tokio::test]
    async fn stop_shell_waits_for_actor_exit_before_reporting_success() {
        let mut service = empty_test_service();
        let session_id = "stoppable-shell";
        let (sender, receiver) = shell_mailbox(ShellMailboxLimits::default());
        let completion = ShellCompletion::new();
        let lease = service
            .shell_admission
            .try_acquire(session_id, sender.cancellation(), Arc::clone(&completion))
            .unwrap();
        let generation = lease.generation();
        let completion_for_thread = Arc::clone(&completion);
        let thread = std::thread::spawn(move || {
            let _lease = lease;
            let guard = ShellWorkerCompletionGuard::new(completion_for_thread);
            while !receiver.close_requested() {
                std::thread::yield_now();
            }
            guard.complete();
        });
        service.shells.insert(
            session_id.to_string(),
            SshShellHandle {
                id: "shell-id".to_string(),
                sender,
                thread,
                suspend_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                native_io: Arc::default(),
                completion,
                generation,
            },
        );

        service
            .stop_shell(session_id)
            .await
            .expect("shell actor should stop");
        assert!(!service.shells.contains_key(session_id));
    }

    #[test]
    fn sentinel_negative_exit_code() {
        let raw = "output\n__SORNG_EXIT:-1\n";
        let (_stdout, code) = super::parse_script_stdout_and_exit(raw, 0);
        assert_eq!(code, -1);
    }

    // ── Shebang insertion ───────────────────────────────────────

    #[test]
    fn shebang_inserted_for_bash() {
        let result = super::prepare_uploaded_script("echo hello", "bash");
        assert!(result.starts_with("#!/usr/bin/env bash\n"));
        assert!(result.contains("echo hello"));
    }

    #[test]
    fn shebang_inserted_for_python() {
        let result = super::prepare_uploaded_script("print('hi')", "python3");
        assert!(result.starts_with("#!/usr/bin/env python3\n"));
    }

    #[test]
    fn shebang_inserted_for_sh() {
        let result = super::prepare_uploaded_script("ls -la", "sh");
        assert!(result.starts_with("#!/bin/sh\n"));
    }

    #[test]
    fn shebang_inserted_for_perl() {
        let result = super::prepare_uploaded_script("print 42", "perl");
        assert!(result.starts_with("#!/usr/bin/env perl\n"));
    }

    #[test]
    fn shebang_inserted_for_powershell() {
        let result = super::prepare_uploaded_script("Get-Process", "powershell");
        assert!(result.starts_with("#!/usr/bin/env pwsh\n"));
    }

    #[test]
    fn shebang_not_duplicated_if_present() {
        let script = "#!/bin/bash\necho hello";
        let result = super::prepare_uploaded_script(script, "bash");
        assert_eq!(result, script);
        // Should NOT double-shebang
        assert_eq!(result.matches("#!").count(), 1);
    }

    #[test]
    #[ignore = "requires local POSIX sh, script(1) and timeout(1)"]
    fn interactive_script_real_pty_preserves_input_progress_and_exit() {
        use std::process::{Command, Stdio};
        let (root, launcher) = if cfg!(windows) {
            ("C:/cygwin64/tmp", "C:/cygwin64/bin/script.exe")
        } else {
            ("/tmp", "/usr/bin/script")
        };
        assert!(Path::new(launcher).is_file());
        let name = format!(".sorng-pty-test-{}", Uuid::new_v4().simple());
        let file = Path::new(root).join(&name);
        let remote = format!("/tmp/{name}");
        std::fs::write(&file, b"#!/bin/sh\n[ -t 0 ] && [ -t 1 ] || exit 2\nprintf 'progress-one\\n'\nIFS= read -r answer || exit 9\nprintf 'reply=%s\\nprogress-two\\n' \"$answer\"\nexit 7\n").unwrap();
        let launch = format!(
            "chmod 700 {}; {}",
            shell_escape::escape(remote.clone().into()),
            super::interactive_script_invocation(&remote, "bash", true)
        );
        // Pass the generated command through a file: Cygwin's Windows argv
        // conversion otherwise adds a shell quoting layer absent from SSH input.
        let wrapper_name = format!("{name}-launcher");
        let wrapper = Path::new(root).join(&wrapper_name);
        std::fs::write(&wrapper, format!("#!/bin/sh\n{launch}")).unwrap();
        let bounded = format!("/usr/bin/timeout 10s /bin/sh /tmp/{wrapper_name}");
        let mut child = Command::new(launcher)
            .args(["-q", "-e", "-c", &bounded, "/dev/null"])
            .env("SHELL", "/bin/sh")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"confirmed\n")
            .unwrap();
        let result = child.wait_with_output().unwrap();
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(&wrapper);
        let output = String::from_utf8_lossy(&result.stdout);
        assert_eq!(
            result.status.code(),
            Some(7),
            "{} {}",
            output,
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(output.contains("progress-one"));
        assert!(output.contains("reply=confirmed"));
        assert!(output.contains("progress-two"));
        assert!(output.contains("── Exit: 7 ──"));
        assert!(!file.exists());
    }

    #[test]
    fn windows_script_launch_uses_encoded_powershell_and_quotes_the_remote_path() {
        use base64::Engine;
        let path = "C:/Users/O'Brien/.sorng_script_test.ps1";
        let command = super::build_script_invocation(path, "powershell");
        let encoded = command
            .strip_prefix("powershell.exe -NoLogo -NoProfile -EncodedCommand ")
            .unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        let wide: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        let decoded = String::from_utf16(&wide).unwrap();
        assert!(decoded.contains("-File 'C:/Users/O''Brien/.sorng_script_test.ps1'"));
        assert!(decoded.ends_with("exit $LASTEXITCODE"));
        assert_eq!(
            super::wrap_script_invocation_with_exit_sentinel(&command),
            command
        );
        assert!(!super::is_windows_script_path("/tmp/script"));
        assert!(super::is_windows_script_path("/C:/Users/test/script.ps1"));
        let interactive = super::interactive_script_invocation(path, "powershell", false);
        assert!(interactive.starts_with("powershell.exe "));
        assert!(interactive.ends_with('\n'));
    }

    #[test]
    fn interactive_script_uses_its_shebang_and_keeps_the_existing_pty() {
        let command = super::interactive_script_invocation("/tmp/script", "bash", true);
        assert!(command.starts_with("( trap "));
        assert!(command.contains("0; /tmp/script;"));
        assert!(!command.contains("bash /tmp/script"));
        assert!(!command.contains("|"));
        assert!(!command.contains("<"));
        assert!(command.contains("rm -f /tmp/script"));
        assert!(command.ends_with(" )\n"));
        assert!(command.contains("printf '\\n── Exit: %s ──\\n'"));
    }
    #[test]
    fn interactive_script_without_shebang_uses_the_selected_interpreter() {
        let command = super::interactive_script_invocation("/tmp/script", "sh", false);
        assert!(command.contains("sh /tmp/script"));
        assert!(!command.contains("bash /tmp/script"));
    }

    #[test]
    fn custom_interpreter_path_used_as_is() {
        let result = super::prepare_uploaded_script("puts 'hi'", "/usr/local/bin/ruby");
        assert!(result.starts_with("#!/usr/local/bin/ruby\n"));
    }

    // ── Invocation fallback logic ───────────────────────────────

    #[test]
    fn bash_invocation_falls_back_to_sh() {
        let command = super::build_script_invocation("/tmp/test-script", "bash");
        assert!(command.contains("command -v bash"));
        assert!(command.contains("command -v sh"));
        assert!(command.contains("sh /tmp/test-script"));
    }

    #[test]
    fn sh_invocation_prefers_sh() {
        let command = super::build_script_invocation("/tmp/test-script", "sh");
        assert!(command.contains("command -v sh"));
        assert!(!command.contains("command -v bash"));
    }

    #[test]
    fn powershell_invocation_prefers_pwsh_and_falls_back_to_powershell() {
        let command = super::build_script_invocation("/tmp/test-script", "powershell");
        assert!(command.contains("command -v pwsh"));
        assert!(command.contains("command -v powershell"));
        assert!(command.contains("-File /tmp/test-script"));
    }

    // ── ScriptExecutionResult ───────────────────────────────────

    #[test]
    fn script_execution_result_serializes_to_camel_case() {
        let result = ScriptExecutionResult {
            stdout: "ok".into(),
            stderr: "".into(),
            exit_code: 0,
            remote_path: "/tmp/x".into(),
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"exitCode\""));
        assert!(json.contains("\"remotePath\""));
        assert!(!json.contains("\"exit_code\""));
        assert!(!json.contains("\"remote_path\""));
    }

    #[test]
    fn script_execution_result_deserializes_from_camel_case() {
        let json = r#"{"stdout":"out","stderr":"err","exitCode":1,"remotePath":"/tmp/y"}"#;
        let result: ScriptExecutionResult = serde_json::from_str(json).unwrap();
        assert_eq!(result.stdout, "out");
        assert_eq!(result.stderr, "err");
        assert_eq!(result.exit_code, 1);
        assert_eq!(result.remote_path, "/tmp/y");
    }

    // ── Port-forward bind policy (t6 #10: loopback-default + opt-in) ─────

    use crate::ssh::types::{PortForwardConfig, PortForwardDirection};

    fn forward_config(local_host: &str, allow_non_loopback_bind: bool) -> PortForwardConfig {
        PortForwardConfig {
            local_host: local_host.to_string(),
            local_port: 8080,
            remote_host: "db.internal".to_string(),
            remote_port: 3306,
            direction: PortForwardDirection::Local,
            allow_non_loopback_bind,
        }
    }

    #[test]
    fn forward_bind_loopback_is_allowed() {
        let cfg = forward_config("127.0.0.1", false);
        assert_eq!(
            super::SshService::resolve_forward_bind(&cfg).unwrap(),
            "127.0.0.1"
        );
    }

    #[test]
    fn forward_bind_ipv6_loopback_and_localhost_allowed() {
        assert_eq!(
            super::SshService::resolve_forward_bind(&forward_config("::1", false)).unwrap(),
            "::1"
        );
        assert_eq!(
            super::SshService::resolve_forward_bind(&forward_config("localhost", false)).unwrap(),
            "localhost"
        );
    }

    #[test]
    fn forward_bind_empty_host_defaults_to_loopback() {
        let cfg = forward_config("", false);
        assert_eq!(
            super::SshService::resolve_forward_bind(&cfg).unwrap(),
            "127.0.0.1"
        );
    }

    #[test]
    fn forward_bind_non_loopback_rejected_without_optin() {
        for host in ["0.0.0.0", "::", "192.168.1.50", "10.0.0.1"] {
            let cfg = forward_config(host, false);
            let err = super::SshService::resolve_forward_bind(&cfg)
                .expect_err("non-loopback bind without opt-in must be rejected");
            assert!(err.contains(host), "error should name the host: {err}");
            assert!(
                err.contains("allow_non_loopback_bind"),
                "error should explain how to opt in: {err}"
            );
        }
    }

    #[test]
    fn forward_bind_non_loopback_allowed_with_optin() {
        let cfg = forward_config("0.0.0.0", true);
        assert_eq!(
            super::SshService::resolve_forward_bind(&cfg).unwrap(),
            "0.0.0.0"
        );
    }

    #[test]
    fn forward_bind_concurrent_ephemeral_listeners_have_distinct_retained_ports() {
        const COUNT: usize = 12;
        let start = Arc::new(std::sync::Barrier::new(COUNT));
        let workers: Vec<_> = (0..COUNT)
            .map(|index| {
                let start = Arc::clone(&start);
                std::thread::spawn(move || {
                    let mut config = forward_config("127.0.0.1", false);
                    config.local_port = 0;
                    if index % 2 == 1 {
                        config.direction = PortForwardDirection::Dynamic;
                    }
                    start.wait();
                    SshService::bind_forward_listener(&config, "test").unwrap()
                })
            })
            .collect();
        // Retain every listener, including those returned by an earlier worker,
        // until all allocations and collision assertions have completed.
        let bound: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        let ports: HashSet<_> = bound
            .iter()
            .map(|(_, config, _)| config.local_port)
            .collect();
        assert_eq!(ports.len(), COUNT);
        assert!(!ports.contains(&0));
        for (listener, config, address) in &bound {
            assert_eq!(listener.local_addr().unwrap(), *address);
            assert_eq!(config.local_port, address.port());
            assert!(
                TcpListener::bind(*address).is_err(),
                "listener must still own its port"
            );
        }
    }

    #[test]
    fn forward_bind_retains_listener_and_keeps_requested_config_immutable() {
        let mut requested = forward_config("  ", false);
        requested.local_port = 0;
        let before = serde_json::to_value(&requested).unwrap();
        let (listener, actual, address) =
            SshService::bind_forward_listener(&requested, "local").unwrap();
        assert_eq!(serde_json::to_value(&requested).unwrap(), before);
        assert_eq!(actual.local_host, "127.0.0.1");
        assert_ne!(actual.local_port, 0);
        assert_eq!(actual.local_port, address.port());
        assert_eq!(actual.remote_host, requested.remote_host);
        assert_eq!(actual.remote_port, requested.remote_port);
        assert!(!actual.allow_non_loopback_bind);
        let client = TcpStream::connect_timeout(&address, Duration::from_secs(3)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let accepted = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error)
                    if error.kind() == ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(2));
                }
                Err(error) => panic!("retained listener did not accept: {error}"),
            }
        };
        assert_eq!(accepted.local_addr().unwrap(), address);
        assert_eq!(client.peer_addr().unwrap(), address);
    }

    #[test]
    fn forward_bind_ipv6_uses_unambiguous_bound_address() {
        let mut requested = forward_config(" ::1 ", false);
        requested.local_port = 0;
        let (listener, actual, address) =
            SshService::bind_forward_listener(&requested, "local").unwrap();
        assert_eq!(actual.local_host, "::1");
        assert_ne!(actual.local_port, 0);
        assert_eq!(address.to_string(), format!("[::1]:{}", actual.local_port));
        assert_eq!(listener.local_addr().unwrap(), address);
        assert!(address.ip().is_loopback());
    }

    #[test]
    fn forward_bind_listener_preserves_non_loopback_opt_in_policy() {
        let mut requested = forward_config("0.0.0.0", false);
        requested.local_port = 0;
        assert!(SshService::bind_forward_listener(&requested, "local")
            .unwrap_err()
            .contains("allow_non_loopback_bind"));
        requested.allow_non_loopback_bind = true;
        let (listener, actual, address) =
            SshService::bind_forward_listener(&requested, "local").unwrap();
        assert!(actual.allow_non_loopback_bind);
        assert!(address.ip().is_unspecified());
        assert_ne!(actual.local_port, 0);
        assert_eq!(listener.local_addr().unwrap().port(), actual.local_port);
    }

    async fn assert_forward_bind_setup(direction: PortForwardDirection) {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let session_id = connect_fake_service_session(&state).await;
        let mut service = state.lock().await;
        let mut requested = forward_config("127.0.0.1", false);
        requested.direction = direction;
        requested.local_port = 0;
        let mut forwards = Vec::new();
        // The real service entry point dispatches to setup_local_port_forward
        // or setup_dynamic_port_forward and retains their returned handles.
        for _ in 0..2 {
            let id = service
                .setup_port_forward(&session_id, requested.clone())
                .await
                .unwrap();
            let handle = &service.sessions[&session_id].port_forwards[&id];
            assert_ne!(
                handle.config.local_port, 0,
                "handle must advertise the assigned port"
            );
            assert_eq!(handle.config.remote_host, requested.remote_host);
            assert_eq!(handle.config.remote_port, requested.remote_port);
            let info = service.get_port_forward_info(&session_id, &id).unwrap();
            assert_eq!(info.id, id);
            assert_eq!(info.config.local_port, handle.config.local_port);
            let address = SocketAddr::new("127.0.0.1".parse().unwrap(), handle.config.local_port);
            assert!(
                TcpListener::bind(address).is_err(),
                "setup must retain its listener"
            );
            forwards.push((id, address));
        }
        assert_eq!(requested.local_port, 0);
        assert_ne!(forwards[0].1.port(), forwards[1].1.port());
        for (_, address) in &forwards {
            tokio::time::timeout(Duration::from_secs(3), async {
                let mut client = tokio::net::TcpStream::connect(*address).await.unwrap();
                if matches!(requested.direction, PortForwardDirection::Dynamic) {
                    // An invalid SOCKS version closes after the real accept,
                    // without requesting any SSH channel or remote connection.
                    client.write_all(&[4, 0]).await.unwrap();
                }
                // Local forwarding accepts then fails its channel open on this
                // dummy Session (no socket/authentication). Both paths must close
                // the accepted client, proving each advertised listener serves.
                let mut byte = [0];
                match client.read(&mut byte).await {
                    Ok(0) => {}
                    Err(error)
                        if matches!(
                            error.kind(),
                            ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                        ) => {}
                    result => panic!("dummy forward should close the accepted client: {result:?}"),
                }
            })
            .await
            .expect("forward accept/client cleanup must be bounded");
        }
        for (id, address) in forwards {
            let forward = service
                .sessions
                .get_mut(&session_id)
                .unwrap()
                .port_forwards
                .remove(&id)
                .unwrap();
            forward.handle.abort();
            let outcome = tokio::time::timeout(Duration::from_secs(3), forward.handle)
                .await
                .expect("listener shutdown must be bounded");
            assert!(outcome.unwrap_err().is_cancelled());
            // Accepted connections may leave normal TCP TIME_WAIT behind. Check
            // that no listener remains rather than treating TIME_WAIT as a leak.
            let error = tokio::time::timeout(
                Duration::from_secs(3),
                tokio::net::TcpStream::connect(address),
            )
            .await
            .expect("closed listener check must be bounded")
            .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::ConnectionRefused);
        }
    }

    #[tokio::test]
    async fn forward_bind_local_setup_returns_actual_ports_accepts_and_releases() {
        assert_forward_bind_setup(PortForwardDirection::Local).await;
    }

    #[tokio::test]
    async fn forward_bind_dynamic_setup_returns_actual_ports_accepts_and_releases() {
        assert_forward_bind_setup(PortForwardDirection::Dynamic).await;
    }

    #[tokio::test]
    async fn forward_bind_setup_explicit_collision_never_falls_back_or_stores_a_handle() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let session_id = connect_fake_service_session(&state).await;
        let mut service = state.lock().await;
        // Keep this original listener alive throughout; do not probe and release.
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = occupied.local_addr().unwrap();
        for direction in [PortForwardDirection::Local, PortForwardDirection::Dynamic] {
            let mut requested = forward_config("127.0.0.1", false);
            requested.direction = direction;
            requested.local_port = address.port();
            let error = service
                .setup_port_forward(&session_id, requested.clone())
                .await
                .unwrap_err();
            assert!(error.starts_with("Failed to bind"));
            assert_eq!(requested.local_port, address.port());
            assert!(service.sessions[&session_id].port_forwards.is_empty());
            assert_eq!(occupied.local_addr().unwrap(), address);
        }
    }

    #[tokio::test]
    async fn forward_bind_info_requires_live_handle_in_owning_session() {
        let state = Arc::new(tokio::sync::Mutex::new(empty_test_service()));
        let owner = connect_fake_service_session(&state).await;
        let other = connect_fake_service_session(&state).await;
        assert_ne!(owner, other);
        let mut service = state.lock().await;
        for direction in [PortForwardDirection::Local, PortForwardDirection::Dynamic] {
            let mut requested = forward_config("127.0.0.1", false);
            requested.direction = direction;
            requested.local_port = 0;
            let id = service.setup_port_forward(&owner, requested).await.unwrap();
            let mut info = service.get_port_forward_info(&owner, &id).unwrap();
            assert_eq!(info.id, id);
            assert_ne!(info.config.local_port, 0);
            let address = SocketAddr::new("127.0.0.1".parse().unwrap(), info.config.local_port);
            assert!(TcpListener::bind(address).is_err());
            assert!(service
                .get_port_forward_info("missing-session", &id)
                .is_err());
            assert!(service.get_port_forward_info(&other, &id).is_err());
            assert!(service
                .get_port_forward_info(&owner, "missing-forward")
                .is_err());
            // Returned metadata is independent of the active handle's config.
            info.config.local_port = 1;
            assert_eq!(
                service
                    .get_port_forward_info(&owner, &id)
                    .unwrap()
                    .config
                    .local_port,
                address.port()
            );
            let forward = service
                .sessions
                .get_mut(&owner)
                .unwrap()
                .port_forwards
                .get_mut(&id)
                .unwrap();
            forward.handle.abort();
            let stopped = tokio::time::timeout(Duration::from_secs(3), &mut forward.handle)
                .await
                .expect("aborted forward must finish promptly");
            assert!(stopped.unwrap_err().is_cancelled());
            assert!(forward.handle.is_finished());
            assert!(
                service.get_port_forward_info(&owner, &id).is_err(),
                "finished handle is not active metadata"
            );
            service
                .sessions
                .get_mut(&owner)
                .unwrap()
                .port_forwards
                .remove(&id);
            assert!(service.get_port_forward_info(&owner, &id).is_err());
            // No client connected in this case, so no TIME_WAIT can mask a
            // retained listener. Rebinding is only a post-shutdown assertion.
            let released =
                TcpListener::bind(address).expect("finished forward must release its port");
            assert_eq!(released.local_addr().unwrap(), address);
        }
    }

    // ── Profile-aware SSH home (t91) ────────────────────────────
    //
    // These tests never install the process-wide app identity or SSH home
    // (tests/isolated_ssh_home.rs does, in its own process). Isolated
    // resolution is driven through `ssh_home::home_dir_with`, and every "OS
    // home" is a temp dir; the real ~/.ssh is never opened.

    use sorng_core::ssh_home::{home_dir_with, UNINSTALLED_ISOLATED_HOME_ERROR};

    const ISOLATED_ID: &str = "com.sortofremote.ng.e2e";

    /// `<temp>/com.sortofremote.ng.e2e/ssh-home`, not created.
    fn isolated_ssh_home(root: &Path) -> std::path::PathBuf {
        root.join(ISOLATED_ID)
            .join(sorng_core::ssh_home::ISOLATED_SSH_HOME_DIRNAME)
    }

    /// A stand-in for the user's real home with a `known_hosts` the isolated
    /// profile must never touch. Returns the home and the file's bytes.
    fn sentinel_os_home(root: &Path) -> (std::path::PathBuf, Vec<u8>) {
        let home = root.join("real-home");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        let known_hosts = home.join(".ssh").join("known_hosts");
        write_fixture_known_hosts(
            &known_hosts,
            &[("[isolated.example.test]:2222", b"real-home-fixture-key")],
        );
        let bytes = std::fs::read(&known_hosts).unwrap();
        (home, bytes)
    }

    fn assert_sentinel_untouched(home: &Path, bytes: &[u8]) {
        assert_eq!(
            std::fs::read(home.join(".ssh").join("known_hosts")).unwrap(),
            bytes,
            "the OS home known_hosts must stay byte-identical"
        );
        assert_eq!(std::fs::read_dir(home.join(".ssh")).unwrap().count(), 1);
    }

    #[test]
    fn production_known_hosts_defaults_are_byte_identical_to_the_pre_t91_expressions() {
        let legacy_default = || -> Result<String, String> {
            Ok(dirs::home_dir()
                .ok_or_else(|| {
                    "Unable to determine the home directory for known_hosts".to_string()
                })?
                .join(".ssh")
                .join("known_hosts")
                .to_string_lossy()
                .to_string())
        };
        let legacy_verification = || -> Result<String, String> {
            Ok(dirs::home_dir()
                .ok_or_else(|| {
                    "Host key verification failed: unable to determine the home directory for known_hosts"
                        .to_string()
                })?
                .join(".ssh")
                .join("known_hosts")
                .to_string_lossy()
                .to_string())
        };

        // This test process never installs an identity, so it is production.
        assert_eq!(
            sorng_core::ssh_home::home_dir(dirs::home_dir),
            Ok(dirs::home_dir())
        );
        assert_eq!(default_known_hosts_path(), legacy_default());
        assert_eq!(
            default_known_hosts_path_in(dirs::home_dir()),
            legacy_default()
        );
        assert_eq!(
            verification_known_hosts_path_in(dirs::home_dir()),
            legacy_verification()
        );

        // An unresolvable OS home keeps each site's own message.
        let calls = std::cell::Cell::new(0);
        let no_home = home_dir_with(false, None, || {
            calls.set(calls.get() + 1);
            None
        })
        .unwrap();
        assert_eq!(calls.get(), 1);
        assert_eq!(
            default_known_hosts_path_in(no_home.clone()),
            Err("Unable to determine the home directory for known_hosts".to_string())
        );
        assert_eq!(
            verification_known_hosts_path_in(no_home),
            Err(
                "Host key verification failed: unable to determine the home directory for known_hosts"
                    .to_string()
            )
        );
    }

    #[test]
    fn isolated_known_hosts_defaults_resolve_only_under_the_ssh_home() {
        let temp = tempfile::tempdir().unwrap();
        let ssh_home = isolated_ssh_home(temp.path());
        let expected = ssh_home
            .join(".ssh")
            .join("known_hosts")
            .to_string_lossy()
            .to_string();

        let never_os_home = || -> Option<std::path::PathBuf> {
            panic!("an isolated profile must not resolve the OS home")
        };
        let resolved = home_dir_with(true, Some(ssh_home.as_path()), never_os_home).unwrap();
        assert_eq!(
            default_known_hosts_path_in(resolved.clone()),
            Ok(expected.clone())
        );
        assert_eq!(verification_known_hosts_path_in(resolved), Ok(expected));

        // Isolated without an installed home: both sites fail closed with
        // the resolver's message before any path exists.
        let uninstalled = home_dir_with(true, None, never_os_home);
        assert_eq!(
            uninstalled.clone().and_then(default_known_hosts_path_in),
            Err(UNINSTALLED_ISOLATED_HOME_ERROR.to_string())
        );
        assert_eq!(
            uninstalled.and_then(verification_known_hosts_path_in),
            Err(UNINSTALLED_ISOLATED_HOME_ERROR.to_string())
        );
    }

    #[test]
    fn isolated_first_use_still_prompts_and_writes_only_the_isolated_known_hosts() {
        struct RecordingEmitter(StdMutex<Vec<serde_json::Value>>);
        impl sorng_core::events::AppEventEmitter for RecordingEmitter {
            fn emit_event(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
                assert_eq!(event, "ssh://host-key-prompt");
                self.0.lock().unwrap().push(payload);
                Ok(())
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let (os_home, sentinel) = sentinel_os_home(temp.path());
        let ssh_home = isolated_ssh_home(temp.path());
        let os_home_calls = std::cell::Cell::new(0);
        let resolved = home_dir_with(true, Some(ssh_home.as_path()), || {
            os_home_calls.set(os_home_calls.get() + 1);
            Some(os_home.clone())
        })
        .unwrap();
        assert_eq!(os_home_calls.get(), 0);
        let known_hosts_path = verification_known_hosts_path_in(resolved).unwrap();
        assert!(!Path::new(&known_hosts_path).exists());

        let _guard = install_active_runtime_for_tests(temp.path().join("databases"), "db-t91");
        let host_key = b"isolated-first-use-host-key";
        let host_key_info = fixture_host_key_info(host_key);
        let mut config = tcp_test_config();
        config.host = "isolated.example.test".to_string();
        config.port = 2222;
        config.strict_host_key_checking = true;
        assert!(config.known_hosts_path.is_none() && config.also_write_known_hosts);

        // The same steps verify_host_key takes for an endpoint nobody has
        // decided on: the Trust Center is empty and the fresh isolated file
        // does not exist, so the host is unknown. The OS home file lists this
        // exact endpoint and must not be consulted.
        assert_eq!(
            host_key_trust::verify(&config.host, config.port, &host_key_info).unwrap(),
            host_key_trust::TrustState::Unknown
        );
        let mut session = Session::new().unwrap();
        let check = {
            let mut known_hosts = session.known_hosts().unwrap();
            read_known_hosts_if_present(&mut known_hosts, Path::new(&known_hosts_path)).unwrap();
            known_hosts.check_port(&config.host, config.port, host_key)
        };
        assert!(matches!(check, ssh2::CheckResult::NotFound));
        assert!(!SshService::should_accept_new_host_key(&config, check));

        // ...which means the user is prompted (TOFU), exactly as before.
        let emitter = Arc::new(RecordingEmitter(StdMutex::new(Vec::new())));
        let mut service = empty_test_service();
        service.event_emitter = Some(emitter.clone() as sorng_core::events::DynEventEmitter);
        let session_id = "t91-isolated-first-use";
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let decision = runtime.block_on(async {
            let respond = async {
                loop {
                    let sender = PENDING_HOST_KEY_PROMPTS.lock().unwrap().remove(session_id);
                    if let Some(sender) = sender {
                        sender
                            .send(SshHostKeyPromptDecision::AcceptAndSave)
                            .unwrap();
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            };
            let prompt = service.prompt_for_host_key_decision_with_timeout(
                session_id,
                &config,
                &host_key_info,
                SshHostKeyPromptStatus::FirstUse,
                Duration::from_secs(5),
            );
            tokio::join!(prompt, respond).0
        });
        assert_eq!(decision, Ok(SshHostKeyPromptDecision::AcceptAndSave));
        {
            let events = emitter.0.lock().unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["status"], "first_use");
            assert_eq!(events[0]["host"], "isolated.example.test");
        }

        let persistence = HostKeyPersistenceContext {
            config: &config,
            known_hosts_path: &known_hosts_path,
            host_key,
            host_key_info: &host_key_info,
            key_type: ssh2::HostKeyType::Ed25519,
            replace_existing: false,
        };
        service
            .apply_host_key_decision(&mut session, &persistence, decision.unwrap())
            .unwrap();

        assert_eq!(
            host_key_trust::verify(&config.host, config.port, &host_key_info).unwrap(),
            host_key_trust::TrustState::Trusted
        );
        let written = std::fs::read_to_string(&known_hosts_path).unwrap();
        let lines: Vec<&str> = written.lines().filter(|line| !line.is_empty()).collect();
        assert_eq!(lines.len(), 1, "{written}");
        assert!(lines[0].starts_with("[isolated.example.test]:2222 "));
        assert_eq!(os_home_calls.get(), 0);
        assert_sentinel_untouched(&os_home, &sentinel);
    }

    #[test]
    fn isolated_known_hosts_opt_out_leaves_the_isolated_file_absent() {
        let temp = tempfile::tempdir().unwrap();
        let (os_home, sentinel) = sentinel_os_home(temp.path());
        let ssh_home = isolated_ssh_home(temp.path());
        let known_hosts_path = verification_known_hosts_path_in(
            home_dir_with(true, Some(ssh_home.as_path()), || Some(os_home.clone())).unwrap(),
        )
        .unwrap();
        let _guard =
            install_active_runtime_for_tests(temp.path().join("databases"), "db-t91-opt-out");

        let host_key = b"isolated-opt-out-host-key";
        let host_key_info = fixture_host_key_info(host_key);
        let mut config = tcp_test_config();
        config.host = "isolated.example.test".to_string();
        config.port = 2222;
        config.also_write_known_hosts = false;
        let persistence = HostKeyPersistenceContext {
            config: &config,
            known_hosts_path: &known_hosts_path,
            host_key,
            host_key_info: &host_key_info,
            key_type: ssh2::HostKeyType::Ed25519,
            replace_existing: false,
        };

        empty_test_service()
            .apply_host_key_decision(
                &mut Session::new().unwrap(),
                &persistence,
                SshHostKeyPromptDecision::AcceptAndSave,
            )
            .unwrap();

        assert_eq!(
            host_key_trust::verify(&config.host, config.port, &host_key_info).unwrap(),
            host_key_trust::TrustState::Trusted
        );
        assert!(!Path::new(&known_hosts_path).exists());
        assert!(!ssh_home.exists());
        assert_sentinel_untouched(&os_home, &sentinel);
    }
}

#[cfg(test)]
#[path = "loopback_route_tests.rs"]
mod loopback_route_tests;
