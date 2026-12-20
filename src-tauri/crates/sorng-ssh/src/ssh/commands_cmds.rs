use super::output_state::*;
use super::types::*;

fn redact_result<T>(result: Result<T, String>) -> Result<T, String> {
    crate::ssh_commands::redact_ssh_command_result(result)
}

#[tauri::command]
pub async fn connect_ssh(
    state: tauri::State<'_, SshServiceState>,
    config: SshConnectionConfig,
) -> Result<String, String> {
    redact_result(
        super::service::connect_ssh_on_state_observed(
            state.inner(),
            config,
            super::service::SshEstablishmentOrigin::Terminal,
        )
        .await,
    )
}

#[tauri::command]
pub async fn execute_command_with_preview(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    command: String,
    timeout: Option<u64>,
    channel: tauri::ipc::Channel<Vec<u8>>,
) -> Result<String, String> {
    // Bound both transferred bytes and IPC calls, even for byte-at-a-time output.
    let mut remaining = 8192usize;
    let mut messages = 128usize;
    redact_result(
        super::service::execute_command_with_preview_on_state(
            state.inner(),
            &session_id,
            command,
            timeout,
            move |bytes| {
                let count = bytes.len().min(remaining);
                if count == 0 || messages == 0 {
                    return;
                }
                remaining -= count;
                messages -= 1;
                if channel.send(bytes[..count].to_vec()).is_err() {
                    messages = 0;
                }
            },
        )
        .await,
    )
}

#[tauri::command]
pub async fn execute_command(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    command: String,
    timeout: Option<u64>,
) -> Result<String, String> {
    // The global service guard must not span the exec: it would queue
    // keystrokes (`send_ssh_input`) behind every stats poll.
    redact_result(
        super::service::execute_command_on_state(state.inner(), &session_id, command, timeout)
            .await,
    )
}

#[tauri::command]
pub async fn execute_command_interactive(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    command: String,
) -> Result<String, String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.execute_command_interactive(&session_id, command).await)
}

#[tauri::command]
pub async fn start_shell(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<String, String> {
    let mut ssh = state.lock().await;
    let emitter = ssh
        .event_emitter
        .clone()
        .ok_or_else(|| "No event emitter configured".to_string())?;
    redact_result(ssh.start_shell(&session_id, emitter).await)
}

/// Bind an explicitly reviewed single line to the interactive shell the
/// operator saw. Never replay it into a replacement shell after reconnect.
#[tauri::command]
pub async fn submit_reviewed_ssh_line(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    expected_shell_id: String,
    command: String,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(
        ssh.submit_reviewed_line(&session_id, &expected_shell_id, command)
            .await,
    )
}

#[tauri::command]
pub async fn send_ssh_input(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.send_shell_input(&session_id, data).await)
}

/// A distinct command intentionally fails closed on older native runtimes.
#[tauri::command]
pub async fn send_ssh_credential_input(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    expected_shell_id: String,
    data: String,
    validity: Option<SshCredentialInputValidity>,
) -> Result<(), String> {
    let data = zeroize::Zeroizing::new(data);
    validate_credential_input(&data)?;
    let mut ssh = state.lock().await;
    redact_result(ssh.send_shell_bound_secret_input(
        &session_id,
        &expected_shell_id,
        data,
        validity,
    ))
}

fn validate_credential_input(data: &str) -> Result<(), String> {
    if data.is_empty()
        || data.encode_utf16().count() > 1024
        || data
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
    {
        return Err("Credential input is empty, oversized or contains control characters".into());
    }
    Ok(())
}

#[cfg(test)]
mod credential_input_tests {
    use super::validate_credential_input;

    #[test]
    fn credential_input_accepts_unicode_and_rejects_controls_and_oversize() {
        assert!(validate_credential_input("user päss!🔒").is_ok());
        assert!(validate_credential_input(&"a".repeat(1024)).is_ok());
        for value in [
            "",
            "secret\n",
            "secret\r",
            "secret\t",
            "secret\u{1b}",
            "secret\u{85}",
            "secret\u{2028}",
        ] {
            assert!(validate_credential_input(value).is_err());
        }
        assert!(validate_credential_input(&"a".repeat(1025)).is_err());
        assert!(validate_credential_input(&"🔒".repeat(513)).is_err());
    }
}

#[tauri::command]
pub async fn resize_ssh_shell(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.resize_shell(&session_id, cols, rows).await)
}

#[tauri::command]
pub async fn setup_port_forward(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    config: PortForwardConfig,
) -> Result<String, String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.setup_port_forward(&session_id, config).await)
}

/// Return the actual bound endpoint of one forward owned by this SSH session.
/// The legacy setup command continues returning its ID for existing callers.
#[tauri::command]
pub async fn get_ssh_port_forward(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    forward_id: String,
) -> Result<PortForwardInfo, String> {
    let ssh = state.lock().await;
    redact_result(ssh.get_port_forward_info(&session_id, &forward_id))
}

#[tauri::command]
pub async fn list_directory(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    path: String,
) -> Result<Vec<String>, String> {
    let mut ssh = state.lock().await;
    let entries = redact_result(ssh.list_directory(&session_id, &path).await)?;
    Ok(entries.into_iter().map(|e| e.path.to_string()).collect())
}

#[tauri::command]
pub async fn upload_file(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    local_path: String,
    remote_path: String,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(
        ssh.upload_file(&session_id, &local_path, &remote_path)
            .await,
    )
}

#[tauri::command]
pub async fn download_file(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    remote_path: String,
    local_path: String,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(
        ssh.download_file(&session_id, &remote_path, &local_path)
            .await,
    )
}

#[tauri::command]
pub async fn disconnect_ssh(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<(), String> {
    redact_result(super::service::disconnect_ssh_on_state(state.inner(), &session_id).await)
}

#[tauri::command]
pub async fn get_session_info(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<SshSessionInfo, String> {
    let ssh = state.lock().await;
    redact_result(ssh.get_session_info(&session_id).await)
}

/// Passive owned-actor observations; does not return configuration or probe peers.
#[tauri::command]
pub async fn get_ssh_route_health(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<sorng_core::route_health::RouteHealthSnapshot, String> {
    state.lock().await.route_health(&session_id)
}

#[tauri::command]
pub async fn list_sessions(
    state: tauri::State<'_, SshServiceState>,
) -> Result<Vec<SshSessionInfo>, String> {
    let ssh = state.lock().await;
    Ok(ssh.list_sessions().await)
}

#[tauri::command]
pub async fn execute_script(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    script: String,
    interpreter: Option<String>,
) -> Result<super::types::ScriptExecutionResult, String> {
    redact_result(
        super::service::execute_script_on_state(
            state.inner(),
            &session_id,
            &script,
            interpreter.as_deref(),
        )
        .await,
    )
}

/// Deploy a script to its existing interactive terminal, retaining the PTY.
#[tauri::command]
pub async fn execute_script_in_terminal(
    state: tauri::State<'_, SshServiceState>, session_id: String,
    expected_shell_id: String, script: String, interpreter: Option<String>,
) -> Result<(), String> {
    redact_result(super::service::execute_script_in_terminal_on_state(state.inner(), &session_id, &expected_shell_id, &script, interpreter.as_deref()).await)
}

/// Streaming script execution: returns the execution id immediately; output
/// arrives as `ssh-script-output` events followed by one
/// `ssh-script-finished`. The service lock is held only for upload + exec.
#[tauri::command]
pub async fn execute_script_stream(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    script: String,
    interpreter: Option<String>,
    execution_id: Option<String>,
) -> Result<String, String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.execute_script_stream(
        &session_id,
        &script,
        interpreter.as_deref(),
        execution_id,
    ))
}

/// Cancels an in-flight streamed script execution. Returns whether the
/// execution was still running.
#[tauri::command]
pub async fn cancel_script_execution(
    state: tauri::State<'_, SshServiceState>,
    execution_id: String,
) -> Result<bool, String> {
    let ssh = state.lock().await;
    Ok(ssh.cancel_script_execution(&execution_id))
}

#[tauri::command]
pub async fn transfer_file_scp(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    local_path: String,
    remote_path: String,
    direction: TransferDirection,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(
        ssh.transfer_file_scp(&session_id, &local_path, &remote_path, direction)
            .await,
    )
}

#[tauri::command]
pub async fn get_system_info(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<SystemInfo, String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.get_system_info(&session_id).await)
}

#[tauri::command]
pub async fn monitor_process(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    process_name: String,
) -> Result<Vec<ProcessInfo>, String> {
    let mut ssh = state.lock().await;
    redact_result(ssh.monitor_process(&session_id, &process_name).await)
}

#[tauri::command]
pub async fn update_ssh_session_auth(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    password: Option<String>,
    private_key_path: Option<String>,
    private_key_passphrase: Option<String>,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    redact_result(
        ssh.update_session_auth(
            &session_id,
            password,
            private_key_path,
            private_key_passphrase,
        )
        .await,
    )
}

#[tauri::command]
pub async fn validate_ssh_key_file(
    state: tauri::State<'_, SshServiceState>,
    key_path: String,
    passphrase: Option<String>,
) -> Result<bool, String> {
    let ssh = state.lock().await;
    redact_result(
        ssh.validate_key_file(&key_path, passphrase.as_deref())
            .await,
    )
}

#[tauri::command]
pub async fn test_ssh_connection(
    state: tauri::State<'_, SshServiceState>,
    config: SshConnectionConfig,
) -> Result<String, String> {
    redact_result(super::service::test_ssh_connection_on_state(state.inner(), config).await)
}

#[tauri::command]
pub async fn generate_ssh_key(
    state: tauri::State<'_, SshServiceState>,
    key_type: String,
    bits: Option<usize>,
    passphrase: Option<String>,
) -> Result<(String, String), String> {
    let ssh = state.lock().await;
    redact_result(ssh.generate_ssh_key(&key_type, bits, passphrase).await)
}

/// Legacy replay: return only the newest 256 KiB (whole UTF-8 characters).
/// Use get_terminal_buffer_snapshot to page through larger histories.
#[tauri::command]
pub fn get_terminal_buffer(session_id: String) -> Result<String, String> {
    terminal_buffer_legacy_text(&session_id)
}

/// Get a sequence-aware bounded terminal replay snapshot. The legacy plain
/// string command above remains available for older renderers.
#[tauri::command]
pub fn get_terminal_buffer_snapshot(
    session_id: String,
    generation: Option<u64>,
    after_sequence: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TerminalBufferSnapshot, String> {
    terminal_buffer_snapshot_page(&session_id, generation, after_sequence, max_bytes)
}

/// Main owns global config; each window renews its own pressure report.
/// Fixed budgets also shrink under emergency pressure/shared safety limits.
#[tauri::command]
pub fn configure_terminal_buffering(
    window: tauri::Window,
    config: Option<TerminalBufferConfig>,
    pressure: TerminalMemoryPressure,
) -> Result<TerminalBufferDiagnostics, String> {
    configure_terminal_buffering_state(window.label(), config, pressure)
}

/// Clear the terminal buffer for a session
#[tauri::command]
pub fn clear_terminal_buffer(session_id: String) -> Result<(), String> {
    clear_terminal_buffer_state(&session_id)?;
    Ok(())
}

/// Check if an SSH session is still alive and has an active shell
#[tauri::command]
pub async fn is_session_alive(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<bool, String> {
    let ssh = state.lock().await;
    Ok(ssh.is_session_alive(&session_id))
}

/// Get info about an active shell for a session
#[tauri::command]
pub async fn get_shell_info(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<Option<String>, String> {
    let ssh = state.lock().await;
    Ok(ssh.active_shell_id(&session_id))
}

/// Reattach to an existing SSH session - restarts the shell event listeners
/// without creating a new connection
#[tauri::command]
pub async fn reattach_session(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<String, String> {
    let mut ssh = state.lock().await;

    if !ssh.sessions.contains_key(&session_id) {
        return Err("Session not found - may have been disconnected".to_string());
    }

    let emitter = ssh
        .event_emitter
        .clone()
        .ok_or_else(|| "No event emitter configured".to_string())?;
    redact_result(ssh.start_shell(&session_id, emitter).await)
}

/// Validate a mixed chain configuration and return per-hop info.
#[tauri::command]
pub fn validate_mixed_chain(
    chain: super::types::MixedChainConfig,
) -> Result<super::types::MixedChainStatus, String> {
    redact_result(super::service::SshService::validate_mixed_chain(&chain))
}

/// Convert legacy jump_hosts list into a MixedChainConfig.
#[tauri::command]
pub fn jump_hosts_to_mixed_chain(
    jump_hosts: Vec<super::types::JumpHostConfig>,
) -> super::types::MixedChainConfig {
    super::service::SshService::jump_hosts_to_mixed_chain(&jump_hosts)
}

/// Convert legacy proxy_chain into a MixedChainConfig.
#[tauri::command]
pub fn proxy_chain_to_mixed_chain(
    proxy_chain: super::types::ProxyChainConfig,
) -> super::types::MixedChainConfig {
    super::service::SshService::proxy_chain_to_mixed_chain(&proxy_chain)
}

/// Test connectivity through a full mixed chain to the target SSH host.
#[tauri::command]
pub async fn test_mixed_chain_connection(
    state: tauri::State<'_, SshServiceState>,
    config: super::types::SshConnectionConfig,
) -> Result<String, String> {
    redact_result(super::service::test_ssh_connection_on_state(state.inner(), config).await)
}

/// Check whether the system supports security-key (FIDO2/U2F) SSH key types.
#[tauri::command]
pub async fn check_fido2_support() -> Result<super::fido2::SkSupportStatus, String> {
    Ok(super::fido2::check_sk_support().await)
}

/// Enumerate connected FIDO2 authenticator devices.
#[tauri::command]
pub async fn list_fido2_devices() -> Result<Vec<super::fido2::Fido2DeviceInfo>, String> {
    let provider = super::fido2::OpenSshSkProvider::new();
    redact_result(super::fido2::Fido2Provider::enumerate_devices(&provider).await)
}

/// Generate a FIDO2 security-key SSH key pair (ed25519-sk or ecdsa-sk).
///
/// The user will be prompted to touch their security key during generation.
#[tauri::command]
pub async fn generate_sk_ssh_key(
    state: tauri::State<'_, SshServiceState>,
    request: super::types::SkKeyGenerationRequest,
) -> Result<super::types::SkKeyGenerationResponse, String> {
    let ssh = state.lock().await;
    redact_result(ssh.generate_sk_key_full(request).await)
}

/// List resident (discoverable) credentials stored on a FIDO2 authenticator.
#[tauri::command]
pub async fn list_fido2_resident_credentials(
    device_path: Option<String>,
    pin: Option<String>,
) -> Result<Vec<super::types::Fido2ResidentCredentialInfo>, String> {
    let provider = super::fido2::OpenSshSkProvider::new();
    let creds = redact_result(
        super::fido2::Fido2Provider::list_resident_credentials(
            &provider,
            device_path.as_deref(),
            pin.as_deref(),
        )
        .await,
    )?;

    Ok(creds
        .into_iter()
        .map(|c| super::types::Fido2ResidentCredentialInfo {
            rp_id: c.rp_id,
            user: c.user,
            algorithm: c
                .algorithm
                .map(|a| a.as_openssh_str().to_string())
                .unwrap_or_default(),
            public_key: c.public_key.map(|pk| pk.to_openssh_pubkey()),
        })
        .collect())
}

/// Detect whether a given key file is an SK (security-key) type and return its algorithm.
#[tauri::command]
pub async fn detect_sk_key_type(key_path: String) -> Result<Option<String>, String> {
    let content = tokio::fs::read_to_string(&key_path).await.map_err(|e| {
        crate::ssh_commands::redact_ssh_command_error(format!("Failed to read key file: {}", e))
    })?;

    Ok(super::fido2::detect_sk_algorithm(&content).map(|a| a.as_openssh_str().to_string()))
}

/// Validate an SSH key file, including SK (security-key) types.
#[tauri::command]
pub async fn validate_ssh_key_file_extended(
    key_path: String,
    _passphrase: Option<String>,
) -> Result<SshKeyFileInfo, String> {
    let content = tokio::fs::read_to_string(&key_path).await.map_err(|e| {
        crate::ssh_commands::redact_ssh_command_error(format!("Failed to read key file: {}", e))
    })?;

    let is_sk = super::fido2::is_sk_private_key(&content);
    let sk_algorithm = super::fido2::detect_sk_algorithm(&content);
    let is_encrypted = content.contains("ENCRYPTED");
    let is_valid = content.contains("-----BEGIN") && content.contains("PRIVATE KEY-----");

    Ok(SshKeyFileInfo {
        path: key_path,
        is_valid: is_valid || is_sk,
        is_sk,
        sk_algorithm: sk_algorithm.map(|a| a.as_openssh_str().to_string()),
        is_encrypted,
        needs_touch: is_sk,
    })
}

/// Get full compression information (config + stats + negotiated algorithms)
/// for a live SSH session.
#[tauri::command]
pub async fn get_ssh_compression_info(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<super::types::SshCompressionInfo, String> {
    let ssh = state.lock().await;
    ssh.get_compression_info(&session_id)
}

/// Update compression configuration on a live session.
/// Only adaptive / tracking / SFTP settings can be changed at runtime — the
/// negotiated transport-level algorithm is immutable after handshake.
#[tauri::command]
pub async fn update_ssh_compression_config(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    config: super::types::SshCompressionConfig,
) -> Result<super::types::SshCompressionInfo, String> {
    let mut ssh = state.lock().await;
    ssh.update_compression_config(&session_id, config)
}

/// Reset compression statistics counters for a session.
#[tauri::command]
pub async fn reset_ssh_compression_stats(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
) -> Result<(), String> {
    let mut ssh = state.lock().await;
    ssh.reset_compression_stats(&session_id)
}

/// Return the list of compression algorithms supported by the linked SSH library.
#[tauri::command]
pub fn list_ssh_compression_algorithms() -> Vec<String> {
    super::service::SshService::list_supported_compression_algorithms()
}

/// Check whether SFTP transfer data should be compressed for a given session
/// and (optional) file name.
#[tauri::command]
pub async fn should_compress_sftp(
    state: tauri::State<'_, SshServiceState>,
    session_id: String,
    file_name: Option<String>,
) -> Result<bool, String> {
    let ssh = state.lock().await;
    let session = ssh
        .sessions
        .get(&session_id)
        .ok_or_else(|| format!("Session not found: {session_id}"))?;
    Ok(super::service::SshService::should_compress_sftp_transfer(
        &session.config.compression_config,
        file_name.as_deref(),
    ))
}
