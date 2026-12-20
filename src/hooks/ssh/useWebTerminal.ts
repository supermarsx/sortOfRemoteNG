import { resolveSshProtocolConfig } from "../../utils/ssh/sshProtocolConfig";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { signalMcpLine, useMcpLineFlash } from "../window/mcpInputFeedback";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { captureNativeCredentialTarget } from "../../utils/security/credentialTyping";
import {
  canOpenTerminalLink,
  openTerminalLink,
} from "../../utils/ssh/terminalLinks";
import { SettingsManager } from "../../utils/settings/settingsManager";
import { generateId } from "../../utils/core/id";
import {
  recordSessionActivity,
  type SessionActivityContext,
} from "../../utils/monitoring/sessionActivityLog";
import { captureSessionDatabaseAccess } from "../../utils/session/sessionDatabaseOwnership";
import { TOTPConfig } from "../../types/settings/settings";
import { useTerminalRecorder } from "../recording/useTerminalRecorder";
import { useMacroRecorder } from "../recording/useMacroRecorder";
import { useTerminalAppLibrary } from "../recording/useTerminalAppLibrary";
import {
  TerminalMacro,
  SavedRecording,
} from "../../types/recording/macroTypes";
import * as macroService from "../../utils/recording/macroService";
import { invoke } from "@tauri-apps/api/core";
import { message } from "@tauri-apps/plugin-dialog";
import { copySecretToClipboard } from "../../utils/security/credentialClipboard";
import {
  channelFailure,
  terminalInput,
  useLiveMcpTab,
  useMcpVirtualFocus,
} from "../window/useLiveMcpTab";
import { mcpToolExposed } from "../../types/mcp/mcpServer";
import { listen, emit } from "@tauri-apps/api/event";
import {
  ConnectionSession,
  MAX_SESSION_VPN_LEASE_BINDINGS,
} from "../../types/connection/connection";
import { useConnections } from "../../contexts/useConnections";
import { useRuntimeCredentialVault } from "../security/useRuntimeCredentialVault";
import { useRuntimeVaultTotp } from "../security/useRuntimeVaultTotp";
import { withoutConnectionLocalCredentials } from "../../utils/security/runtimeCredentialVault";
import { resolveRuntimeConnection } from "../../utils/session/runtimeConnectionRegistry";
import { useToastContext } from "../../contexts/ToastContext";
import { useSettings } from "../../contexts/SettingsContext";
import { useSessionFullscreen } from "../session/useSessionFullscreen";
import { debugLog } from "../../utils/core/debugLogger";
import { mergeSSHTerminalConfig } from "../../types/settings/settings";
import { ManagedScript, OSTag } from "../../components/recording/ScriptManager";
import {
  verifyIdentity,
  trustIdentity,
  resolveEffectiveTrustPolicy,
  type SshHostKeyIdentity,
  type TrustVerifyResult,
} from "../../utils/auth/trustStore";
import {
  formatRuntimeNetworkPathError,
  resolveRuntimeNetworkPath,
  type RuntimeNetworkPath,
} from "../../utils/network/resolveRuntimeNetworkPath";
import {
  acquireSessionVpnLeases,
  createVpnLeaseAttemptOwnerId,
  releaseSessionVpnLeases,
  vpnLeaseCleanupError,
} from "../../utils/network/vpnSessionLeases";
import {
  cleanupSessionVpnBackend,
  sessionVpnBackendIds,
  sessionVpnLeaseOwnerIds,
  withSessionVpnBackendStatus,
  withSessionVpnLeaseBinding,
  withoutSessionVpnLeaseOwner,
} from "../../utils/network/sessionVpnLeaseCleanup";
import { redactSecrets } from "../../utils/errors/redact";
import {
  createPromptMemory,
  requestPrompt,
  type PromptDecision,
  type PromptMemory,
  type PromptRequest,
} from "../../utils/prompts/promptQueue";
import {
  RUN_TRUST_CHOICE,
  RUN_TRUST_LIST_FULL_NOTICE,
  RUN_TRUST_NOT_SAVED_NOTICE,
  sshMacroReplayPrompt,
  sshScriptRunPrompt,
  terminalPastePrompt,
} from "../../utils/prompts/runPromptRequests";
import type { AutomationScope } from "../../types/recording/automationLibrary";
import {
  classifyRunRisk,
  digestRunContent,
  sshMacroRunContent,
  sshScriptCommand,
  sshScriptRunContent,
  scriptTrustSubjectKey,
  type ScriptTrustConnectionBinding,
  type ScriptTrustGrant,
  type ScriptTrustQuery,
  type ScriptTrustRisk,
  type ScriptTrustScope,
  type ScriptTrustSubjectRef,
} from "../../utils/recording/scriptRunTrust";
import {
  consultScriptTrust,
  grantScriptTrust,
  revokeScriptTrust,
  type ScriptTrustRevokeResult,
} from "../../utils/recording/scriptRunTrustStore";
import {
  captureScriptTrustSourceBinding,
  resolveScriptTrustBinding,
} from "../../utils/recording/scriptRunTrustBinding";
import {
  useScriptTrustMarks,
  type ScriptTrustMarkSubject,
} from "../recording/useScriptRunTrust";
import { useSSHCommandHistory } from "./useSSHCommandHistory";
import { useSshQuickActions } from "./useSshQuickActions";
import { normalizeSessionQuickActions } from "../../utils/connection/sessionQuickActions";
import { appendSSHSessionActivity } from "../../utils/ssh/sshSessionActivity";
import {
  classifySshFailure,
  describeSshTransportNotice,
  type SshFailureKind,
} from "../../utils/ssh/sshFailure";
import {
  SSH_SESSION_RECONNECT_EVENT,
  type SshSessionReconnectDetail,
} from "../../utils/ssh/sshReconnectEvent";
import type { CommandExecution } from "../../types/ssh/sshCommandHistory";
import {
  cancelSessionLifecycleActorAttempts,
  finishSessionLifecycleActorAttempt,
  getSessionLifecycleActorGeneration,
  getSessionLifecycleRevision,
  getSessionLifecycleWriterId,
  hasSessionVpnCleanupQuarantine,
  reserveSessionLifecycleActorAttempt,
  withSessionLifecycleAttempt,
  type SessionLifecycleActorAttempt,
} from "../../utils/session/sessionLifecycle";
import { isSafeModeActive } from "../../utils/safeMode/safeModeState";
import {
  getSshReconnectDelayMs,
  resolveSshReconnectPolicy,
} from "../../utils/ssh/sshReconnectPolicy";
import {
  getSshEventRouter,
  type SshClosedEventPayload,
  type SshErrorEventPayload,
  type SshOutputEventPayload,
} from "../../services/session/sshEventRouter";
import {
  formatTerminalOutputGap,
  getTerminalOutputScheduler,
  type TerminalOutputRegistration,
  type TerminalReplaySnapshot,
  type TerminalOutputCursor,
} from "../../services/session/terminalOutputScheduler";

/* ── Internal types ────────────────────────────────────────────── */

/**
 * Stable prefix the backend uses to refuse an unconfirmed (imported/synced)
 * ProxyCommand. Mirrors Rust `PROXY_COMMAND_CONFIRMATION_REQUIRED_CODE`.
 */
const PROXY_COMMAND_CONFIRMATION_REQUIRED =
  "PROXY_COMMAND_CONFIRMATION_REQUIRED";

type ConnectionStatus =
  "idle" | "connecting" | "reconnecting" | "connected" | "error";
type SshConnectMode = "connect" | "reconnect";
type SshDisconnectIntent = "none" | "user" | "replace";
const SSH_ATTEMPT_WATCHDOG_GRACE_MS = 15_000;
const SSH_ATTEMPT_TIMEOUT_MESSAGE =
  "SSH connection attempt timed out before the remote shell became ready.";
export type { SshFailureKind } from "../../utils/ssh/sshFailure";
export interface SshConnectionFailure {
  kind: SshFailureKind;
  summary: string;
  technicalDetails: string;
  recoverable: boolean;
  occurredAt: string;
  retryScheduled: boolean;
  retryAttempt: number;
  maxRetryAttempts: number;
  retryDelaySeconds: number;
}
/**
 * Where a script or macro that is run comes from. Without it, the app's own
 * library: the picker and the macro list. A favourite names its library.
 */
export interface SshRunOrigin {
  library: AutomationScope;
}
/** What a script run or a macro replay puts in front of the user before it is sent. */
type SshRunReview =
  | {
      kind: "script";
      script: ManagedScript;
      command: string;
      origin?: SshRunOrigin;
    }
  | { kind: "macro"; macro: TerminalMacro; origin?: SshRunOrigin };
/** What a lasting answer would be given for, captured before the prompt. */
interface SshRunTrustCapture {
  query: ScriptTrustQuery;
  risk: ScriptTrustRisk;
  canGrant: boolean;
}
const APP_LIBRARY: AutomationScope = Object.freeze({ kind: "app" });
/** The terminal's marks for e5: keyed by the script's or macro's id in the app library. */
export interface WebTerminalScriptTrust {
  /** The verified binding of this session's saved connection, or null. */
  binding: ScriptTrustConnectionBinding | null;
  scriptMarks: ReadonlyMap<string, ScriptTrustScope>;
  macroMarks: ReadonlyMap<string, ScriptTrustScope>;
  /**
   * Takes back what makes this script or macro run here without asking: the
   * "everywhere" entry and the entry for this connection. Other connections
   * keep theirs. Resolves with the first failure, or the last result.
   */
  revoke: (subject: ScriptTrustSubjectRef) => Promise<ScriptTrustRevokeResult>;
}
const sameTrustBinding = (
  left: ScriptTrustConnectionBinding | null,
  right: ScriptTrustConnectionBinding | null,
) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.databaseId === right.databaseId &&
    left.connectionId === right.connectionId &&
    left.endpointDigest === right.endpointDigest);
/**
 * The question the record is asked for a run: this exact content, in this
 * library, here. Built from the reviewed copy, so a lasting answer is given
 * for exactly what the prompt showed.
 */
async function captureSshRunTrust(
  review: SshRunReview,
  binding: ScriptTrustConnectionBinding | null,
): Promise<Omit<SshRunTrustCapture, "canGrant">> {
  const library = review.origin?.library ?? APP_LIBRARY;
  if (review.kind === "script") {
    const content = sshScriptRunContent(review.script.language, review.command);
    return {
      query: {
        kind: "ssh-script",
        library,
        subjectId: review.script.id,
        contentDigest: await digestRunContent("ssh-script", content),
        connection: binding,
      },
      risk: classifyRunRisk({ kind: "ssh-script", command: review.command }),
    };
  }
  const content = sshMacroRunContent(review.macro.steps);
  return {
    query: {
      kind: "ssh-macro",
      library,
      subjectId: review.macro.id,
      contentDigest: await digestRunContent("ssh-macro", content),
      connection: binding,
    },
    risk: classifyRunRisk({ kind: "ssh-macro", steps: review.macro.steps }),
  };
}
/** The grant for a lasting answer, from the values captured before the prompt. */
function sshRunTrustGrant(
  trust: SshRunTrustCapture,
  choice: string,
): ScriptTrustGrant | null {
  const { query, risk } = trust;
  if (query.kind === "bulk-script") return null;
  const common = {
    kind: query.kind,
    library: query.library,
    subjectId: query.subjectId,
    contentDigest: query.contentDigest,
    risk,
  };
  if (choice === RUN_TRUST_CHOICE.everywhere)
    return { ...common, scope: "everywhere" };
  if (choice === RUN_TRUST_CHOICE.connection && query.connection)
    return { ...common, scope: "connection", connection: query.connection };
  return null;
}
const PROMPT_NOT_CONFIRMED: PromptDecision = Object.freeze({
  confirmed: false,
  remember: false,
});
// send_ssh_input failures that mean the backend shell no longer exists.
const SSH_SHELL_GONE_PATTERN =
  /SSH shell mailbox is closed|Shell not started|Session not found/i;
const MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]';
interface NativeSshTerminalBufferSnapshot {
  session_id: string;
  data: string;
  generation: number;
  sequence_start: number;
  sequence_end: number;
  retained_start: number;
  dropped_bytes: number;
  gap: boolean;
  generation_changed: boolean;
  has_more?: boolean;
}

const normalizeTerminalBufferSnapshot = (
  value: unknown,
): TerminalReplaySnapshot | null => {
  if (!value || typeof value !== "object") return null;
  const snapshot = value as Partial<NativeSshTerminalBufferSnapshot>;
  if (
    typeof snapshot.session_id !== "string" ||
    typeof snapshot.data !== "string" ||
    typeof snapshot.generation !== "number" ||
    typeof snapshot.sequence_start !== "number" ||
    typeof snapshot.sequence_end !== "number" ||
    typeof snapshot.retained_start !== "number" ||
    typeof snapshot.dropped_bytes !== "number" ||
    typeof snapshot.gap !== "boolean" ||
    typeof snapshot.generation_changed !== "boolean"
  ) {
    return null;
  }
  return {
    sessionId: snapshot.session_id,
    data: snapshot.data,
    generation: snapshot.generation,
    sequenceStart: snapshot.sequence_start,
    sequenceEnd: snapshot.sequence_end,
    retainedStart: snapshot.retained_start,
    droppedBytes: snapshot.dropped_bytes,
    gap: snapshot.gap,
    generationChanged: snapshot.generation_changed,
    hasMore: snapshot.has_more === true,
  };
};
type HostKeyPromptDecision = "accept_once" | "accept_and_save" | "reject";
type SshHostKeyPromptEvent = {
  session_id: string;
  host_key_prompt_id?: string;
  host: string;
  port: number;
  username: string;
  status: "first_use" | "mismatch";
  fingerprint: string;
  key_type: string | null;
  key_bits: number | null;
  public_key: string | null;
};

interface VpnLeaseOwnerTracker {
  current: string | null;
  persisted: string | null;
  pending: Set<string>;
}

const MAX_TRACKED_VPN_LEASE_OWNERS = MAX_SESSION_VPN_LEASE_BINDINGS;

const trackedVpnLeaseOwnerIds = (tracker: VpnLeaseOwnerTracker): string[] => {
  const owners = new Set(tracker.pending);
  if (tracker.current) owners.add(tracker.current);
  if (tracker.persisted) owners.add(tracker.persisted);
  return [...owners];
};

const trackPendingVpnLeaseOwner = (
  tracker: VpnLeaseOwnerTracker,
  ownerId: string,
): void => {
  if (trackedVpnLeaseOwnerIds(tracker).includes(ownerId)) {
    tracker.pending.add(ownerId);
    return;
  }
  if (trackedVpnLeaseOwnerIds(tracker).length >= MAX_TRACKED_VPN_LEASE_OWNERS) {
    throw new Error(
      "VPN cleanup is still pending for too many SSH attempts. Retry disconnect before reconnecting.",
    );
  }
  tracker.pending.add(ownerId);
};

const persistTrackedVpnLeaseOwners = (
  tracker: VpnLeaseOwnerTracker,
): Pick<ConnectionSession, "vpnLeaseOwnerId" | "vpnLeaseOwnerIds"> => {
  const ownerIds = trackedVpnLeaseOwnerIds(tracker);
  if (ownerIds.length > MAX_TRACKED_VPN_LEASE_OWNERS) {
    throw new Error(
      "VPN cleanup is still pending for too many SSH attempts. Retry disconnect before reconnecting.",
    );
  }
  const primaryOwnerId =
    tracker.current ?? tracker.persisted ?? ownerIds[0] ?? null;
  tracker.persisted = primaryOwnerId;
  return {
    vpnLeaseOwnerId: primaryOwnerId ?? undefined,
    vpnLeaseOwnerIds: ownerIds.length > 0 ? ownerIds : undefined,
  };
};

/* ── Hook ──────────────────────────────────────────────────────── */

export function useWebTerminal(
  session: ConnectionSession,
  onResize?: (cols: number, rows: number) => void,
  isTerminalActive = true,
) {
  const connectionContext = useConnections();
  const connectionContextRef = useRef(connectionContext);
  connectionContextRef.current = connectionContext;
  const { state, dispatch } = connectionContext;
  const { settings, settingsReady } = useSettings();
  const { toast } = useToastContext();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const connection = useMemo(
    () => resolveRuntimeConnection(state.connections, session.connectionId),
    [state.connections, session.connectionId],
  );
  const resolveVaultCredential = useRuntimeCredentialVault(session, connection);
  const vaultTotp = useRuntimeVaultTotp(session, connection);

  const sshTerminalConfig = useMemo(
    () =>
      mergeSSHTerminalConfig(
        settings.sshTerminal,
        connection?.sshTerminalConfigOverride,
      ),
    [settings.sshTerminal, connection?.sshTerminalConfigOverride],
  );

  const sshConnectionConfig = useMemo(
    () =>
      resolveSshProtocolConfig(
        connection ?? {},
        settings.sshConnection,
        settings.sshTerminal,
      ),
    [settings.sshConnection, settings.sshTerminal, connection],
  );

  const initialSessionError = useMemo(() => {
    if (session.protocol !== "ssh" || session.status !== "error") return "";
    const message =
      session.errorMessage?.trim() || "SSH connection could not be established";
    return redactSecrets(
      message,
      [
        connection?.password,
        connection?.passphrase,
        connection?.totpSecret,
        sshConnectionConfig.proxyCommandPassword,
      ].filter((value): value is string => Boolean(value)),
    );
  }, [
    connection?.passphrase,
    connection?.password,
    connection?.totpSecret,
    session.errorMessage,
    session.protocol,
    session.status,
    sshConnectionConfig.proxyCommandPassword,
  ]);

  /* ── terminal refs ── */
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const requestFitRef = useRef<(() => void) | null>(null);
  const fitNowRef = useRef<(() => void) | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  /* ── SSH refs ── */
  const sshSessionId = useRef<string | null>(null);
  // Kept only in this live hook: a detached/reattached actor without a verified
  // original source cannot acquire trust for a newly edited saved endpoint.
  const authenticatedTrustBindingRef = useRef<{
    actorId: string;
    binding: ScriptTrustConnectionBinding | null;
  } | null>(null);
  const initialVpnLeaseOwners = sessionVpnLeaseOwnerIds(session);
  const initialVpnLeaseOwner =
    session.vpnLeaseOwnerId ?? initialVpnLeaseOwners[0] ?? null;
  const vpnLeaseOwnersRef = useRef<VpnLeaseOwnerTracker>({
    current: initialVpnLeaseOwner,
    persisted: initialVpnLeaseOwner,
    pending: new Set(
      initialVpnLeaseOwners.filter(
        (ownerId) => ownerId !== initialVpnLeaseOwner,
      ),
    ),
  });
  const vpnLeaseReleasesRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const settledVpnLeaseOwnersRef = useRef(new Set<string>());
  const safeBackendlessVpnLeaseOwnersRef = useRef(new Set<string>());
  const pendingSshBackendCleanupRef = useRef(new Set<string>());
  const pendingSshBackendOwnersRef = useRef(new Map<string, string>());
  const protectedVpnLeaseOwnersRef = useRef(new Set<string>());
  const sshInitGenRef = useRef(0);
  const isSshReady = useRef(false);
  const hasRecordedConnectedActivityRef = useRef(false);
  const isConnecting = useRef(false);
  const isDisposed = useRef(false);
  const disconnectIntentRef = useRef<SshDisconnectIntent>("none");
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const sshAttemptWatchdogTimersRef = useRef(
    new Set<ReturnType<typeof setTimeout>>(),
  );
  const autoReconnectAttemptRef = useRef(0);
  const wasSshEstablishedRef = useRef(
    session.status === "connected" && Boolean(session.backendSessionId),
  );
  const autoReconnectEligibleRef = useRef(false);
  const closingSshActorsRef = useRef(new Set<string>());
  const lastSshTransportErrorRef = useRef<{
    sessionId: string;
    message: string;
  } | null>(null);
  const reportSshShellClosedRef = useRef<
    ((payload: SshClosedEventPayload) => void) | null
  >(null);
  const mcpFocused = useMcpVirtualFocus(session.id);
  const outputActive = isTerminalActive || mcpFocused;
  const outputActiveRef = useRef(outputActive);
  outputActiveRef.current = outputActive;
  const terminalActiveRef = useRef(isTerminalActive);
  terminalActiveRef.current = isTerminalActive;
  const previousTerminalActiveRef = useRef(isTerminalActive);
  const sshActorRouteUnsubscribeRef = useRef<(() => void) | null>(null);
  const sshOutputRegistrationRef = useRef<TerminalOutputRegistration | null>(
    null,
  );
  const bindSshEventActorRef = useRef<(sessionId: string) => Promise<void>>(
    async () => undefined,
  );
  const unbindSshEventActorRef = useRef<(sessionId?: string) => void>(
    () => undefined,
  );
  const resumeSshOutputRef = useRef<() => Promise<void>>(async () => undefined);
  const initSshRef = useRef<
    (force?: boolean, mode?: SshConnectMode) => Promise<void>
  >(async () => undefined);

  /* ── UI state ── */
  const [status, setStatus] = useState<ConnectionStatus>(() => {
    if (session.status === "reconnecting") return "reconnecting";
    if (
      session.protocol === "ssh" &&
      session.status === "connected" &&
      session.backendSessionId &&
      session.shellId
    ) {
      return "connected";
    }
    if (session.status === "connected" || session.status === "connecting") {
      return "connecting";
    }
    if (session.status === "error") return "error";
    return "idle";
  });
  const statusRef = useRef<ConnectionStatus>(status);
  /** Set while the backend verifies a transport receive failure. */
  const [transportRetry, setTransportRetry] = useState<{
    attempt: number;
    maxAttempts: number;
  } | null>(null);
  const [error, setError] = useState(() => initialSessionError);
  const [sshFailure, setSshFailure] = useState<SshConnectionFailure | null>(
    () => {
      if (!initialSessionError) return null;
      const policy = resolveSshReconnectPolicy(settings, connection);
      const classification = classifySshFailure(initialSessionError);
      return {
        kind: classification.kind,
        summary: classification.friendly,
        technicalDetails: initialSessionError,
        recoverable: classification.recoverable,
        occurredAt: new Date().toISOString(),
        retryScheduled: false,
        retryAttempt: 0,
        maxRetryAttempts: policy.maxAttempts,
        retryDelaySeconds: getSshReconnectDelayMs(policy, 0) / 1_000,
      };
    },
  );

  /* ── Script selector state ── */
  const [showScriptSelector, setShowScriptSelector] = useState(false);
  const terminalLibrary = useTerminalAppLibrary(Boolean(settingsReady));
  const {
    scripts,
    macros: savedMacros,
    captureMacroSave,
    reviewScript,
    reviewMacro,
    refresh: refreshTerminalLibrary,
  } = terminalLibrary;
  const [scriptSearchQuery, setScriptSearchQuery] = useState("");
  const [scriptCategoryFilter, setScriptCategoryFilter] =
    useState<string>("all");
  const [scriptLanguageFilter, setScriptLanguageFilter] =
    useState<string>("all");
  const [scriptOsTagFilter, setScriptOsTagFilter] = useState<string>("all");

  /* ── SSH host-key trust state ── */
  const [showKeyPopup, setShowKeyPopup] = useState(false);
  const [hostKeyIdentity, setHostKeyIdentity] =
    useState<SshHostKeyIdentity | null>(null);
  const [sshTrustPrompt, setSshTrustPrompt] =
    useState<TrustVerifyResult | null>(null);
  const sshTrustResolveRef = useRef<
    ((decision: HostKeyPromptDecision) => void) | null
  >(null);

  /* ── ProxyCommand import-confirmation gate state ── */
  const [proxyCommandPrompt, setProxyCommandPrompt] = useState<{
    command: string;
  } | null>(null);
  const proxyCommandResolveRef = useRef<((confirmed: boolean) => void) | null>(
    null,
  );
  const keyPopupRef = useRef<HTMLDivElement>(null);
  const totpBtnRef = useRef<HTMLDivElement>(null);
  const [showTotpPanel, setShowTotpPanel] = useState(false);

  /* ── Recording & macro state ── */
  const terminalRecorder = useTerminalRecorder();
  const macroRecorder = useMacroRecorder();
  const macroRecorderRef = useRef(macroRecorder);
  useEffect(() => {
    macroRecorderRef.current = macroRecorder;
  }, [macroRecorder]);
  const [showMacroList, setShowMacroList] = useState(false);
  const recordedMacroSaveRef = useRef<
    ((macro: TerminalMacro) => Promise<void>) | null
  >(null);
  const [replayingMacro, setReplayingMacro] = useState(false);
  const replayAbortRef = useRef<AbortController | null>(null);
  // From the trigger to the replay's start: a trusted macro has no prompt in
  // between, so a second trigger must not start a second replay.
  const macroReplayBusyRef = useRef(false);
  const scriptRunBusyRef = useRef(false);
  const scriptDeploymentToastRef = useRef<{
    id: string;
    toast: typeof toast;
    assertCurrent: () => void;
  } | null>(null);
  const removeScriptDeploymentToast = useCallback(() => {
    const pending = scriptDeploymentToastRef.current;
    scriptDeploymentToastRef.current = null;
    if (pending) pending.toast.remove(pending.id);
  }, []);
  useEffect(
    () => () => removeScriptDeploymentToast(),
    [removeScriptDeploymentToast],
  );
  useEffect(() => {
    try {
      scriptDeploymentToastRef.current?.assertCurrent();
    } catch {
      removeScriptDeploymentToast();
    }
  }, [session, status, removeScriptDeploymentToast]);
  const macroListRef = useRef<HTMLDivElement>(null);

  /* ── Run prompts: script run, macro replay, risky paste ── */
  // The open prompt's abort handle; non-null while this terminal is asking.
  const runPromptAbortRef = useRef<AbortController | null>(null);
  // "Don't ask again" answers: in memory only, for the connected session only.
  const runPromptMemoryRef = useRef<PromptMemory | null>(null);
  // A review (the record's consult, then the prompt) in flight on this terminal.
  const runReviewBusyRef = useRef(false);

  /* ── SSH command history ── */
  const commandHistory = useSSHCommandHistory(session.id);
  const addCommandHistoryEntry = commandHistory.addEntry;

  /* ── Stable refs for callbacks ── */
  const sessionRef = useRef(session);
  const incomingCleanupQuarantineRef = useRef(
    session.vpnLeaseCleanupQuarantine,
  );
  incomingCleanupQuarantineRef.current = session.vpnLeaseCleanupQuarantine;
  const connectionRef = useRef(connection);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const sshTerminalConfigRef = useRef(sshTerminalConfig);
  sshTerminalConfigRef.current = sshTerminalConfig;
  const connectionsRef = useRef(state.connections);
  connectionsRef.current = state.connections;
  const isSsh = session.protocol === "ssh";

  useEffect(() => {
    const current = sessionRef.current;
    const settled = settledVpnLeaseOwnersRef.current;
    const incomingOwnerIds = sessionVpnLeaseOwnerIds(session).filter(
      (ownerId) => !settled.has(ownerId),
    );
    const incomingBindings = (session.vpnLeaseBindings ?? []).filter(
      (binding) => !settled.has(binding.ownerId),
    );
    const carriedBindings = (current.vpnLeaseBindings ?? []).filter((binding) =>
      incomingOwnerIds.includes(binding.ownerId),
    );
    const bindings =
      incomingBindings.length > 0 ? incomingBindings : carriedBindings;
    const ownerIds = [
      ...new Set([
        ...incomingOwnerIds,
        ...bindings.map((binding) => binding.ownerId),
      ]),
    ];
    const primaryOwnerId =
      session.vpnLeaseOwnerId && ownerIds.includes(session.vpnLeaseOwnerId)
        ? session.vpnLeaseOwnerId
        : current.vpnLeaseOwnerId && ownerIds.includes(current.vpnLeaseOwnerId)
          ? current.vpnLeaseOwnerId
          : ownerIds[0];
    sessionRef.current = {
      ...current,
      ...session,
      backendSessionId:
        session.backendSessionId ??
        (carriedBindings.length > 0 ? current.backendSessionId : undefined),
      shellId:
        session.shellId ??
        (carriedBindings.length > 0 ? current.shellId : undefined),
      vpnLeaseOwnerId: primaryOwnerId,
      vpnLeaseOwnerIds: ownerIds.length > 0 ? ownerIds : undefined,
      vpnLeaseBindings: bindings.length > 0 ? bindings : undefined,
    };
  }, [session]);
  useEffect(() => {
    connectionRef.current = connection;
  }, [connection]);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  /* ──────────────────────────────────────────────────────────────
   * Script loading
   * ────────────────────────────────────────────────────────────── */

  useEffect(() => {
    if (showScriptSelector || showMacroList) void refreshTerminalLibrary();
  }, [showScriptSelector, showMacroList, refreshTerminalLibrary]);

  /* ── script filter memos ── */
  const uniqueCategories = useMemo(() => {
    const s = new Set<string>();
    scripts.forEach((sc) => s.add(sc.category || "Uncategorized"));
    return Array.from(s).sort();
  }, [scripts]);

  const uniqueLanguages = useMemo(() => {
    const s = new Set<string>();
    scripts.forEach((sc) => s.add(sc.language));
    return Array.from(s).sort();
  }, [scripts]);

  const uniqueOsTags = useMemo(() => {
    const s = new Set<string>();
    scripts.forEach((sc) => {
      if (sc.osTags) sc.osTags.forEach((tag) => s.add(tag));
    });
    return Array.from(s).sort();
  }, [scripts]);

  const filteredScripts = useMemo(() => {
    let result = scripts;
    if (scriptCategoryFilter !== "all")
      result = result.filter(
        (s) => (s.category || "Uncategorized") === scriptCategoryFilter,
      );
    if (scriptLanguageFilter !== "all")
      result = result.filter((s) => s.language === scriptLanguageFilter);
    if (scriptOsTagFilter !== "all")
      result = result.filter(
        (s) => s.osTags && s.osTags.includes(scriptOsTagFilter as OSTag),
      );
    if (scriptSearchQuery.trim()) {
      const q = scriptSearchQuery.toLowerCase();
      result = result.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.category.toLowerCase().includes(q),
      );
    }
    return result;
  }, [
    scripts,
    scriptSearchQuery,
    scriptCategoryFilter,
    scriptLanguageFilter,
    scriptOsTagFilter,
  ]);

  const scriptsByCategory = useMemo(() => {
    const groups: Record<string, ManagedScript[]> = {};
    filteredScripts.forEach((script) => {
      const cat = script.category || "Uncategorized";
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(script);
    });
    return groups;
  }, [filteredScripts]);

  const resetScriptSelectorFilters = useCallback(() => {
    setScriptSearchQuery("");
    setScriptCategoryFilter("all");
    setScriptLanguageFilter("all");
    setScriptOsTagFilter("all");
  }, []);

  const closeScriptSelector = useCallback(() => {
    setShowScriptSelector(false);
    resetScriptSelectorFilters();
  }, [resetScriptSelectorFilters]);

  const showScriptSelectorRef = useRef(showScriptSelector);
  showScriptSelectorRef.current = showScriptSelector;
  const focusTerminalAfterPickerRef = useRef(false);

  /**
   * Closes the picker for a run that is going ahead, so the terminal and the
   * script's output are in view at once. The picker hands the keyboard back
   * to the toolbar button that opened it; after a run it belongs to the
   * terminal, which takes it in the effect below, once that hand-back is done.
   */
  const closeScriptSelectorForRun = useCallback(() => {
    focusTerminalAfterPickerRef.current = showScriptSelectorRef.current;
    closeScriptSelector();
  }, [closeScriptSelector]);

  useEffect(() => {
    if (showScriptSelector || !focusTerminalAfterPickerRef.current) return;
    focusTerminalAfterPickerRef.current = false;
    // Not for a tab in the background, and never from behind another dialog.
    if (
      terminalActiveRef.current &&
      !document.querySelector(MODAL_DIALOG_SELECTOR)
    )
      termRef.current?.focus();
  }, [showScriptSelector]);

  /* ──────────────────────────────────────────────────────────────
   * SSH helpers
   * ────────────────────────────────────────────────────────────── */

  const recordSshLifecycleActivity = useCallback(
    (kind: "connected" | "disconnected") => {
      const currentSession = sessionRef.current;
      appendSSHSessionActivity({
        sessionId: currentSession.id,
        connectionId: currentSession.connectionId,
        sessionName: currentSession.name,
        hostname: currentSession.hostname ?? "",
        kind,
      });
    },
    [],
  );

  const setStatusState = useCallback(
    (next: ConnectionStatus) => {
      const wasSshReady = isSshReady.current;
      setStatus(next);
      statusRef.current = next;
      isConnecting.current = next === "connecting" || next === "reconnecting";
      isSshReady.current = next === "connected";
      if (next === "connected" && !wasSshReady) requestFitRef.current?.();
      if (next !== "connected") {
        replayAbortRef.current?.abort();
        // An open prompt and every "Don't ask again" belong to the session
        // that was connected when they were given; neither outlives it.
        runPromptAbortRef.current?.abort();
        runPromptMemoryRef.current?.clear();
      }
      if (next === "connected") {
        // Only an accepted current actor reaches this transition. Retire its
        // previous failure/progress message together with the retry state.
        setError("");
        wasSshEstablishedRef.current = true;
        autoReconnectEligibleRef.current = false;
        autoReconnectAttemptRef.current = 0;
        disconnectIntentRef.current = "none";
        lastSshTransportErrorRef.current = null;
        setSshFailure(null);
      }
      if (
        isSsh &&
        next === "connected" &&
        !wasSshReady &&
        sshSessionId.current &&
        !hasRecordedConnectedActivityRef.current
      ) {
        hasRecordedConnectedActivityRef.current = true;
        recordSshLifecycleActivity("connected");
      }
    },
    [isSsh, recordSshLifecycleActivity],
  );

  /* ── Buffer serialize / restore ── */

  const serializeBuffer = useCallback(() => {
    if (!termRef.current) return "";
    const buffer = termRef.current.buffer.active;
    const lines: string[] = [];
    let lastNonEmptyLine = -1;
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (line) {
        const text = line.translateToString(true);
        lines.push(text);
        if (text.trim()) lastNonEmptyLine = i;
      }
    }
    return lastNonEmptyLine >= 0
      ? lines.slice(0, lastNonEmptyLine + 1).join("\n")
      : "";
  }, []);

  const restoreBuffer = useCallback((content: string) => {
    if (
      !termRef.current ||
      !content ||
      isDisposed.current ||
      !terminalActiveRef.current
    )
      return false;
    try {
      const core = (termRef.current as any)?._core;
      const renderService = core?.renderService ?? core?._renderService;
      if (!renderService?.dimensions) {
        return false;
      }
      termRef.current.clear();
      const lines = content.split("\n");
      for (const line of lines) termRef.current.writeln(line);
      return true;
    } catch (err) {
      console.error("Failed to restore terminal buffer:", err);
      return false;
    }
  }, []);

  /* ── Buffer request/restore effects ── */

  useEffect(() => {
    const unsubscribe = getSshEventRouter().subscribeBufferRequests(
      session.id,
      () => {
        void (async () => {
          let buffer = "";
          if (sshSessionId.current && session.protocol === "ssh") {
            try {
              buffer = await invoke<string>("get_terminal_buffer", {
                sessionId: sshSessionId.current,
              });
            } catch {
              buffer = serializeBuffer();
            }
          } else {
            buffer = serializeBuffer();
          }
          await emit("terminal-buffer-response", {
            sessionId: session.id,
            buffer,
          });
        })();
      },
    );
    return unsubscribe;
  }, [session.id, session.protocol, serializeBuffer]);

  const bufferRestoredRef = useRef(false);

  useEffect(() => {
    if (
      !isTerminalActive ||
      !session.terminalBuffer ||
      bufferRestoredRef.current
    )
      return;
    const tryRestore = (attempts = 0) => {
      if (attempts > 30) return;
      if (!termRef.current) {
        setTimeout(() => tryRestore(attempts + 1), 100);
        return;
      }
      const core = (termRef.current as any)?._core;
      const renderService = core?.renderService ?? core?._renderService;
      if (!renderService?.dimensions) {
        setTimeout(() => tryRestore(attempts + 1), 100);
        return;
      }
      if (restoreBuffer(session.terminalBuffer!)) {
        bufferRestoredRef.current = true;
      }
    };
    const timer = setTimeout(() => tryRestore(0), 300);
    return () => clearTimeout(timer);
  }, [isTerminalActive, session.terminalBuffer, restoreBuffer]);

  /* ── Terminal write helpers ── */

  const canRender = useCallback(() => {
    if (!termRef.current) return false;
    const core = (termRef.current as any)?._core;
    if (!core) return false;
    const renderService = core?.renderService ?? core?._renderService;
    if (!renderService) return false;
    const dims = renderService?.dimensions;
    if (!dims) return false;
    if (typeof dims.css?.cell?.width !== "number" || dims.css?.cell?.width <= 0)
      return false;
    return true;
  }, []);

  // Writes are intentionally NOT gated on `canRender()`: xterm buffers writes
  // issued before `open()` and flushes them once it is attached, so the
  // connect banner (written synchronously by `initSsh()` while `term.open()`
  // is still pending in a rAF) must be allowed through.
  const safeWrite = useCallback((text: string) => {
    if (isDisposed.current || !termRef.current || !terminalActiveRef.current)
      return false;
    if (termRef.current.element && !termRef.current.element.isConnected)
      return false;
    try {
      termRef.current.write(text);
      return true;
    } catch {
      return false;
    }
  }, []);

  const writeOutput = useCallback(
    (text: string): boolean | Promise<boolean> => {
      const terminal = termRef.current;
      if (
        isDisposed.current ||
        !terminal ||
        !outputActiveRef.current ||
        (terminal.element && !terminal.element.isConnected)
      )
        return false;
      return new Promise<boolean>((resolve, reject) => {
        try {
          terminal.write(text, () => resolve(true));
        } catch (error) {
          reject(error);
        }
      });
    },
    [],
  );

  const safeWriteln = useCallback((text: string) => {
    if (isDisposed.current || !termRef.current || !terminalActiveRef.current)
      return false;
    if (termRef.current.element && !termRef.current.element.isConnected)
      return false;
    try {
      termRef.current.writeln(text);
      return true;
    } catch {
      return false;
    }
  }, []);

  const writeLine = useCallback(
    (text: string) => {
      safeWriteln(text);
    },
    [safeWriteln],
  );

  /* ── Theme ── */

  const getTerminalTheme = useCallback(() => {
    if (typeof window === "undefined") {
      return {
        background: "#0b1120",
        foreground: "#e2e8f0",
        cursor: "#7dd3fc",
        selectionBackground: "rgba(59, 130, 246, 0.4)",
        selectionForeground: "#ffffff",
        selectionInactiveBackground: "rgba(59, 130, 246, 0.2)",
      };
    }
    const styles = getComputedStyle(document.body);
    const background =
      styles.getPropertyValue("--color-background").trim() || "#0b1120";
    const foreground =
      styles.getPropertyValue("--color-text").trim() || "#e2e8f0";
    const cursor =
      styles.getPropertyValue("--color-primary").trim() || "#7dd3fc";
    const primaryRgb =
      styles.getPropertyValue("--color-primary-rgb").trim() || "59 130 246";
    const rgb = primaryRgb.replace(/ /g, ", ");
    return {
      background,
      foreground,
      cursor,
      selectionBackground: `rgba(${rgb}, 0.4)`,
      selectionForeground: "#ffffff",
      selectionInactiveBackground: `rgba(${rgb}, 0.2)`,
    };
  }, []);

  const applyTerminalTheme = useCallback(() => {
    if (!termRef.current || isDisposed.current) return;
    if (!canRender()) return;
    const theme = getTerminalTheme();
    const terminal = termRef.current as any;
    try {
      if (typeof terminal.setOption === "function") {
        terminal.setOption("theme", theme);
        return;
      }
      if (terminal.options) terminal.options.theme = theme;
    } catch {
      /* ignore */
    }
  }, [canRender, getTerminalTheme]);

  /* ── Error helpers ── */

  const currentSshSecrets = useCallback(
    () =>
      [
        connectionRef.current?.password,
        connectionRef.current?.passphrase,
        connectionRef.current?.totpSecret,
        sshConnectionConfig.proxyCommandPassword,
      ].filter((value): value is string => Boolean(value)),
    [sshConnectionConfig.proxyCommandPassword],
  );

  const sanitizeCurrentSshMessage = useCallback(
    (value: unknown) => {
      const message =
        value instanceof Error
          ? value.message
          : typeof value === "string"
            ? value
            : String(value);
      return redactSecrets(message, currentSshSecrets());
    },
    [currentSshSecrets],
  );

  const formatErrorDetails = useCallback(
    (err: unknown, secrets: readonly string[] = []) => {
      if (err instanceof Error)
        return {
          message: redactSecrets(err.message || "Unknown error", secrets),
          name: err.name || "Error",
          stack: redactSecrets(err.stack || "", secrets),
        };
      if (typeof err === "string")
        return {
          message: redactSecrets(err, secrets),
          name: "Error",
          stack: "",
        };
      try {
        return {
          message: redactSecrets(JSON.stringify(err), secrets),
          name: "Error",
          stack: "",
        };
      } catch {
        return {
          message: redactSecrets(String(err), secrets),
          name: "Error",
          stack: "",
        };
      }
    },
    [],
  );

  const classifySshError = useCallback(classifySshFailure, []);

  /* ── SSH connect / disconnect ── */

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const releaseVpnLeaseOwner = useCallback(
    async (ownerId: string): Promise<boolean> => {
      const existing = vpnLeaseReleasesRef.current.get(ownerId);
      if (existing) return existing;

      const release = (async (): Promise<boolean> => {
        try {
          const result = await releaseSessionVpnLeases(ownerId);
          const cleanupError = vpnLeaseCleanupError(result);
          if (cleanupError) {
            writeLine(
              `\x1b[33mVPN cleanup needs attention: ${cleanupError}\x1b[0m`,
            );
          }
          return !cleanupError;
        } catch (releaseError) {
          writeLine(
            `\x1b[33mVPN cleanup could not be confirmed: ${String(releaseError)}\x1b[0m`,
          );
          return false;
        }
      })();

      vpnLeaseReleasesRef.current.set(ownerId, release);
      try {
        return await release;
      } finally {
        vpnLeaseReleasesRef.current.delete(ownerId);
      }
    },
    [writeLine],
  );

  const settleVpnLeaseOwner = useCallback(
    async (ownerId: string): Promise<boolean> => {
      const tracked = vpnLeaseOwnersRef.current;
      if (!trackedVpnLeaseOwnerIds(tracked).includes(ownerId)) return true;

      const clean = await releaseVpnLeaseOwner(ownerId);
      const tracker = vpnLeaseOwnersRef.current;
      if (!clean) {
        trackPendingVpnLeaseOwner(tracker, ownerId);
        const updatedSession = {
          ...sessionRef.current,
          ...persistTrackedVpnLeaseOwners(tracker),
        };
        sessionRef.current = updatedSession;
        dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
        return false;
      }

      tracker.pending.delete(ownerId);
      if (tracker.current === ownerId) tracker.current = null;
      if (tracker.persisted === ownerId) tracker.persisted = null;
      settledVpnLeaseOwnersRef.current.add(ownerId);
      safeBackendlessVpnLeaseOwnersRef.current.delete(ownerId);
      const updatedSession = {
        ...withoutSessionVpnLeaseOwner(sessionRef.current, ownerId),
        ...persistTrackedVpnLeaseOwners(tracker),
      };
      sessionRef.current = updatedSession;
      dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
      return true;
    },
    [dispatch, releaseVpnLeaseOwner],
  );

  const disconnectCurrentSsh = useCallback(
    async (
      preserveAttemptStatus = false,
      suppressDisconnectedMessage = false,
    ): Promise<boolean> => {
      const sid =
        sshSessionId.current ?? sessionRef.current.backendSessionId ?? null;
      const backendSessionIds = [
        ...new Set(
          [
            ...sessionVpnBackendIds(sessionRef.current, "ssh"),
            ...pendingSshBackendCleanupRef.current,
            sid,
            sessionRef.current.backendSessionId,
          ].filter((sessionId): sessionId is string => Boolean(sessionId)),
        ),
      ];
      const hadManagedState =
        backendSessionIds.length > 0 ||
        trackedVpnLeaseOwnerIds(vpnLeaseOwnersRef.current).length > 0;
      let allBackendActorsClosed = true;
      let cleanupFailureMessage: string | null = null;
      for (const backendSessionId of backendSessionIds) {
        const pendingOwnerId =
          pendingSshBackendOwnersRef.current.get(backendSessionId);
        if (pendingOwnerId) {
          try {
            const correlated = withSessionVpnLeaseBinding(sessionRef.current, {
              ownerId: pendingOwnerId,
              backendSessionId,
              protocol: "ssh",
              status: "cleanup-pending",
            });
            sessionRef.current = correlated;
            dispatch({ type: "UPDATE_SESSION", payload: correlated });
          } catch (bindingError) {
            setStatusState("error");
            setError(String(bindingError));
            return false;
          }
        }

        const cleanup = await cleanupSessionVpnBackend({
          sessions: [sessionRef.current],
          protocol: "ssh",
          backendSessionId,
          closeBackend: async () => {
            // Fire "disconnected" lifecycle event and unregister from scripts engine.
            invoke("ssh_scripts_notify_event", {
              event: {
                sessionId: backendSessionId,
                eventType: "disconnected",
                timestamp: new Date().toISOString(),
              },
            }).catch(() => {});
            invoke("ssh_scripts_unregister_session", {
              sessionId: backendSessionId,
            }).catch(() => {});
            await invoke("disconnect_ssh", { sessionId: backendSessionId });
          },
          onSessionsUpdated: ([updatedSession]) => {
            if (!updatedSession) return;
            sessionRef.current = updatedSession;
            const ownerIds = sessionVpnLeaseOwnerIds(updatedSession);
            const primary =
              updatedSession.vpnLeaseOwnerId ?? ownerIds[0] ?? null;
            vpnLeaseOwnersRef.current = {
              current: primary,
              persisted: primary,
              pending: new Set(
                ownerIds.filter((ownerId) => ownerId !== primary),
              ),
            };
            dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
          },
        });
        cleanup.releasedOwnerIds.forEach((ownerId) => {
          settledVpnLeaseOwnersRef.current.add(ownerId);
          safeBackendlessVpnLeaseOwnersRef.current.delete(ownerId);
        });
        if (!cleanup.backendClosed) {
          pendingSshBackendCleanupRef.current.add(backendSessionId);
        } else {
          unbindSshEventActorRef.current(backendSessionId);
          pendingSshBackendCleanupRef.current.delete(backendSessionId);
          if (pendingOwnerId) {
            protectedVpnLeaseOwnersRef.current.delete(pendingOwnerId);
            pendingSshBackendOwnersRef.current.delete(backendSessionId);
          }
        }
        allBackendActorsClosed &&= cleanup.backendClosed;
        if (
          !cleanup.backendClosed ||
          cleanup.failures.length > 0 ||
          cleanup.blockedReason
        ) {
          cleanupFailureMessage ??=
            cleanup.sessions[0]?.errorMessage ??
            cleanup.blockedReason ??
            "SSH cleanup could not be completed. Retry disconnect.";
        }
        if (sshSessionId.current === backendSessionId) {
          sshSessionId.current = null;
        }
      }
      if (
        backendSessionIds.length > 0 &&
        allBackendActorsClosed &&
        hasRecordedConnectedActivityRef.current
      ) {
        recordSshLifecycleActivity("disconnected");
        hasRecordedConnectedActivityRef.current = false;
      }
      if (cleanupFailureMessage) {
        setStatusState("error");
        setError(cleanupFailureMessage);
        return false;
      }
      if (backendSessionIds.length > 0) {
        isSshReady.current = false;
        if (!preserveAttemptStatus) isConnecting.current = false;
        if (!suppressDisconnectedMessage) {
          writeLine("\x1b[33mDisconnected from SSH session\x1b[0m");
        }
      }

      for (const ownerId of [...safeBackendlessVpnLeaseOwnersRef.current]) {
        if (!(await settleVpnLeaseOwner(ownerId))) {
          const message =
            "SSH disconnected, but VPN cleanup needs attention. Disconnect again to retry.";
          setStatusState("error");
          setError(message);
          return false;
        }
      }
      const uncorrelatedOwnerIds = sessionVpnLeaseOwnerIds(
        sessionRef.current,
      ).filter((ownerId) => !protectedVpnLeaseOwnersRef.current.has(ownerId));
      if (uncorrelatedOwnerIds.length > 0) {
        const message =
          "SSH VPN ownership is not correlated with a closed backend. Verify the VPN route and remove it manually.";
        setStatusState("error");
        setError(message);
        const updatedSession = {
          ...sessionRef.current,
          backendSessionId: undefined,
          shellId: undefined,
          status: "error" as const,
          errorMessage: message,
        };
        sessionRef.current = updatedSession;
        dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
        return false;
      }

      if (!preserveAttemptStatus) {
        setStatusState("idle");
        setError("");
        setSshFailure(null);
      }
      if (!hadManagedState) return true;
      const updatedSession = {
        ...sessionRef.current,
        backendSessionId: undefined,
        shellId: undefined,
        status:
          preserveAttemptStatus && statusRef.current !== "idle"
            ? statusRef.current
            : ("disconnected" as const),
        errorMessage: preserveAttemptStatus
          ? sessionRef.current.errorMessage
          : undefined,
      };
      sessionRef.current = updatedSession;
      dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
      return true;
    },
    [
      dispatch,
      recordSshLifecycleActivity,
      setStatusState,
      settleVpnLeaseOwner,
      writeLine,
    ],
  );

  const disconnectSsh = useCallback(async (): Promise<boolean> => {
    clearReconnectTimer();
    disconnectIntentRef.current = "user";
    autoReconnectEligibleRef.current = false;
    autoReconnectAttemptRef.current = 0;
    sshInitGenRef.current++;
    return disconnectCurrentSsh();
  }, [clearReconnectTimer, disconnectCurrentSsh]);

  const getReconnectPolicy = useCallback(
    () =>
      resolveSshReconnectPolicy(
        settingsRef.current,
        connectionRef.current ?? undefined,
      ),
    [],
  );

  const scheduleAutoReconnect = useCallback(
    (failure: SshConnectionFailure): boolean => {
      const policy = getReconnectPolicy();
      if (
        !policy.enabled ||
        isSafeModeActive() ||
        !autoReconnectEligibleRef.current ||
        sessionRef.current.reattachOnly ||
        !failure.recoverable ||
        disconnectIntentRef.current === "user" ||
        isDisposed.current ||
        hasSessionVpnCleanupQuarantine(sessionRef.current)
      ) {
        autoReconnectEligibleRef.current = false;
        setSshFailure({ ...failure, retryScheduled: false });
        return false;
      }

      const maxAttempts = policy.maxAttempts;
      const nextAttempt = autoReconnectAttemptRef.current + 1;
      if (maxAttempts > 0 && nextAttempt > maxAttempts) {
        autoReconnectEligibleRef.current = false;
        setSshFailure({
          ...failure,
          retryScheduled: false,
          retryAttempt: autoReconnectAttemptRef.current,
          maxRetryAttempts: maxAttempts,
        });
        return false;
      }

      clearReconnectTimer();
      autoReconnectAttemptRef.current = nextAttempt;
      const retryDelayMs = getSshReconnectDelayMs(
        policy,
        Math.max(0, nextAttempt - 1),
      );
      const retryDelaySeconds = retryDelayMs / 1_000;
      const scheduledFailure: SshConnectionFailure = {
        ...failure,
        retryScheduled: true,
        retryAttempt: nextAttempt,
        maxRetryAttempts: maxAttempts,
        retryDelaySeconds,
      };
      setSshFailure(scheduledFailure);
      setStatusState("reconnecting");
      const attemptLabel =
        maxAttempts > 0 ? `${nextAttempt}/${maxAttempts}` : `${nextAttempt}`;
      const reconnectMessage = `${failure.summary}. Reconnecting (attempt ${attemptLabel})`;
      setError(reconnectMessage);
      const reconnectingSession = {
        ...sessionRef.current,
        status: "reconnecting" as const,
        reconnectAttempts: nextAttempt,
        maxReconnectAttempts: maxAttempts,
        errorMessage: failure.summary,
      };
      sessionRef.current = reconnectingSession;
      dispatch({ type: "UPDATE_SESSION", payload: reconnectingSession });
      writeLine(
        `\x1b[33m${failure.summary}. Reconnecting in ${retryDelaySeconds}s (attempt ${attemptLabel})...\x1b[0m`,
      );

      disconnectIntentRef.current = "none";
      const expectedGeneration = sshInitGenRef.current;
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (
          isDisposed.current ||
          disconnectIntentRef.current === "user" ||
          sshInitGenRef.current !== expectedGeneration
        ) {
          return;
        }
        void initSshRef.current(true, "reconnect");
      }, retryDelayMs);
      return true;
    },
    [
      clearReconnectTimer,
      dispatch,
      getReconnectPolicy,
      setStatusState,
      writeLine,
    ],
  );

  const initSsh = useCallback(
    async (force = false, mode: SshConnectMode = "connect") => {
      const currentSession = sessionRef.current;
      const currentConnection = connectionRef.current;
      if (!isSsh || !currentConnection || !termRef.current) return;
      if (!force && (isConnecting.current || isSshReady.current)) return;
      if (!force && sshSessionId.current && currentSession.shellId) {
        setStatusState("connected");
        return;
      }

      const gen = ++sshInitGenRef.current;
      const stale = () =>
        sshInitGenRef.current !== gen ||
        hasSessionVpnCleanupQuarantine(sessionRef.current) ||
        hasSessionVpnCleanupQuarantine({
          vpnLeaseCleanupQuarantine: incomingCleanupQuarantineRef.current,
        });
      const expectedLifecycleAuthority = {
        generation: getSessionLifecycleActorGeneration(currentSession),
        writerId: getSessionLifecycleWriterId(currentSession),
      };
      let attemptVpnLeaseOwnerId: string | null = null;
      let assertReattachAccess: (() => void) | undefined;
      let assertVaultAccess: (() => void) | undefined;
      let attemptSshSessionId: string | null = null;
      let lifecycleAttempt: SessionLifecycleActorAttempt | null = null;
      let attemptWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
      let attemptPromptActive = false;
      let attemptHostKeyResolve:
        ((decision: HostKeyPromptDecision) => void) | null = null;
      const takeAttemptHostKeyResolve = ():
        ((decision: HostKeyPromptDecision) => void) | null => {
        const resolve = attemptHostKeyResolve;
        attemptHostKeyResolve = null;
        return resolve;
      };
      let unansweredHostKeyPromptOutlivedAttempt = false;
      const validatingPersistedSession =
        !force &&
        mode === "connect" &&
        currentSession.status === "connected" &&
        Boolean(currentSession.backendSessionId && currentSession.shellId);

      const clearAttemptWatchdog = () => {
        if (!attemptWatchdogTimer) return;
        clearTimeout(attemptWatchdogTimer);
        sshAttemptWatchdogTimersRef.current.delete(attemptWatchdogTimer);
        attemptWatchdogTimer = null;
      };

      const armAttemptWatchdog = (connectTimeoutSeconds: number) => {
        clearAttemptWatchdog();
        const timeoutMs =
          Math.max(1, connectTimeoutSeconds) * 2_000 +
          SSH_ATTEMPT_WATCHDOG_GRACE_MS;
        const timer = setTimeout(() => {
          sshAttemptWatchdogTimersRef.current.delete(timer);
          if (attemptWatchdogTimer === timer) attemptWatchdogTimer = null;
          if (
            sshInitGenRef.current !== gen ||
            isDisposed.current ||
            hasSessionVpnCleanupQuarantine(sessionRef.current)
          ) {
            return;
          }
          if (attemptPromptActive) {
            armAttemptWatchdog(connectTimeoutSeconds);
            return;
          }

          // Invalidate this generation without racing away from the native
          // promise. If it resolves later, the existing stopIfStale path still
          // captures and closes its backend actor before releasing its VPN.
          sshInitGenRef.current++;
          cancelSessionLifecycleActorAttempts(currentSession.id);
          const reconnectPolicy = getReconnectPolicy();
          const failure: SshConnectionFailure = {
            kind: "timeout",
            summary: SSH_ATTEMPT_TIMEOUT_MESSAGE,
            technicalDetails: SSH_ATTEMPT_TIMEOUT_MESSAGE,
            recoverable: true,
            occurredAt: new Date().toISOString(),
            retryScheduled: false,
            retryAttempt: autoReconnectAttemptRef.current,
            maxRetryAttempts: reconnectPolicy.maxAttempts,
            retryDelaySeconds:
              getSshReconnectDelayMs(
                reconnectPolicy,
                autoReconnectAttemptRef.current,
              ) / 1_000,
          };
          setStatusState("error");
          setError(SSH_ATTEMPT_TIMEOUT_MESSAGE);
          setSshFailure(failure);
          const timedOutSession = {
            ...sessionRef.current,
            lifecycleActorReservationId: undefined,
            status: "error" as const,
            errorMessage: SSH_ATTEMPT_TIMEOUT_MESSAGE,
          };
          sessionRef.current = timedOutSession;
          dispatch({ type: "UPDATE_SESSION", payload: timedOutSession });
          writeLine(`\x1b[31m${SSH_ATTEMPT_TIMEOUT_MESSAGE}\x1b[0m`);
        }, timeoutMs);
        attemptWatchdogTimer = timer;
        sshAttemptWatchdogTimersRef.current.add(timer);
      };

      const releaseAttemptVpnLease = async () => {
        const ownerId = attemptVpnLeaseOwnerId;
        if (!ownerId) return;
        attemptVpnLeaseOwnerId = null;
        protectedVpnLeaseOwnersRef.current.delete(ownerId);
        const hasBackendBinding = (
          sessionRef.current.vpnLeaseBindings ?? []
        ).some((binding) => binding.ownerId === ownerId);
        if (!hasBackendBinding) {
          safeBackendlessVpnLeaseOwnersRef.current.add(ownerId);
        }
        await settleVpnLeaseOwner(ownerId);
      };

      const cleanupAttemptSsh = async (): Promise<boolean> => {
        const sessionId = attemptSshSessionId;
        if (!sessionId) return true;
        try {
          await invoke("disconnect_ssh", { sessionId });
        } catch (cleanupError) {
          pendingSshBackendCleanupRef.current.add(sessionId);
          if (attemptVpnLeaseOwnerId) {
            pendingSshBackendOwnersRef.current.set(
              sessionId,
              attemptVpnLeaseOwnerId,
            );
          }
          const message = `SSH stale session cleanup failed: ${String(cleanupError)}. Retry disconnect before releasing its VPN route.`;
          setStatusState("error");
          setError(message);
          const updatedSession = withSessionLifecycleAttempt(
            {
              ...withSessionVpnBackendStatus(
                sessionRef.current,
                "ssh",
                sessionId,
                "cleanup-pending",
              ),
              backendSessionId: sessionId,
              status: "error" as const,
              errorMessage: message,
              ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
            },
            lifecycleAttempt,
          );
          sessionRef.current = updatedSession;
          dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
          return false;
        }
        const closedSession = withSessionLifecycleAttempt(
          withSessionVpnBackendStatus(
            sessionRef.current,
            "ssh",
            sessionId,
            "backend-closed",
          ),
          lifecycleAttempt,
        );
        sessionRef.current = closedSession;
        dispatch({ type: "UPDATE_SESSION", payload: closedSession });
        attemptSshSessionId = null;
        pendingSshBackendCleanupRef.current.delete(sessionId);
        pendingSshBackendOwnersRef.current.delete(sessionId);
        if (sshSessionId.current === sessionId) {
          unbindSshEventActorRef.current(sessionId);
          sshSessionId.current = null;
        }
        return true;
      };

      const stopIfStale = async () => {
        assertReattachAccess?.();
        assertVaultAccess?.();
        if (!stale()) return false;
        if (await cleanupAttemptSsh()) {
          await releaseAttemptVpnLease();
        }
        return true;
      };

      const handoffAttempt = async (targetSessionId: string) => {
        const tracker = vpnLeaseOwnersRef.current;
        const primaryOwnerIds = [
          ...new Set(
            [tracker.current, tracker.persisted].filter(
              (ownerId): ownerId is string => Boolean(ownerId),
            ),
          ),
        ];
        const nextOwnerId = attemptVpnLeaseOwnerId;
        const previousOwnerIds = primaryOwnerIds.filter(
          (ownerId) => !protectedVpnLeaseOwnersRef.current.has(ownerId),
        );

        if (nextOwnerId) {
          const boundSession = withSessionLifecycleAttempt(
            withSessionVpnLeaseBinding(sessionRef.current, {
              ownerId: nextOwnerId,
              backendSessionId: targetSessionId,
              protocol: "ssh",
              status: "active",
            }),
            lifecycleAttempt,
          );
          sessionRef.current = boundSession;
          dispatch({ type: "UPDATE_SESSION", payload: boundSession });
        }

        sshSessionId.current = targetSessionId;
        await bindSshEventActorRef.current(targetSessionId);
        for (const previousOwnerId of primaryOwnerIds) {
          if (previousOwnerId !== nextOwnerId) {
            trackPendingVpnLeaseOwner(tracker, previousOwnerId);
          }
        }
        tracker.current = nextOwnerId;
        if (nextOwnerId) tracker.pending.delete(nextOwnerId);

        for (const previousOwnerId of previousOwnerIds) {
          if (previousOwnerId !== nextOwnerId) {
            await settleVpnLeaseOwner(previousOwnerId);
          }
        }
      };

      const commitAttemptHandoff = () => {
        attemptSshSessionId = null;
        if (attemptVpnLeaseOwnerId) {
          protectedVpnLeaseOwnersRef.current.delete(attemptVpnLeaseOwnerId);
        }
        attemptVpnLeaseOwnerId = null;
      };

      const ignoreHostKey = currentConnection.ignoreSshSecurityErrors ?? false;
      const currentSettings = settingsRef.current;
      const sshTrustPolicy = resolveEffectiveTrustPolicy(
        currentConnection.sshTrustPolicy,
        currentSettings.sshTrustPolicy,
        currentSettings.trustPolicy,
      );
      const strictHostKeyChecking =
        sshTrustPolicy === "strict" ||
        (!ignoreHostKey &&
          sshTrustPolicy !== "always-trust" &&
          sshConnectionConfig.strictHostKeyChecking);
      disconnectIntentRef.current = "none";
      isConnecting.current = true;
      if (!validatingPersistedSession) {
        setStatusState(mode === "reconnect" ? "reconnecting" : "connecting");
      }
      if (mode === "connect" && !validatingPersistedSession) {
        setError("");
        setSshFailure(null);
        if (typeof (termRef.current as any).reset === "function") {
          try {
            (termRef.current as any).reset();
          } catch {
            /* ignore */
          }
        } else {
          try {
            termRef.current.clear();
          } catch {
            /* ignore */
          }
        }
      } else {
        writeLine(
          "\x1b[90m── Reconnecting SSH session; previous output preserved ──\x1b[0m",
        );
      }

      writeLine(
        mode === "reconnect"
          ? "\x1b[36mReconnecting to SSH server...\x1b[0m"
          : "\x1b[36mConnecting to SSH server...\x1b[0m",
      );
      writeLine(`\x1b[90mHost: ${currentSession.hostname}\x1b[0m`);
      writeLine(`\x1b[90mPort: ${currentConnection.port || 22}\x1b[0m`);
      writeLine(
        `\x1b[90mUser: ${currentConnection.credentialSource?.kind === "vault" ? "database vault" : currentConnection.username || "unknown"}\x1b[0m`,
      );

      const authMethod =
        currentConnection.authType ||
        (currentConnection.credentialSource?.kind !== "vault" &&
        currentConnection.privateKey
          ? "key"
          : "password");
      writeLine(`\x1b[90mAuth: ${authMethod}\x1b[0m`);
      writeLine(
        `\x1b[90mHost key checking: ${strictHostKeyChecking ? "enabled" : "disabled"}\x1b[0m`,
      );

      let unlistenHostKeyPrompt: (() => void) | null = null;
      let sshPassword: string | null = null;
      let sshUsername =
        currentConnection.credentialSource?.kind === "vault"
          ? ""
          : currentConnection.username || "";
      let privateKeyPassphrase: string | null = null;
      let privateKeyContent: string | null = null;
      let totpOptions: {
        algorithm: string;
        digits: number;
        period: number;
      } | null = null;
      let totpSecret: string | null = null;
      let proxyCommandPassword: string | null = null;
      let runtimePath: RuntimeNetworkPath | null = null;

      // ── ProxyCommand config (snake_case, mirrors Rust ProxyCommandConfig) ──
      // Built once and reused for connect, expand, and confirm so the backend
      // rebuilds the EXACT same expanded command (the confirmation fingerprint
      // must match). Declared outside the try so the import-confirmation gate in
      // the catch block can re-expand/confirm with identical inputs.
      const hasProxyCommand = Boolean(
        sshConnectionConfig.proxyCommand ||
        sshConnectionConfig.proxyCommandTemplate,
      );
      const buildProxyCommandConfig = (): Record<string, unknown> | null =>
        hasProxyCommand
          ? {
              command: sshConnectionConfig.proxyCommand || null,
              template: sshConnectionConfig.proxyCommandTemplate || null,
              proxy_host: sshConnectionConfig.proxyCommandHost || null,
              proxy_port: sshConnectionConfig.proxyCommandPort || null,
              proxy_username: sshConnectionConfig.proxyCommandUsername || null,
              proxy_password: proxyCommandPassword,
              proxy_type: sshConnectionConfig.proxyCommandProxyType || null,
              timeout_secs: sshConnectionConfig.proxyCommandTimeout || null,
              // Never trust persisted/imported confirmation state; the backend
              // only honors its fingerprint-scoped runtime confirmation registry.
              command_confirmed: false,
            }
          : null;

      const resolveAndAcquireVpnPath = async () => {
        // Resolve every configured source against one live snapshot. Resolution
        // is deliberately fail-closed: an invalid/missing/unsupported layer
        // must never degrade into a direct connection.
        const resolvedPath = await resolveRuntimeNetworkPath(
          currentConnection,
          connectionsRef.current,
          "ssh",
          () => connectionContextRef.current,
        );
        if (stale()) return resolvedPath;
        const steps = resolvedPath.transport.vpnPreSteps;
        if (steps.length === 0) return resolvedPath;

        writeLine("\x1b[36mEstablishing session-owned VPN path...\x1b[0m");
        attemptVpnLeaseOwnerId = createVpnLeaseAttemptOwnerId(
          currentSession.id,
          "ssh",
        );
        protectedVpnLeaseOwnersRef.current.add(attemptVpnLeaseOwnerId);
        trackPendingVpnLeaseOwner(
          vpnLeaseOwnersRef.current,
          attemptVpnLeaseOwnerId,
        );
        const trackedSession = {
          ...sessionRef.current,
          ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
        };
        sessionRef.current = trackedSession;
        dispatch({ type: "UPDATE_SESSION", payload: trackedSession });
        const leaseResult = await acquireSessionVpnLeases(
          attemptVpnLeaseOwnerId,
          steps,
        );
        for (const lease of leaseResult.leases) {
          const detail = lease.already_owned
            ? "lease retained"
            : lease.was_already_connected
              ? "already connected; lease acquired"
              : "connected; lease acquired";
          writeLine(
            `\x1b[32m  ${lease.vpn_type}: ${detail} (${lease.lease_count} session${lease.lease_count === 1 ? "" : "s"})\x1b[0m`,
          );
        }
        return resolvedPath;
      };

      try {
        const vault = await resolveVaultCredential(() => {
          if (stale())
            throw new Error("The SSH credential attempt was cancelled.");
        });
        assertVaultAccess = vault?.assertCurrent;
        if (vault) {
          sshUsername = vault.facets.username ?? "";
          sshPassword = vault.facets.password ?? null;
          privateKeyContent = vault.facets.privateKey ?? null;
          privateKeyPassphrase = vault.facets.passphrase ?? null;
          const selectedTotp =
            currentConnection.credentialSource?.kind === "vault"
              ? currentConnection.credentialSource.totpId
              : undefined;
          const authenticator = selectedTotp
            ? vault.facets.totp?.find((item) => item.id === selectedTotp)
            : undefined;
          if (authenticator) {
            totpSecret = authenticator.secret;
            totpOptions = {
              algorithm: authenticator.algorithm,
              digits: authenticator.digits,
              period: authenticator.period,
            };
          }
          vault.facets = {};
        }
        if (await stopIfStale()) return;
        const reservation = reserveSessionLifecycleActorAttempt(
          sessionRef.current,
          expectedLifecycleAuthority,
        );
        lifecycleAttempt = reservation.attempt;
        if (currentSession.reattachOnly && !force)
          assertReattachAccess = captureSessionDatabaseAccess(currentSession);
        sessionRef.current = reservation.session;
        dispatch({ type: "UPDATE_SESSION", payload: reservation.session });

        // Try reattaching to existing backend session
        if (currentSession.backendSessionId && !force) {
          const isAlive = await invoke<boolean>("is_session_alive", {
            sessionId: currentSession.backendSessionId,
          }).catch(() => false);
          if (await stopIfStale()) return;
          if (isAlive) {
            // Reattachment still verifies/acquires the configured VPN path. A
            // remounted view must not assume machine-wide VPN state survived.
            runtimePath = await resolveAndAcquireVpnPath();
            if (await stopIfStale()) return;
            const existingShellId = await invoke<string | null>(
              "get_shell_info",
              { sessionId: currentSession.backendSessionId },
            ).catch(() => null);
            if (await stopIfStale()) return;
            if (existingShellId) {
              await handoffAttempt(currentSession.backendSessionId);
              if (await stopIfStale()) return;
              commitAttemptHandoff();
              const updatedSession = withSessionLifecycleAttempt(
                {
                  ...sessionRef.current,
                  backendSessionId: currentSession.backendSessionId,
                  shellId: existingShellId,
                  status: "connected" as const,
                  errorMessage: undefined,
                  networkPath: runtimePath?.snapshot,
                  ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
                },
                lifecycleAttempt,
              );
              sessionRef.current = updatedSession;
              dispatch({
                type: "UPDATE_SESSION",
                payload: updatedSession,
              });
              writeLine("\x1b[32mReattached to existing SSH session\x1b[0m");
              setStatusState("connected");
              return;
            }
            const shellId = await invoke<string>("reattach_session", {
              sessionId: currentSession.backendSessionId,
            });
            if (await stopIfStale()) return;
            await handoffAttempt(currentSession.backendSessionId);
            if (await stopIfStale()) return;
            commitAttemptHandoff();
            const updatedSession = withSessionLifecycleAttempt(
              {
                ...sessionRef.current,
                backendSessionId: currentSession.backendSessionId,
                shellId,
                status: "connected" as const,
                errorMessage: undefined,
                networkPath: runtimePath?.snapshot,
                ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
              },
              lifecycleAttempt,
            );
            sessionRef.current = updatedSession;
            dispatch({
              type: "UPDATE_SESSION",
              payload: updatedSession,
            });
            writeLine(
              "\x1b[32mRestarted shell on existing SSH connection\x1b[0m",
            );
            setStatusState("connected");
            return;
          } else {
            writeLine(
              "\x1b[33mPrevious session expired, creating new connection...\x1b[0m",
            );
          }
        }

        if (currentSession.reattachOnly && !force)
          throw new Error(
            "The SSH session ended. Reconnect explicitly to create a new session.",
          );
        if (!(await disconnectCurrentSsh(true, true))) return;
        if (await stopIfStale()) return;
        runtimePath = await resolveAndAcquireVpnPath();
        if (await stopIfStale()) return;
        const resolved = runtimePath.transport;

        proxyCommandPassword = sshConnectionConfig.proxyCommandPassword || null;

        const hostKeyPromptId = generateId();
        unlistenHostKeyPrompt = await listen<SshHostKeyPromptEvent>(
          "ssh://host-key-prompt",
          async (event) => {
            const payload = event.payload;
            const expectedPort = currentConnection.port || 22;
            const expectedUsername = sshUsername;
            if (
              stale() ||
              isDisposed.current ||
              payload.host_key_prompt_id !== hostKeyPromptId ||
              payload.host !== currentSession.hostname ||
              payload.port !== expectedPort ||
              payload.username !== expectedUsername
            ) {
              return;
            }

            const identity: SshHostKeyIdentity = {
              fingerprint: payload.fingerprint,
              keyType: payload.key_type ?? undefined,
              keyBits: payload.key_bits ?? undefined,
              firstSeen: new Date().toISOString(),
              lastSeen: new Date().toISOString(),
              publicKey: payload.public_key ?? undefined,
            };
            setHostKeyIdentity(identity);

            const connectionId = currentConnection.id;
            const verification = await verifyIdentity(
              currentSession.hostname,
              expectedPort,
              "ssh",
              identity,
              connectionId,
            );
            if (stale() || isDisposed.current) return;
            const isMismatchPrompt =
              payload.status === "mismatch" ||
              verification.status === "mismatch";

            writeLine(
              `\x1b[90mHost key fingerprint (SHA-256): ${payload.fingerprint}\x1b[0m`,
            );
            writeLine(
              `\x1b[90mKey type: ${payload.key_type ?? "unknown"}\x1b[0m`,
            );

            if (verification.status === "trusted" && !isMismatchPrompt) {
              writeLine("\x1b[32mHost key matches stored identity\x1b[0m");
              await invoke("ssh_respond_to_host_key_prompt", {
                sessionId: payload.session_id,
                decision: "accept_and_save",
              });
              return;
            }

            if (
              (verification.status === "first-use" || isMismatchPrompt) &&
              sshTrustPolicy === "strict"
            ) {
              writeLine(
                "\x1b[31mConnection rejected: strict host-key policy requires pre-approved identities\x1b[0m",
              );
              await invoke("ssh_respond_to_host_key_prompt", {
                sessionId: payload.session_id,
                decision: "reject",
              });
              return;
            }

            if (isMismatchPrompt) {
              writeLine(
                "\x1b[31;1m*** WARNING: HOST KEY HAS CHANGED! ***\x1b[0m",
              );
            } else {
              writeLine(
                "\x1b[33mNew host key — user confirmation required\x1b[0m",
              );
            }

            let decision: HostKeyPromptDecision;
            attemptPromptActive = true;
            try {
              decision = await new Promise<HostKeyPromptDecision>((resolve) => {
                const settlePrompt = (nextDecision: HostKeyPromptDecision) => {
                  if (sshTrustResolveRef.current === settlePrompt) {
                    sshTrustResolveRef.current = null;
                  }
                  attemptHostKeyResolve = null;
                  resolve(nextDecision);
                };
                attemptHostKeyResolve = settlePrompt;
                sshTrustResolveRef.current = settlePrompt;
                setSshTrustPrompt(verification);
              });
            } finally {
              attemptPromptActive = false;
            }
            if (unansweredHostKeyPromptOutlivedAttempt) return;

            if (decision === "accept_and_save") {
              await trustIdentity(
                currentSession.hostname,
                expectedPort,
                "ssh",
                identity,
                true,
                connectionId,
              );
              writeLine("\x1b[32mHost key accepted and memorized\x1b[0m");
            } else if (decision === "accept_once") {
              writeLine(
                "\x1b[33mHost key accepted for this session only\x1b[0m",
              );
            } else {
              writeLine("\x1b[31mConnection aborted by user\x1b[0m");
            }

            await invoke("ssh_respond_to_host_key_prompt", {
              sessionId: payload.session_id,
              decision,
            });
          },
        );

        const sshConfig: Record<string, unknown> = {
          host_key_prompt_id: hostKeyPromptId,
          host: currentSession.hostname,
          port: currentConnection.port || 22,
          username: sshUsername,
          jump_hosts: resolved.jump_hosts,
          proxy_config: resolved.proxy_config,
          proxy_chain: resolved.proxy_chain,
          mixed_chain: resolved.mixed_chain,
          openvpn_config: resolved.openvpn_config,
          connect_timeout: sshConnectionConfig.connectTimeout,
          keep_alive_interval: sshConnectionConfig.keepAliveInterval || null,
          strict_host_key_checking: strictHostKeyChecking,
          known_hosts_path:
            currentConnection.sshKnownHostsPath ||
            sshConnectionConfig.knownHostsPath ||
            null,
          tcp_no_delay: sshConnectionConfig.tcpNoDelay,
          tcp_keepalive: sshConnectionConfig.tcpKeepAlive,
          keepalive_probes: sshConnectionConfig.keepAliveProbes,
          ip_protocol: sshConnectionConfig.ipProtocol,
          compression: sshConnectionConfig.enableCompression,
          compression_level: sshConnectionConfig.compressionLevel,
          ssh_version: sshConnectionConfig.sshVersion,
          preferred_ciphers: sshConnectionConfig.preferredCiphers,
          preferred_macs: sshConnectionConfig.preferredMACs,
          preferred_kex: sshConnectionConfig.preferredKeyExchanges,
          preferred_host_key_algorithms:
            sshConnectionConfig.preferredHostKeyAlgorithms,

          // ── Agent forwarding ──
          agent_forwarding: sshConnectionConfig.agentForwarding ?? false,

          // ── PTY type & environment ──
          pty_type: sshConnectionConfig.ptyType || null,
          environment: sshConnectionConfig.environment ?? {},

          // ── X11 forwarding ──
          x11_forwarding: sshConnectionConfig.enableX11Forwarding
            ? {
                enabled: true,
                trusted: sshConnectionConfig.x11Trusted ?? false,
                display_offset: sshConnectionConfig.x11DisplayOffset ?? 10,
                screen: sshConnectionConfig.x11Screen ?? 0,
                display_override:
                  sshConnectionConfig.x11DisplayOverride || null,
                xauthority_path: sshConnectionConfig.x11XauthorityPath || null,
                timeout_secs: sshConnectionConfig.x11TimeoutSecs ?? 0,
              }
            : null,

          // ── ProxyCommand ──
          // Confirmation is intentionally runtime/fingerprint-scoped. Persisted
          // or imported booleans must not bypass the review gate for new command
          // contents.
          proxy_command: buildProxyCommandConfig(),
        };

        sshConfig.allow_agent_auth =
          currentConnection.credentialSource?.kind !== "vault";
        sshConfig.private_key_content = null;
        if (
          currentConnection.credentialSource?.kind === "vault" &&
          totpSecret
        ) {
          sshConfig.totp_secret = totpSecret;
          sshConfig.totp_options = totpOptions;
        }
        switch (authMethod) {
          case "password":
            sshPassword =
              currentConnection.credentialSource?.kind === "vault"
                ? sshPassword
                : (currentConnection.password ?? null);
            if (!sshPassword)
              throw new Error("Password authentication requires a password");
            sshConfig.password = sshPassword;
            sshConfig.private_key_path = null;
            sshConfig.private_key_passphrase = null;
            break;
          case "key":
            if (currentConnection.credentialSource?.kind === "vault") {
              if (!privateKeyContent)
                throw new Error(
                  "Vault key authentication requires private-key material.",
                );
              sshConfig.password = sshPassword;
              sshConfig.private_key_path = null;
              sshConfig.private_key_content = privateKeyContent;
              sshConfig.private_key_passphrase = privateKeyPassphrase;
              break;
            }
            if (!currentConnection.privateKey)
              throw new Error("Key authentication requires a key path");
            privateKeyPassphrase = currentConnection.passphrase || null;
            sshConfig.password = null;
            sshConfig.private_key_path = currentConnection.privateKey;
            sshConfig.private_key_passphrase = privateKeyPassphrase;
            break;
          case "totp":
            if (currentConnection.credentialSource?.kind !== "vault") {
              sshPassword = currentConnection.password ?? null;
              totpSecret = currentConnection.totpSecret ?? null;
            }
            if (!sshPassword || !totpSecret)
              throw new Error("TOTP requires password and TOTP secret");
            sshConfig.password = sshPassword;
            sshConfig.totp_secret = totpSecret;
            sshConfig.private_key_path = null;
            sshConfig.private_key_passphrase = null;
            break;
          default:
            throw new Error(`Unsupported authentication method: ${authMethod}`);
        }

        armAttemptWatchdog(Number(sshConfig.connect_timeout) || 30);
        const attemptedTrustBinding = await captureScriptTrustSourceBinding(
          connectionContextRef.current,
          currentSession,
          currentConnection,
        );
        if (await stopIfStale()) return;
        assertVaultAccess?.();
        runtimePath.assertCurrent?.();
        const sessionId = await invoke<string>("connect_ssh", {
          config: sshConfig,
        });
        attemptSshSessionId = sessionId;
        if (attemptVpnLeaseOwnerId) {
          const boundSession = withSessionLifecycleAttempt(
            withSessionVpnLeaseBinding(sessionRef.current, {
              ownerId: attemptVpnLeaseOwnerId,
              backendSessionId: sessionId,
              protocol: "ssh",
              status: "active",
            }),
            lifecycleAttempt,
          );
          sessionRef.current = boundSession;
          dispatch({ type: "UPDATE_SESSION", payload: boundSession });
        }
        if (await stopIfStale()) return;
        unlistenHostKeyPrompt?.();
        unlistenHostKeyPrompt = null;
        writeLine("\x1b[32mSSH connection established\x1b[0m");

        const shellId = await invoke<string>("start_shell", { sessionId });
        if (await stopIfStale()) return;
        await handoffAttempt(sessionId);
        if (await stopIfStale()) return;
        commitAttemptHandoff();
        const updatedSession = withSessionLifecycleAttempt(
          {
            ...sessionRef.current,
            backendSessionId: sessionId,
            shellId,
            status: "connected" as const,
            errorMessage: undefined,
            networkPath: runtimePath.snapshot,
            ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
          },
          lifecycleAttempt,
        );
        sessionRef.current = updatedSession;
        dispatch({
          type: "UPDATE_SESSION",
          payload: updatedSession,
        });
        writeLine("\x1b[32mShell started successfully\x1b[0m");
        authenticatedTrustBindingRef.current = {
          actorId: sessionId,
          binding: attemptedTrustBinding,
        };
        setStatusState("connected");

        // Register session with the SSH scripts engine for event-driven scripts
        invoke("ssh_scripts_register_session", {
          sessionId,
          connectionId: currentConnection.id ?? null,
          host: currentSession.hostname ?? null,
          username: sshUsername || null,
        }).catch(() => {});

        // Fire the "connected" lifecycle event
        invoke("ssh_scripts_notify_event", {
          event: {
            sessionId,
            connectionId: currentConnection.id,
            host: currentSession.hostname,
            username: sshUsername,
            port: currentConnection.port || 22,
            eventType: "connected",
            timestamp: new Date().toISOString(),
          },
        }).catch(() => {});
      } catch (err: unknown) {
        // Any failure after VPN acquisition must tear down a partially-created
        // SSH backend first, then release only this attempt's VPN owner. A
        // superseded attempt must never touch the replacement's target/lease.
        const superseded = stale();
        const backendClean = await cleanupAttemptSsh();
        if (backendClean) await releaseAttemptVpnLease();
        if (!backendClean) return;
        if (superseded || stale()) return;

        // ── ProxyCommand import-confirmation gate ──
        // The backend refuses an unconfirmed (imported/synced) ProxyCommand with a
        // distinct error. This is NOT a normal failure: show the user the exact
        // (redacted) command, and on approval confirm + persist + retry.
        const rawErr =
          typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : String(err);
        if (
          rawErr.startsWith(PROXY_COMMAND_CONFIRMATION_REQUIRED) &&
          hasProxyCommand
        ) {
          try {
            unlistenHostKeyPrompt?.();
            unlistenHostKeyPrompt = null;
            const proxyConfig = buildProxyCommandConfig();
            const host = currentSession.hostname;
            const port = currentConnection.port || 22;
            const username = sshUsername;
            // Fetch the exact redacted command for review.
            const expanded = await invoke<string>("expand_proxy_command", {
              config: proxyConfig,
              host,
              port,
              username,
            });
            writeLine(
              "\x1b[33mThis connection's ProxyCommand has not been confirmed (imported/synced).\x1b[0m",
            );
            let confirmed: boolean;
            attemptPromptActive = true;
            try {
              confirmed = await new Promise<boolean>((resolve) => {
                proxyCommandResolveRef.current = resolve;
                setProxyCommandPrompt({ command: expanded });
              });
            } finally {
              attemptPromptActive = false;
            }
            if (await stopIfStale()) return;
            if (confirmed) {
              // Record runtime confirmation (fingerprint-scoped) ...
              await invoke<string>("confirm_proxy_command", {
                config: proxyConfig,
                host,
                port,
                username,
              });
              writeLine(
                "\x1b[32mProxyCommand confirmed — retrying connection...\x1b[0m",
              );
              isConnecting.current = false;
              // Retry; the gate is now cleared (runtime fingerprint confirmation).
              await initSshRef.current(true);
              return;
            }
            // Declined: abort gracefully, do not execute the command.
            writeLine(
              "\x1b[31mProxyCommand not confirmed — connection aborted.\x1b[0m",
            );
            setStatusState("error");
            setError("ProxyCommand not confirmed — connection aborted");
            const updatedSession = {
              ...sessionRef.current,
              status: "error" as const,
              errorMessage: "ProxyCommand not confirmed — connection aborted",
            };
            sessionRef.current = updatedSession;
            dispatch({
              type: "UPDATE_SESSION",
              payload: updatedSession,
            });
            return;
          } catch (gateErr) {
            console.error("ProxyCommand confirmation flow failed:", gateErr);
            // fall through to normal error handling below
          } finally {
            proxyCommandResolveRef.current = null;
            setProxyCommandPrompt(null);
          }
        }
        const secrets = [
          sshPassword,
          privateKeyContent,
          privateKeyPassphrase,
          totpSecret,
          currentConnection.credentialSource?.kind === "vault"
            ? sshUsername
            : null,
          ...(runtimePath?.redactionSecrets ?? []),
          currentConnection.password,
          currentConnection.passphrase,
          currentConnection.totpSecret,
          sshConnectionConfig.proxyCommandPassword,
        ].filter((value): value is string => Boolean(value));
        const details = formatErrorDetails(
          formatRuntimeNetworkPathError(err, runtimePath, secrets),
          secrets,
        );
        const classification = classifySshError(details.message);
        debugLog("SSH connection failed:", {
          kind: classification.kind,
          message: details.message,
          name: details.name,
          stack: details.stack,
        });
        const reconnectPolicy = getReconnectPolicy();
        const friendly =
          currentSession.reattachOnly && !force
            ? "Reattachment failed. Open and unlock the owning database. If the session ended, Reconnect explicitly to create a new session."
            : classification.friendly;
        const failure: SshConnectionFailure = {
          kind: classification.kind,
          summary: friendly,
          technicalDetails: details.message,
          recoverable: classification.recoverable,
          occurredAt: new Date().toISOString(),
          retryScheduled: false,
          retryAttempt: autoReconnectAttemptRef.current,
          maxRetryAttempts: reconnectPolicy.maxAttempts,
          retryDelaySeconds:
            getSshReconnectDelayMs(
              reconnectPolicy,
              autoReconnectAttemptRef.current,
            ) / 1_000,
        };
        if (mode === "reconnect" && scheduleAutoReconnect(failure)) {
          writeLine(`\x1b[90mRetry reason: ${details.message}\x1b[0m`);
          return;
        }
        setStatusState("error");
        setError(friendly);
        setSshFailure(failure);
        const updatedSession = {
          ...sessionRef.current,
          status: "error" as const,
          errorMessage: friendly,
        };
        sessionRef.current = updatedSession;
        dispatch({
          type: "UPDATE_SESSION",
          payload: updatedSession,
        });
        writeLine(`\x1b[31m${friendly}\x1b[0m`);
        writeLine(`\x1b[90mFailure reason: ${classification.kind}\x1b[0m`);
        writeLine(`\x1b[90mRaw error: ${details.message}\x1b[0m`);
      } finally {
        clearAttemptWatchdog();
        if (
          lifecycleAttempt &&
          sessionRef.current.lifecycleActorReservationId ===
            lifecycleAttempt.reservationId
        ) {
          lifecycleAttempt.revision =
            Math.max(
              lifecycleAttempt.revision,
              getSessionLifecycleRevision(sessionRef.current),
            ) + 1;
          const completedSession = {
            ...sessionRef.current,
            lifecycleActorReservationId: undefined,
            lifecycleActorGeneration: lifecycleAttempt.generation,
            lifecycleWriterId: lifecycleAttempt.writerId,
            lifecycleRevision: lifecycleAttempt.revision,
          };
          sessionRef.current = completedSession;
          dispatch({ type: "UPDATE_SESSION", payload: completedSession });
        }
        finishSessionLifecycleActorAttempt(lifecycleAttempt);
        sshPassword = null;
        sshUsername = "";
        privateKeyPassphrase = null;
        privateKeyContent = null;
        totpOptions = null;
        totpSecret = null;
        proxyCommandPassword = null;
        const pendingSshTrustResolve = takeAttemptHostKeyResolve();
        if (pendingSshTrustResolve) {
          if (sshTrustResolveRef.current === pendingSshTrustResolve) {
            sshTrustResolveRef.current = null;
          }
          unansweredHostKeyPromptOutlivedAttempt = true;
          pendingSshTrustResolve("reject");
        }
        if (!stale()) {
          isConnecting.current = false;
          if (!isDisposed.current) setSshTrustPrompt(null);
        }
        unlistenHostKeyPrompt?.();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- all used functions are listed; refs read at call time
    [
      classifySshError,
      disconnectCurrentSsh,
      formatErrorDetails,
      getReconnectPolicy,
      isSsh,
      dispatch,
      restoreBuffer,
      scheduleAutoReconnect,
      setStatusState,
      settleVpnLeaseOwner,
      writeLine,
    ],
  );

  // Self-ref so the ProxyCommand confirm flow can retry the connection after
  // the user approves the imported command (avoids a useCallback self-cycle).
  useEffect(() => {
    initSshRef.current = initSsh;
  }, [initSsh]);

  /* ── Input handling ── */

  const handleInput = useCallback(
    async (data: string) => {
      if (!termRef.current || isDisposed.current) return false;
      if (isSsh) {
        if (
          !sshSessionId.current ||
          !isSshReady.current ||
          isConnecting.current
        )
          return false;
        const currentMacroRecorder = macroRecorderRef.current;
        if (currentMacroRecorder.isRecording) {
          currentMacroRecorder.recordInput(data);
        }
        try {
          await invoke("send_ssh_input", {
            sessionId: sshSessionId.current,
            data,
          });
          return true;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          const actorId = sshSessionId.current;
          if (actorId && SSH_SHELL_GONE_PATTERN.test(reason)) {
            // The shell ended and its close event did not reach this view, so
            // every further keystroke would fail the same way. Run the close
            // path (disconnected state, reconnect) instead of logging per key.
            isSshReady.current = false;
            reportSshShellClosedRef.current?.({
              session_id: actorId,
              reason: "transport_error",
              recoverable: true,
              message: reason,
            });
            return false;
          }
          console.error("Failed to send SSH input:", err);
          return false;
        }
      }
      safeWrite(data);
      return true;
    },
    [isSsh, safeWrite],
  );

  const cancelClipboardClearTimer = useCallback(() => {
    if (clipboardClearTimerRef.current === null) return;
    clearTimeout(clipboardClearTimerRef.current);
    clipboardClearTimerRef.current = null;
  }, []);

  const reportClipboardFailure = useCallback(
    (operation: "read" | "clear" | "confirm", error: unknown) => {
      const message =
        operation === "read"
          ? "Failed to read from the clipboard"
          : operation === "clear"
            ? "Failed to clear the clipboard"
            : "Failed to confirm the terminal paste";
      console.error(`${message}:`, error);
      toastRef.current.error(message, 3000);
    },
    [],
  );

  const scheduleClipboardClear = useCallback(
    (delaySeconds: number, sourceClipboardText: string) => {
      cancelClipboardClearTimer();
      if (!Number.isFinite(delaySeconds) || delaySeconds <= 0) return;

      clipboardClearTimerRef.current = setTimeout(() => {
        clipboardClearTimerRef.current = null;
        void (async () => {
          try {
            if (
              !navigator.clipboard?.readText ||
              !navigator.clipboard?.writeText
            ) {
              throw new Error("Clipboard read/write access is unavailable");
            }
            const currentClipboardText = await navigator.clipboard.readText();
            if (currentClipboardText !== sourceClipboardText) return;
            await navigator.clipboard.writeText("");
          } catch (error) {
            reportClipboardFailure("clear", error);
          }
        })();
      }, delaySeconds * 1000);
    },
    [cancelClipboardClearTimer, reportClipboardFailure],
  );

  /* ── Run prompts ── */

  /**
   * Asks through the window's themed prompt, which does not stop the window
   * the way the webview's own box does. One prompt per terminal: a request
   * made while another is open is not confirmed. The prompt closes unanswered
   * when the session leaves `connected` or the terminal unmounts, and a window
   * without a prompt host rejects. Nothing is sent here: the caller re-checks
   * its session after the answer.
   */
  const askRunPrompt = useCallback(
    async (request: PromptRequest): Promise<PromptDecision> => {
      if (runPromptAbortRef.current) return PROMPT_NOT_CONFIRMED;
      const controller = new AbortController();
      runPromptAbortRef.current = controller;
      try {
        const decision = await requestPrompt(request, {
          signal: controller.signal,
        });
        // An answer that crosses the abort is for a session that has gone.
        return controller.signal.aborted ? PROMPT_NOT_CONFIRMED : decision;
      } finally {
        if (runPromptAbortRef.current === controller)
          runPromptAbortRef.current = null;
        // The dialog returns the keyboard to what had it. When that is gone
        // (the macro list closes first), the terminal takes it: after the
        // dialog has left, and never from behind another dialog.
        setTimeout(() => {
          const active = document.activeElement;
          if (
            !terminalActiveRef.current ||
            (active && active !== document.body) ||
            document.querySelector(MODAL_DIALOG_SELECTOR)
          )
            return;
          termRef.current?.focus();
        }, 0);
      }
    },
    [],
  );

  /**
   * The review before a script run or a macro replay. True means go ahead:
   * the user confirmed, chose "Don't ask again" for this exact content
   * earlier on this connected session, or trusted this exact content for
   * this connection or everywhere. It only answers the question; the caller
   * still re-checks the session and the library before sending.
   */
  const resolveAuthenticatedTrustBinding = useCallback(async () => {
    const captured = authenticatedTrustBindingRef.current;
    const actorId = sshSessionId.current;
    if (
      !captured?.binding ||
      captured.actorId !== actorId ||
      !isSshReady.current
    )
      return null;
    const reviewedContext = connectionContextRef.current;
    const current = await resolveScriptTrustBinding(
      reviewedContext,
      sessionRef.current,
    );
    return connectionContextRef.current === reviewedContext &&
      authenticatedTrustBindingRef.current === captured &&
      sshSessionId.current === actorId &&
      sameTrustBinding(captured.binding, current)
      ? current
      : null;
  }, []);

  const confirmSshRun = useCallback(
    async (review: SshRunReview): Promise<boolean> => {
      // One review at a time: another one while the record is being read or
      // the prompt is open is not confirmed.
      if (runReviewBusyRef.current) return false;
      runReviewBusyRef.current = true;
      try {
        const { name, hostname } = sessionRef.current;
        const session = { name, hostname };
        const actorId = sshSessionId.current;
        const remembered =
          review.kind === "script"
            ? {
                kind: "ssh-script",
                id: review.script.id,
                sessionId: actorId ?? "",
                // What is executed: the text and the interpreter it is given to.
                content: JSON.stringify([
                  review.script.language,
                  review.command,
                ]),
              }
            : {
                kind: "ssh-macro",
                id: review.macro.id,
                sessionId: actorId ?? "",
                content: JSON.stringify(review.macro.steps),
              };
        const memory = (runPromptMemoryRef.current ??= createPromptMemory());
        if (memory.has(remembered)) return true;

        // The record is read now, every time: a revoke anywhere is obeyed.
        let trust: SshRunTrustCapture | null = null;
        let trusted = false;
        try {
          const captured = await captureSshRunTrust(
            review,
            await resolveAuthenticatedTrustBinding(),
          );
          const consult = await consultScriptTrust(captured.query);
          trusted = consult.trusted;
          trust = { ...captured, canGrant: consult.canGrant };
        } catch {
          // Nothing could be read: ask, and offer nothing that cannot be saved.
          trust = null;
        }
        // The answer is for the session that was asked about, as it is now.
        if (isDisposed.current || actorId !== sshSessionId.current)
          return false;
        if (trusted) return true;

        const offer = trust?.canGrant
          ? {
              connection: trust.query.connection !== null,
              everywhere: true,
              destructive: trust.risk === "destructive",
            }
          : undefined;
        const decision = await askRunPrompt(
          review.kind === "script"
            ? sshScriptRunPrompt({
                script: review.script,
                command: review.command,
                session,
                offerRemember: true,
                trust: offer,
              })
            : sshMacroReplayPrompt({
                macro: review.macro,
                session,
                offerRemember: true,
                trust: offer,
              }),
        );
        if (!decision.confirmed) return false;
        if (decision.remember || decision.choice === RUN_TRUST_CHOICE.session) {
          memory.remember(remembered);
          return true;
        }
        const grant =
          trust?.canGrant && decision.choice
            ? sshRunTrustGrant(trust, decision.choice)
            : null;
        if (grant) {
          // A lasting answer is not also kept in the session's memory, so a
          // revoke takes effect here at once. A grant that is not saved
          // still lets the confirmed run go ahead.
          let saved: Awaited<ReturnType<typeof grantScriptTrust>>;
          try {
            saved = await grantScriptTrust(grant);
          } catch {
            saved = { ok: false, reason: "failed" };
          }
          if (!saved.ok)
            toastRef.current.warning(
              saved.reason === "full"
                ? RUN_TRUST_LIST_FULL_NOTICE
                : RUN_TRUST_NOT_SAVED_NOTICE,
            );
        }
        return true;
      } finally {
        runReviewBusyRef.current = false;
      }
    },
    [askRunPrompt, resolveAuthenticatedTrustBinding],
  );

  /**
   * The single policy boundary for all clipboard-originated terminal input.
   * Ordinary xterm onData input intentionally bypasses this callback.
   */
  const pasteTerminalText = useCallback(
    async (clipboardText: string): Promise<boolean> => {
      if (isDisposed.current) return false;

      const currentSettings = settingsRef.current;
      const text = currentSettings.trimPastedWhitespace
        ? clipboardText.trim()
        : clipboardText;
      if (!text) return false;

      const maxPasteLength = Number.isFinite(
        currentSettings.maxPasteLengthChars,
      )
        ? Math.max(0, currentSettings.maxPasteLengthChars ?? 0)
        : 0;
      const multiLine =
        (currentSettings.warnOnMultiLinePaste ?? true) && /[\r\n]/.test(text);
      const overLimit = maxPasteLength > 0 && text.length > maxPasteLength;

      if (multiLine || overLimit) {
        // The answer is for the session the prompt names, as it is now.
        const actorId = sshSessionId.current;
        const attempt = sshInitGenRef.current;
        const { id: frontendId, name, hostname } = sessionRef.current;
        let confirmed = false;
        try {
          confirmed = (
            await askRunPrompt(
              terminalPastePrompt({
                text,
                session: { name, hostname },
                multiLine,
                lengthLimit: overLimit ? maxPasteLength : undefined,
              }),
            )
          ).confirmed;
        } catch (error) {
          reportClipboardFailure("confirm", error);
          return false;
        }
        if (
          !confirmed ||
          isDisposed.current ||
          actorId !== sshSessionId.current ||
          attempt !== sshInitGenRef.current ||
          frontendId !== sessionRef.current.id
        )
          return false;
      }

      try {
        const sent = await handleInput(text);
        if (!sent) return false;
        scheduleClipboardClear(
          currentSettings.clearClipboardAfterSeconds ?? 0,
          clipboardText,
        );
        return true;
      } catch (error) {
        console.error("Failed to paste into the terminal:", error);
        toastRef.current.error("Failed to paste into the terminal", 3000);
        return false;
      }
    },
    [askRunPrompt, handleInput, reportClipboardFailure, scheduleClipboardClear],
  );

  const pasteFromClipboard = useCallback(async (): Promise<boolean> => {
    try {
      if (!navigator.clipboard?.readText) {
        throw new Error("Clipboard read access is unavailable");
      }
      const text = await navigator.clipboard.readText();
      return await pasteTerminalText(text);
    } catch (error) {
      reportClipboardFailure("read", error);
      return false;
    }
  }, [pasteTerminalText, reportClipboardFailure]);

  useEffect(() => {
    if ((settings.clearClipboardAfterSeconds ?? 0) <= 0) {
      cancelClipboardClearTimer();
    }
  }, [cancelClipboardClearTimer, settings.clearClipboardAfterSeconds]);

  useEffect(() => cancelClipboardClearTimer, [cancelClipboardClearTimer]);

  /* ── Run script ── */

  const captureQuickActionSession = useCallback(() => {
    const ownerDatabaseId = sessionRef.current.ownerDatabaseId;
    const assertDatabase = captureSessionDatabaseAccess(sessionRef.current);
    const actorId = sshSessionId.current;
    const frontendId = sessionRef.current.id;
    const attempt = sshInitGenRef.current;
    const actorGeneration = getSessionLifecycleActorGeneration(
      sessionRef.current,
    );
    const assertCurrent = () => {
      if (
        !ownerDatabaseId ||
        sessionRef.current.ownerDatabaseId !== ownerDatabaseId
      )
        throw new Error(
          "Open and unlock the owning database before running SSH actions.",
        );
      assertDatabase();
      if (
        !isSsh ||
        !actorId ||
        isDisposed.current ||
        !isSshReady.current ||
        isConnecting.current ||
        statusRef.current !== "connected" ||
        actorId !== sshSessionId.current ||
        frontendId !== sessionRef.current.id ||
        attempt !== sshInitGenRef.current ||
        actorGeneration !==
          getSessionLifecycleActorGeneration(sessionRef.current) ||
        disconnectIntentRef.current !== "none" ||
        hasSessionVpnCleanupQuarantine(sessionRef.current)
      )
        throw new Error(
          "The authenticated SSH session changed or is not ready. Reconnect and explicitly run the action again.",
        );
    };
    assertCurrent();
    return assertCurrent;
  }, [isSsh]);

  useMcpLineFlash(
    session.id,
    sshSessionId,
    termRef,
    settings.automationActivity,
  );
  useLiveMcpTab(
    session.id,
    isSsh && !!settings.mcpServer?.allow_session_channels,
    () => {
      const term = termRef.current;
      if (!term || !sessionRef.current.shellId) return;
      captureQuickActionSession();
      return {
        identity: JSON.stringify([
          sshSessionId.current,
          sessionRef.current.shellId,
          sshInitGenRef.current,
          getSessionLifecycleActorGeneration(sessionRef.current),
        ]),
        async run(tool, args) {
          if (tool === "send_terminal_input") {
            if (
              !settings.mcpServer?.allow_session_input ||
              term.options.disableStdin
            )
              return channelFailure("input_disabled");
            if ((args.text || args.key === "Enter") && sshSessionId.current)
              signalMcpLine(session.id, sshSessionId.current);
            return (await handleInput(terminalInput(args)))
              ? { status: "submitted" }
              : channelFailure("delivery_unconfirmed");
          }
          if (tool !== "read_terminal_screen")
            return channelFailure("invalid_input");
          const buffer = term.buffer.active;
          const bottom = Math.max(0, buffer.baseY - (args.linesBack ?? 0));
          const lines: string[] = [];
          for (let i = 0; i < term.rows; i++)
            lines.push(
              buffer.getLine(bottom + i)?.translateToString(true) ?? "",
            );
          const text = lines.join("\n");
          if (new TextEncoder().encode(text).length > 131072)
            return channelFailure("capture_failed");
          return {
            status: "terminal",
            text,
            rows: term.rows,
            columns: term.cols,
            linesBack: buffer.baseY - bottom,
            more: bottom > 0,
            cursorX: buffer.cursorX,
            cursorY: buffer.cursorY,
          };
        },
      };
    },
  );

  const captureCredentialTarget = (
    isPopupControl: (element: Element) => boolean,
  ) => {
    const assertSession = captureQuickActionSession();
    const target = captureNativeCredentialTarget(
      () => {
        assertSession();
        const surface = termRef.current?.element;
        const current = sessionRef.current;
        return surface && current.ownerDatabaseId && sshSessionId.current
          ? {
              sessionId: current.id,
              backendSessionId: sshSessionId.current,
              shellId: current.shellId,
              ownerDatabaseId: current.ownerDatabaseId,
              generation: `${sshInitGenRef.current}:${getSessionLifecycleActorGeneration(current)}:${current.shellId}`,
              protocol: "ssh" as const,
              connected:
                isSshReady.current && !isDisposed.current && canRender(),
              surface,
            }
          : null;
      },
      isPopupControl,
      invoke,
    );
    return target;
  };

  const runScript = useCallback(
    async (
      script: ManagedScript,
      assertReviewed?: () => Promise<void>,
      origin?: SshRunOrigin,
    ) => {
      if (
        !isSsh ||
        !sshSessionId.current ||
        !isSshReady.current ||
        isConnecting.current ||
        scriptRunBusyRef.current
      )
        return;
      scriptRunBusyRef.current = true;
      let activityContext: SessionActivityContext | undefined;
      let activityStarted = false;
      let activityFinished = false;
      let deploymentStarted = false;
      let assertDeploymentCurrent: (() => void) | undefined;
      const label = `SSH script “${script.name.replace(/\s+/g, " ").trim().slice(0, 80)}”`;
      const finishDeployment = (
        type: "success" | "error" | "info",
        message: string,
      ) => {
        const pending = scriptDeploymentToastRef.current;
        if (!pending) return;
        try {
          pending.assertCurrent();
          scriptDeploymentToastRef.current = null;
          pending.toast.update(pending.id, {
            type,
            message,
            duration: type === "error" ? 8000 : 5000,
          });
        } catch {
          removeScriptDeploymentToast();
        }
      };
      const activityStart = performance.now();
      const activityResult = (code: "dispatched" | "completed" | "failed") => {
        if (!activityStarted || activityFinished) return;
        activityFinished = true;
        recordSessionActivity(activityContext, "ssh_script", code, {
          durationMs: performance.now() - activityStart,
        });
      };
      try {
        const assertCurrent = captureQuickActionSession();
        assertDeploymentCurrent = assertCurrent;
        const reviewed = structuredClone(script);
        const assertLibrary = assertReviewed ?? reviewScript(reviewed);
        // Built before the review: the text that is shown is the text sent.
        const command = reviewed.script.replace(/\r\n/g, "\n");
        const lines = command.split("\n");
        if (
          normalizeSessionQuickActions(settingsRef.current.sessionQuickActions)
            .confirmBeforeScriptRun &&
          !(await confirmSshRun({
            kind: "script",
            script: reviewed,
            command,
            origin,
          }))
        )
          return;
        assertCurrent();
        const runToast = toastRef.current;
        scriptDeploymentToastRef.current = {
          id: runToast.loading(`Verifying ${label}…`),
          toast: runToast,
          assertCurrent,
        };
        deploymentStarted = true;
        await assertLibrary();
        assertCurrent();
        // The run goes ahead: the picker makes way for the terminal before
        // anything is sent. A failed re-check above leaves it open instead.
        closeScriptSelectorForRun();
        script = reviewed;
        const targetSessionId = sshSessionId.current;
        const currentSession = sessionRef.current;
        activityContext = currentSession.ownerDatabaseId
          ? {
              sessionId: currentSession.id,
              connectionId: currentSession.connectionId,
              databaseId: currentSession.ownerDatabaseId,
            }
          : undefined;
        activityStarted = true;
        recordSessionActivity(activityContext, "ssh_script", "started");
        const isSingleLine = lines.length === 1;
        const pending = scriptDeploymentToastRef.current;
        if (pending)
          pending.toast.update(pending.id, {
            message: isSingleLine
              ? `Submitting ${label} to the shell…`
              : `Deploying and running ${label}…`,
          });
        const recordExecution = (
          execution: Omit<
            CommandExecution,
            "sessionId" | "sessionName" | "hostname" | "source"
          >,
        ) => {
          // A completed/ambiguous command belongs to its captured owner, never
          // the database that happened to become current while native awaited.
          assertCurrent();
          addCommandHistoryEntry(command, [
            {
              sessionId: currentSession.id,
              connectionId: currentSession.connectionId,
              sessionName: currentSession.name,
              hostname: currentSession.hostname ?? "",
              source: "web-terminal-script",
              ...execution,
            },
          ]);
        };

        if (isSingleLine) {
          try {
            // Single-line: pipe directly into the shell
            await invoke("send_ssh_input", {
              sessionId: targetSessionId,
              data: command + "\n",
            });
            activityResult("dispatched");
            finishDeployment(
              "info",
              `${label} submitted to the shell. Completion is not confirmed.`,
            );
            recordExecution({
              status: "pending",
              evidence: "dispatch-accepted",
              executedAt: new Date().toISOString(),
            });
          } catch (dispatchError) {
            activityResult("failed");
            assertCurrent();
            finishDeployment(
              "error",
              `${label} submission could not be confirmed. It was not retried; check the remote shell before running it again.`,
            );
            recordExecution({
              status: "cancelled",
              evidence: "dispatch-failed",
              errorMessage: formatErrorDetails(dispatchError).message,
              executedAt: new Date().toISOString(),
            });
            console.error("Failed to run script:", dispatchError);
          }
        } else if (
          script.language === "sh" ||
          script.language === "bash" ||
          script.language === "auto"
        ) {
          try {
            const shellId = currentSession.shellId;
            if (!shellId)
              throw new Error(
                "Interactive SSH shell is unavailable; reconnect before running this script.",
              );
            writeLine(
              `\x1b[90m── Script: ${script.name.replace(/\p{Cc}/gu, " ")} ──\x1b[0m`,
            );
            await invoke("execute_script_in_terminal", {
              sessionId: targetSessionId,
              expectedShellId: shellId,
              script: command,
              interpreter: script.language === "sh" ? "sh" : "bash",
            });
            activityResult("dispatched");
            assertCurrent();
            finishDeployment(
              "info",
              `${label} launched in the interactive terminal. Output and prompts appear there; completion is not yet confirmed.`,
            );
            recordExecution({
              status: "pending",
              evidence: "dispatch-accepted",
              executedAt: new Date().toISOString(),
            });
          } catch (error) {
            activityResult("failed");
            assertCurrent();
            writeLine(
              `\x1b[31mScript launch not confirmed: ${sanitizeCurrentSshMessage(error).replace(/\p{Cc}/gu, " ")}\x1b[0m`,
            );
            finishDeployment(
              "error",
              `${label} launch could not be confirmed. Check the terminal before running it again.`,
            );
            recordExecution({
              status: "cancelled",
              evidence: "dispatch-failed",
              errorMessage: formatErrorDetails(error).message,
              executedAt: new Date().toISOString(),
            });
          }
        } else {
          // Multi-line: upload as temp file on the remote server, execute, capture output, clean up
          const interpreter =
            script.language === "powershell" ? "powershell" : "bash";
          const startedAt = Date.now();
          try {
            const result = await invoke<{
              stdout: string;
              stderr: string;
              exitCode: number;
            }>("execute_script", {
              sessionId: targetSessionId,
              script: command,
              interpreter,
            });
            activityResult(result.exitCode === 0 ? "completed" : "failed");
            assertCurrent();
            finishDeployment(
              result.exitCode === 0 ? "success" : "error",
              result.exitCode === 0
                ? `${label} completed successfully.`
                : `${label} failed with exit code ${result.exitCode}. Review the terminal output.`,
            );
            const completedAt = new Date().toISOString();
            recordExecution({
              status: result.exitCode === 0 ? "success" : "error",
              evidence: "remote-completion",
              executedAt: completedAt,
              output: result.stdout || undefined,
              stderr: result.stderr || undefined,
              errorMessage:
                result.exitCode !== 0 ? result.stderr || undefined : undefined,
              exitCode: result.exitCode,
              durationMs: Math.max(0, Date.now() - startedAt),
            });
            if (termRef.current) {
              safeWrite(`\r\n\x1b[90m── Script: ${script.name} ──\x1b[0m\r\n`);
              if (result.stdout) {
                for (const line of result.stdout.split("\n")) {
                  safeWrite(line + "\r\n");
                }
              }
              if (result.stderr) {
                safeWrite(`\x1b[31m${result.stderr}\x1b[0m\r\n`);
              }
              const codeColor = result.exitCode === 0 ? "32" : "31";
              safeWrite(
                `\x1b[90m── Exit: \x1b[${codeColor}m${result.exitCode}\x1b[90m ──\x1b[0m\r\n`,
              );
            }
          } catch {
            activityResult("failed");
            assertCurrent();
            // An execution request may fail after starting remotely. Replaying it
            // through the shell would duplicate effects, so never redispatch.
            recordExecution({
              status: "error",
              evidence: "dispatch-failed",
              errorMessage:
                "Execution could not be confirmed; the script was not retried.",
              executedAt: new Date().toISOString(),
            });
            removeScriptDeploymentToast();
            toastRef.current.error(
              "Script execution could not be confirmed. It was not retried; inspect the remote state before running it again.",
            );
          }
        }
      } catch {
        activityResult("failed");
        removeScriptDeploymentToast();
        try {
          if (deploymentStarted) assertDeploymentCurrent?.();
          if (isDisposed.current) return;
        } catch {
          return;
        }
        toastRef.current.error(
          "The SSH action was cancelled or its session is no longer ready. No automatic retry was performed.",
        );
      } finally {
        removeScriptDeploymentToast();
        scriptRunBusyRef.current = false;
      }
    },
    [
      addCommandHistoryEntry,
      closeScriptSelectorForRun,
      confirmSshRun,
      formatErrorDetails,
      isSsh,
      safeWrite,
      writeLine,
      sanitizeCurrentSshMessage,
      captureQuickActionSession,
      reviewScript,
      removeScriptDeploymentToast,
    ],
  );

  /* ──────────────────────────────────────────────────────────────
   * Terminal creation & lifecycle effect
   * ────────────────────────────────────────────────────────────── */

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const mountedSessionId = session.id;
    const closingSshActors = closingSshActorsRef.current;

    isDisposed.current = false;
    disconnectIntentRef.current = "none";

    const fontFamily =
      sshTerminalConfig?.useCustomFont && sshTerminalConfig?.font?.family
        ? sshTerminalConfig.font.family
        : '"Cascadia Code", "Fira Code", Menlo, Monaco, "Ubuntu Mono", "Courier New", monospace';
    const fontSize =
      sshTerminalConfig?.useCustomFont && sshTerminalConfig?.font?.size
        ? sshTerminalConfig.font.size
        : 13;
    const lineHeight =
      sshTerminalConfig?.useCustomFont && sshTerminalConfig?.font?.lineHeight
        ? sshTerminalConfig.font.lineHeight
        : 1.25;
    const letterSpacing =
      sshTerminalConfig?.useCustomFont && sshTerminalConfig?.font?.letterSpacing
        ? sshTerminalConfig.font.letterSpacing
        : 0;
    const scrollbackLines = sshTerminalConfig?.scrollbackLines ?? 10000;
    const wordSeparator = sshTerminalConfig?.wordSeparators ?? " \t";
    const dimensionOptions = sshTerminalConfig?.useCustomDimensions
      ? { cols: sshTerminalConfig.columns, rows: sshTerminalConfig.rows }
      : {};

    const linkPromptAbort = new AbortController();
    let linkPromptPending = false;
    const activateLink = (uri: string, source: "detected" | "osc8") => {
      if (source === "osc8" && linkPromptPending) return;
      const actor = sessionRef.current;
      const backendId = sshSessionId.current;
      if (source === "osc8") linkPromptPending = true;
      void openTerminalLink(
        uri,
        source,
        () => {
          const current = sessionRef.current;
          if (
            linkPromptAbort.signal.aborted ||
            current.id !== actor.id ||
            current.ownerDatabaseId !== actor.ownerDatabaseId ||
            current.lifecycleActorGeneration !==
              actor.lifecycleActorGeneration ||
            current.lifecycleWriterId !== actor.lifecycleWriterId ||
            sshSessionId.current !== backendId
          )
            return false;
          const protocol = sessionRef.current.protocol;
          return (
            canOpenTerminalLink(
              protocol,
              settingsRef.current.allowSshExternalLinks,
            ) &&
            // The dialog updates this snapshot before its debounced save (and
            // retains it on failure). A stale context must never re-grant access.
            (protocol !== "ssh" ||
              SettingsManager.getInstance().getSettings()
                .allowSshExternalLinks === true)
          );
        },
        (message) => toastRef.current.error(message, 3000),
        linkPromptAbort.signal,
      ).finally(() => {
        if (source === "osc8") linkPromptPending = false;
      });
    };
    const term = new Terminal({
      theme: getTerminalTheme(),
      fontFamily,
      fontSize,
      lineHeight,
      letterSpacing,
      cursorBlink: true,
      cursorStyle: "block",
      scrollback: scrollbackLines,
      convertEol: sshTerminalConfig?.implicitCrInLf ?? false,
      rightClickSelectsWord: true,
      altClickMovesCursor: false,
      macOptionIsMeta: true,
      disableStdin: false,
      wordSeparator: wordSeparator || " ()[]{}'\":;,.<>~!@#$%^&*|+=`",
      scrollOnUserInput: sshTerminalConfig?.scrollOnKeystroke ?? true,
      ...dimensionOptions,
      allowProposedApi: true,
      // Always replace xterm's default OSC8 opener, including while disabled.
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (_event, uri) => activateLink(uri, "osc8"),
      },
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => activateLink(uri, "detected")),
    );

    /* ── bell handling ── */
    let bellCount = 0;
    let bellSilenced = false;
    let bellResetTimer: ReturnType<typeof setTimeout> | null = null;
    let bellSilenceTimer: ReturnType<typeof setTimeout> | null = null;

    const handleBell = () => {
      const bellStyle = sshTerminalConfig?.bellStyle ?? "system";
      const overuseProtection = sshTerminalConfig?.bellOveruseProtection;

      if (overuseProtection?.enabled) {
        bellCount++;
        if (bellResetTimer) clearTimeout(bellResetTimer);
        bellResetTimer = setTimeout(
          () => {
            bellCount = 0;
          },
          (overuseProtection.timeWindowSeconds ?? 2) * 1000,
        );
        if (bellCount > (overuseProtection.maxBells ?? 5)) {
          if (!bellSilenced) {
            bellSilenced = true;
            bellSilenceTimer = setTimeout(
              () => {
                bellSilenced = false;
                bellCount = 0;
              },
              (overuseProtection.silenceDurationSeconds ?? 5) * 1000,
            );
          }
          return;
        }
      }

      if (bellSilenced) return;

      switch (bellStyle) {
        case "none":
          break;
        case "system":
          try {
            const audioCtx = new (
              window.AudioContext || (window as any).webkitAudioContext
            )();
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.frequency.value = 800;
            osc.type = "sine";
            gain.gain.value = 0.1;
            osc.start();
            osc.stop(audioCtx.currentTime + 0.1);
          } catch {
            /* audio not available */
          }
          break;
        case "visual":
          if (containerRef.current) {
            containerRef.current.style.backgroundColor = "#ff0";
            setTimeout(() => {
              if (containerRef.current)
                containerRef.current.style.backgroundColor = "";
            }, 100);
          }
          break;
        case "flash-window":
          invoke("flash_window").catch(() => {});
          break;
        case "pc-speaker":
          try {
            const audioCtx = new (
              window.AudioContext || (window as any).webkitAudioContext
            )();
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.frequency.value = 1000;
            osc.type = "square";
            gain.gain.value = 0.05;
            osc.start();
            osc.stop(audioCtx.currentTime + 0.05);
          } catch {
            /* fallback */
          }
          break;
      }

      const taskbarFlash = sshTerminalConfig?.taskbarFlash ?? "disabled";
      if (taskbarFlash !== "disabled") invoke("flash_window").catch(() => {});
    };

    term.onBell(handleBell);

    termRef.current = term;
    fitRef.current = fit;

    let rafId = 0;
    let fitRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let initRetryCount = 0;
    let lastPtySize: { actorId: string; cols: number; rows: number } | null =
      null;
    let replayInFlightRevision: number | null = null;
    let renderFitDisposable: { dispose: () => void } | null = null;
    const maxInitRetries = 20;

    const canFit = () => {
      if (!termRef.current) return false;
      const core = (termRef.current as any)?._core;
      const renderService = core?.renderService ?? core?._renderService;
      if (!renderService?.dimensions) return false;
      const dims = renderService.dimensions;
      try {
        const proposed = fit.proposeDimensions();
        return (
          typeof dims.css?.cell?.width === "number" &&
          dims.css?.cell?.width > 0 &&
          proposed !== undefined &&
          Number.isFinite(proposed.cols) &&
          Number.isFinite(proposed.rows) &&
          proposed.cols >= 2 &&
          proposed.rows >= 1
        );
      } catch {
        return false;
      }
    };

    const doFit = () => {
      clearTimeout(fitRetryTimer);
      fitRetryTimer = undefined;
      if (
        isDisposed.current ||
        !terminalActiveRef.current ||
        document.visibilityState === "hidden" ||
        fitRef.current !== fit ||
        termRef.current !== term ||
        sessionRef.current.id !== mountedSessionId
      )
        return;
      if (!container.isConnected || !termRef.current.element?.isConnected)
        return;
      if (!canFit()) {
        if (initRetryCount < maxInitRetries) {
          initRetryCount++;
          fitRetryTimer = setTimeout(doFit, 50);
        } else if (!renderFitDisposable) {
          // Retry budget exhausted: let the renderer tell us when it has
          // dimensions instead of stalling output until the next resize.
          try {
            renderFitDisposable = term.onRender(() => {
              renderFitDisposable?.dispose();
              renderFitDisposable = null;
              scheduleFit();
            });
          } catch {
            /* ignore */
          }
        }
        return;
      }
      try {
        fit.fit();
        onResize?.(term.cols, term.rows);
        const actorId = sshSessionId.current;
        if (
          isSsh &&
          actorId &&
          isSshReady.current &&
          (lastPtySize?.actorId !== actorId ||
            lastPtySize.cols !== term.cols ||
            lastPtySize.rows !== term.rows)
        ) {
          lastPtySize = { actorId, cols: term.cols, rows: term.rows };
          invoke("resize_ssh_shell", {
            sessionId: actorId,
            cols: term.cols,
            rows: term.rows,
          }).catch(() => {
            lastPtySize = null;
          });
        }
        if (replayInFlightRevision === null) {
          sshOutputRegistrationRef.current?.resume();
        }
      } catch {
        /* ignore */
      }
    };

    const scheduleFit = () => {
      if (isDisposed.current || termRef.current !== term) return;
      initRetryCount = 0;
      clearTimeout(fitRetryTimer);
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(doFit);
    };
    requestFitRef.current = scheduleFit;
    fitNowRef.current = doFit;

    const openTimer = requestAnimationFrame(() => {
      if (isDisposed.current) return;
      try {
        term.open(container);
        if (
          container.isConnected &&
          !isDisposed.current &&
          terminalActiveRef.current &&
          document.hasFocus()
        )
          term.focus();
      } catch (err) {
        console.warn("Failed to open terminal:", err);
        return;
      }
      // The renderer only exists after open(); fit (and thereby resume the
      // paused output registration) as soon as it does.
      scheduleFit();
    });

    const scrollOnOutputDisposable = term.onWriteParsed(() => {
      if (!sshTerminalConfigRef.current?.scrollOnOutput) return;
      try {
        term.scrollToBottom();
      } catch {
        /* ignore */
      }
    });

    const resizeTimer = setTimeout(scheduleFit, 50);
    window.addEventListener("resize", scheduleFit);
    document.addEventListener("fullscreenchange", scheduleFit);
    document.addEventListener("visibilitychange", scheduleFit);
    const fonts = document.fonts;
    fonts?.addEventListener("loadingdone", scheduleFit);
    void fonts?.ready.then(scheduleFit, () => undefined);
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleFit)
        : null;
    resizeObserver?.observe(container);

    const dataDisposable = term.onData(handleInput);
    const handleTerminalPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const clipboardText = event.clipboardData?.getData("text/plain");
      if (clipboardText !== undefined) {
        void pasteTerminalText(clipboardText);
        return;
      }
      void pasteFromClipboard();
    };
    const handleTerminalContextMenu = (event: MouseEvent) => {
      // SSH has a protocol-specific setting (including per-connection
      // overrides); other sessions using this hook retain the global behavior
      // toggle. This keeps the two persisted controls' scopes explicit.
      const pasteOnRightClick = isSsh
        ? (sshTerminalConfigRef.current?.pasteOnRightClick ?? true)
        : (settingsRef.current.pasteOnRightClick ?? true);
      if (!pasteOnRightClick) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      void pasteFromClipboard();
    };
    container.addEventListener("paste", handleTerminalPaste, true);
    container.addEventListener("contextmenu", handleTerminalContextMenu, true);

    let cancelled = false;
    let actorBindingRevision = 0;
    let boundActorId: string | null = null;
    let boundGeneration: number | undefined;

    const handleOutput = (payload: SshOutputEventPayload) => {
      if (payload.session_id !== sshSessionId.current) return;
      if (
        boundGeneration !== undefined &&
        payload.generation !== undefined &&
        payload.generation !== boundGeneration
      ) {
        // Clearing history changes the native generation without replacing the
        // SSH actor. Reconcile that forward change instead of ignoring output
        // forever; late events from older generations remain discarded.
        if (payload.generation > boundGeneration)
          sshOutputRegistrationRef.current?.synchronize();
        return;
      }
      sshOutputRegistrationRef.current?.enqueue({
        data: payload.data,
        generation: payload.generation,
        sequenceStart: payload.sequence_start,
        sequenceEnd: payload.sequence_end,
        retainedStart: payload.retained_start,
        droppedBytes: payload.dropped_bytes,
      });
      // Blink window when output arrives and window is not focused.
      if (
        sshTerminalConfig?.blinkWindowOnActivity &&
        document.visibilityState === "hidden"
      ) {
        invoke("flash_window").catch(() => {});
      }
    };

    const handleError = (payload: SshErrorEventPayload) => {
      const actorId = payload.session_id;
      if (
        actorId !== sshSessionId.current ||
        (boundGeneration !== undefined &&
          payload.generation !== undefined &&
          payload.generation !== boundGeneration) ||
        disconnectIntentRef.current !== "none" ||
        closingSshActorsRef.current.has(actorId)
      ) {
        return;
      }
      const transportNotice = describeSshTransportNotice(payload);
      if (transportNotice) {
        // Non-fatal: the shell is alive and the backend is verifying (or has
        // verified) the transport. Never record it as the failure cause.
        setTransportRetry(
          transportNotice.state === "retrying"
            ? {
                attempt: payload.attempt ?? 1,
                maxAttempts: payload.max_attempts ?? payload.attempt ?? 1,
              }
            : null,
        );
        safeWriteln(`\r\n${transportNotice.line}`);
        return;
      }
      const safeMessage = sanitizeCurrentSshMessage(payload.message);
      lastSshTransportErrorRef.current = {
        sessionId: actorId,
        message: safeMessage,
      };
      safeWriteln(`\r\n\x1b[31mSSH error: ${safeMessage}\x1b[0m`);
    };

    const handleClosed = (payload: SshClosedEventPayload) => {
      const actorId = payload.session_id;
      if (
        actorId !== sshSessionId.current ||
        (boundGeneration !== undefined &&
          payload.generation !== undefined &&
          payload.generation !== boundGeneration) ||
        isDisposed.current ||
        closingSshActorsRef.current.has(actorId)
      ) {
        return;
      }

      // Requested closes can race the disconnect command that initiated
      // them. They are completion signals, never reconnect triggers.
      if (
        payload.reason === "requested" ||
        disconnectIntentRef.current !== "none"
      ) {
        return;
      }

      closingSshActorsRef.current.add(actorId);
      isSshReady.current = false;
      setTransportRetry(null);
      void (async () => {
        const lastTransportError =
          lastSshTransportErrorRef.current?.sessionId === actorId
            ? lastSshTransportErrorRef.current.message
            : null;
        const technicalDetails = sanitizeCurrentSshMessage(
          payload.message ||
            lastTransportError ||
            (payload.reason === "remote_eof"
              ? "The SSH server closed the transport (remote EOF)."
              : "The SSH transport closed unexpectedly."),
        );
        const classification = classifySshError(technicalDetails);
        const trustUnavailable = classification.kind === "trust_unavailable";
        const recoverable =
          !trustUnavailable &&
          (payload.recoverable ??
            (payload.reason !== "requested" &&
              (classification.recoverable ||
                payload.reason === "remote_eof" ||
                payload.reason === "transport_error" ||
                payload.reason === undefined)));
        const summary = trustUnavailable
          ? classification.friendly
          : payload.reason === "remote_eof"
            ? "SSH server closed the connection"
            : payload.reason === "transport_error" ||
                classification.kind === "transport"
              ? "SSH transport was interrupted"
              : classification.friendly;
        const reconnectPolicy = getReconnectPolicy();
        const failure: SshConnectionFailure = {
          kind: trustUnavailable
            ? "trust_unavailable"
            : payload.reason === "remote_eof" ||
                payload.reason === "transport_error"
              ? "transport"
              : classification.kind,
          summary,
          technicalDetails,
          recoverable,
          occurredAt: new Date().toISOString(),
          retryScheduled: false,
          retryAttempt: autoReconnectAttemptRef.current,
          maxRetryAttempts: reconnectPolicy.maxAttempts,
          retryDelaySeconds:
            getSshReconnectDelayMs(
              reconnectPolicy,
              autoReconnectAttemptRef.current,
            ) / 1_000,
        };
        autoReconnectEligibleRef.current =
          wasSshEstablishedRef.current && failure.recoverable;
        const shouldPrepareRetry =
          reconnectPolicy.enabled && autoReconnectEligibleRef.current;
        setStatusState(shouldPrepareRetry ? "reconnecting" : "error");
        setError(
          shouldPrepareRetry ? `${summary}. Preparing to reconnect` : summary,
        );
        setSshFailure(failure);
        writeLine(`\x1b[33m${summary}: ${technicalDetails}\x1b[0m`);

        // A shell-close event proves only that the shell task stopped.
        // The idempotent disconnect command still owns actor/forward
        // cleanup and must finish before a replacement can acquire VPN.
        const closeGeneration = ++sshInitGenRef.current;
        disconnectIntentRef.current = "replace";
        const backendClean = await disconnectCurrentSsh(true, true);
        if (
          !backendClean ||
          isDisposed.current ||
          sshInitGenRef.current !== closeGeneration ||
          disconnectIntentRef.current !== "replace"
        ) {
          return;
        }
        disconnectIntentRef.current = "none";
        if (scheduleAutoReconnect(failure)) return;

        setStatusState("error");
        setError(summary);
        setSshFailure({ ...failure, retryScheduled: false });
        const updatedSession = {
          ...sessionRef.current,
          status: "error" as const,
          errorMessage: summary,
        };
        sessionRef.current = updatedSession;
        dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
      })().finally(() => {
        closingSshActorsRef.current.delete(actorId);
      });
    };

    reportSshShellClosedRef.current = handleClosed;

    const unbindActor = (requestedActorId?: string) => {
      if (requestedActorId && boundActorId !== requestedActorId) return;
      actorBindingRevision++;
      sshActorRouteUnsubscribeRef.current?.();
      sshActorRouteUnsubscribeRef.current = null;
      sshOutputRegistrationRef.current?.dispose();
      sshOutputRegistrationRef.current = null;
      boundActorId = null;
      boundGeneration = undefined;
      replayInFlightRevision = null;
      resumeSshOutputRef.current = async () => undefined;
    };

    const fetchReplay = async (
      actorId: string,
      registration: TerminalOutputRegistration,
      cursor: TerminalOutputCursor,
    ): Promise<TerminalReplaySnapshot | null> => {
      const revision = actorBindingRevision;
      replayInFlightRevision = revision;
      const request: {
        sessionId: string;
        generation?: number;
        afterSequence?: number;
      } = { sessionId: actorId };
      if (cursor.generation !== undefined) {
        request.generation = cursor.generation;
      }
      if (cursor.afterSequence !== undefined) {
        request.afterSequence = cursor.afterSequence;
      }

      try {
        const rawSnapshot = await invoke<unknown>(
          "get_terminal_buffer_snapshot",
          request,
        );
        const snapshot = normalizeTerminalBufferSnapshot(rawSnapshot);
        if (!snapshot || snapshot.sessionId !== actorId) {
          throw new Error("SSH snapshot command returned an invalid payload");
        }
        if (
          cancelled ||
          revision !== actorBindingRevision ||
          boundActorId !== actorId ||
          sshOutputRegistrationRef.current !== registration
        ) {
          throw new Error("Terminal replay binding was replaced");
        }
        boundGeneration = snapshot.generation;
        return snapshot;
      } catch (error) {
        // Only old backends lacking the sequenced API may use legacy replay.
        // A transient failure must retry without losing the sequence cursor.
        if (
          !/legacy backend|unknown command|command .*not found|returned an invalid payload/i.test(
            String(error),
          )
        )
          throw error;
        // The legacy API has no sequence cursor. Capture the event cutoff
        // before requesting its snapshot so output delivered while the RPC is
        // in flight remains queued instead of being mistaken for replayed data.
        const throughOrdinal = registration.captureOrdinal();
        const legacyBuffer = await invoke<unknown>("get_terminal_buffer", {
          sessionId: actorId,
        }).catch(() => null);
        if (
          cancelled ||
          revision !== actorBindingRevision ||
          boundActorId !== actorId ||
          sshOutputRegistrationRef.current !== registration
        ) {
          throw new Error("Terminal replay binding was replaced");
        }
        if (typeof legacyBuffer === "string") {
          registration.applyLegacyReplay(legacyBuffer, throughOrdinal);
        }
        return null;
      } finally {
        if (replayInFlightRevision === revision) replayInFlightRevision = null;
      }
    };

    const synchronizeReplay = async (
      _actorId: string,
      registration: TerminalOutputRegistration,
    ) => {
      registration.synchronize();
      if (outputActiveRef.current) registration.resume();
    };

    const bindActor = async (actorId: string) => {
      if (cancelled || !isSsh) return;
      if (
        boundActorId === actorId &&
        sshOutputRegistrationRef.current !== null
      ) {
        await synchronizeReplay(actorId, sshOutputRegistrationRef.current);
        return;
      }

      unbindActor();
      boundActorId = actorId;
      const registration = getTerminalOutputScheduler().register(
        actorId,
        {
          write: writeOutput,
          replay: (cursor) => fetchReplay(actorId, registration, cursor),
          onGap: (gap) => safeWrite(formatTerminalOutputGap(gap)),
          onReset: () => {
            if (!outputActiveRef.current || !termRef.current) return false;
            try {
              termRef.current.clear();
              return true;
            } catch {
              return false;
            }
          },
        },
        { paused: true },
      );
      sshOutputRegistrationRef.current = registration;
      sshActorRouteUnsubscribeRef.current = getSshEventRouter().subscribeActor(
        actorId,
        {
          onOutput: handleOutput,
          onError: handleError,
          onClosed: handleClosed,
        },
      );
      resumeSshOutputRef.current = () =>
        synchronizeReplay(actorId, registration);
      await synchronizeReplay(actorId, registration);
    };

    bindSshEventActorRef.current = bindActor;
    unbindSshEventActorRef.current = unbindActor;

    if (isSsh) {
      // Persisted/pre-existing failures mount the full recovery surface but
      // wait for an explicit user retry. A live connecting→error transition
      // keeps this same hook/terminal instance and therefore never reaches
      // this initial-mount branch again.
      if (sessionRef.current.status !== "error") {
        initSsh();
      }
    } else {
      const s = sessionRef.current;
      safeWriteln(
        `\x1b[32mTerminal ready for ${s.protocol.toUpperCase()} session\x1b[0m`,
      );
      safeWriteln(`\x1b[36mConnected to: ${s.hostname}\x1b[0m`);
      setStatusState("connected");
    }

    const sshAttemptWatchdogTimers = sshAttemptWatchdogTimersRef.current;

    return () => {
      linkPromptAbort.abort();
      // Supersede in-flight connection attempts. Their own continuation owns
      // cleanup of attempt-local SSH and VPN resources.
      // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- intentionally invalidate the latest shared generation
      sshInitGenRef.current++;
      isConnecting.current = false;
      const pendingSshTrustResolve = sshTrustResolveRef.current;
      sshTrustResolveRef.current = null;
      pendingSshTrustResolve?.("reject");
      const pendingProxyCommandResolve = proxyCommandResolveRef.current;
      proxyCommandResolveRef.current = null;
      pendingProxyCommandResolve?.(false);
      setSshTrustPrompt(null);
      setProxyCommandPrompt(null);
      cancelSessionLifecycleActorAttempts(mountedSessionId);
      isDisposed.current = true;
      replayAbortRef.current?.abort();
      // A prompt left open would be answered against whatever mounts next.
      runPromptAbortRef.current?.abort();
      runPromptMemoryRef.current?.clear();
      disconnectIntentRef.current = "user";
      clearReconnectTimer();
      for (const timer of sshAttemptWatchdogTimers) {
        clearTimeout(timer);
      }
      sshAttemptWatchdogTimers.clear();
      closingSshActors.clear();
      cancelled = true;
      cancelAnimationFrame(openTimer);
      if (rafId) cancelAnimationFrame(rafId);
      clearTimeout(resizeTimer);
      clearTimeout(fitRetryTimer);
      if (requestFitRef.current === scheduleFit) requestFitRef.current = null;
      if (fitNowRef.current === doFit) fitNowRef.current = null;
      if (bellResetTimer) clearTimeout(bellResetTimer);
      if (bellSilenceTimer) clearTimeout(bellSilenceTimer);
      window.removeEventListener("resize", scheduleFit);
      document.removeEventListener("fullscreenchange", scheduleFit);
      document.removeEventListener("visibilitychange", scheduleFit);
      fonts?.removeEventListener("loadingdone", scheduleFit);
      container.removeEventListener("paste", handleTerminalPaste, true);
      container.removeEventListener(
        "contextmenu",
        handleTerminalContextMenu,
        true,
      );
      resizeObserver?.disconnect();
      dataDisposable.dispose();
      scrollOnOutputDisposable.dispose();
      renderFitDisposable?.dispose();
      renderFitDisposable = null;
      unbindActor();
      reportSshShellClosedRef.current = null;
      bindSshEventActorRef.current = async () => undefined;
      unbindSshEventActorRef.current = () => undefined;
      requestAnimationFrame(() => {
        try {
          term.dispose();
        } catch {
          /* ignore */
        }
      });
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- re-init terminal when session changes; callbacks are memoized
  }, [
    classifySshError,
    clearReconnectTimer,
    getTerminalTheme,
    getReconnectPolicy,
    handleInput,
    initSsh,
    isSsh,
    onResize,
    pasteFromClipboard,
    pasteTerminalText,
    disconnectCurrentSsh,
    session.id,
    safeWrite,
    writeOutput,
    safeWriteln,
    sanitizeCurrentSshMessage,
    scheduleAutoReconnect,
    setStatusState,
    writeLine,
  ]);

  useEffect(() => {
    const registration = sshOutputRegistrationRef.current;
    const wasActive = previousTerminalActiveRef.current;
    previousTerminalActiveRef.current = isTerminalActive;
    if (!outputActive) {
      registration?.pause();
      return;
    }
    if (!wasActive && isTerminalActive) {
      requestFitRef.current?.();
    }
    void resumeSshOutputRef.current();
  }, [isTerminalActive, outputActive]);

  /* ── Apply theme on settings change ── */

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleSettingsUpdate = () => {
      applyTerminalTheme();
      requestFitRef.current?.();
      const term = termRef.current;
      if (term && !isDisposed.current) {
        try {
          term.options.scrollOnUserInput =
            sshTerminalConfigRef.current?.scrollOnKeystroke ?? true;
        } catch {
          /* ignore */
        }
      }
    };
    window.addEventListener("settings-updated", handleSettingsUpdate);
    return () =>
      window.removeEventListener("settings-updated", handleSettingsUpdate);
  }, [applyTerminalTheme]);

  /* ── Simple actions ── */

  const safeFit = useCallback(() => {
    // Explicit fullscreen focus restoration follows the same owned measured
    // fit immediately; observer/font events still coalesce on animation frames.
    fitNowRef.current?.();
  }, []);

  const reflowFullscreenTerminal = useCallback(() => {
    const terminal = termRef.current;
    setTimeout(() => {
      if (
        isDisposed.current ||
        termRef.current !== terminal ||
        !terminalActiveRef.current
      )
        return;
      safeFit();
      // An open prompt keeps the keyboard until it is answered.
      if (!runPromptAbortRef.current) termRef.current?.focus();
    }, 60);
  }, [safeFit]);

  const { isFullscreen, toggleFullscreen } = useSessionFullscreen(session.id, {
    onEnter: reflowFullscreenTerminal,
    onExit: reflowFullscreenTerminal,
  });

  const handleReconnect = useCallback(async () => {
    if (!isSsh || statusRef.current === "reconnecting") return;
    clearReconnectTimer();
    autoReconnectEligibleRef.current = false;
    autoReconnectAttemptRef.current = 0;
    disconnectIntentRef.current = "replace";
    sshInitGenRef.current++;
    setStatusState("reconnecting");
    setError("Reconnecting SSH session");
    const currentSession = {
      ...sessionRef.current,
      reattachOnly: false,
      status: "reconnecting" as const,
      errorMessage: undefined,
    };
    sessionRef.current = currentSession;
    dispatch({ type: "UPDATE_SESSION", payload: currentSession });
    if (!(await disconnectCurrentSsh(true, true))) return;
    if (disconnectIntentRef.current !== "replace" || isDisposed.current) return;
    disconnectIntentRef.current = "none";
    await initSsh(true, "reconnect");
    setTimeout(() => safeFit(), 80);
  }, [
    clearReconnectTimer,
    disconnectCurrentSsh,
    dispatch,
    initSsh,
    isSsh,
    safeFit,
    setStatusState,
  ]);

  // Tab context-menu "Reconnect" for a live SSH tab: reconnect in place so
  // the xterm buffer survives instead of closing and reopening the tab.
  useEffect(() => {
    if (!isSsh) return;
    const onReconnectRequest = (event: Event) => {
      const detail = (event as CustomEvent<SshSessionReconnectDetail>).detail;
      if (!detail || detail.sessionId !== sessionRef.current.id) return;
      detail.handled = true;
      void handleReconnect();
    };
    window.addEventListener(SSH_SESSION_RECONNECT_EVENT, onReconnectRequest);
    return () =>
      window.removeEventListener(
        SSH_SESSION_RECONNECT_EVENT,
        onReconnectRequest,
      );
  }, [handleReconnect, isSsh]);

  const clearTerminal = useCallback(() => {
    if (!termRef.current || !canRender()) return;
    try {
      termRef.current.clear();
    } catch {
      /* ignore */
    }
  }, [canRender]);

  const copySelection = useCallback(async () => {
    try {
      const selection = termRef.current?.getSelection();
      if (!selection) {
        toastRef.current.info("Select terminal text to copy first", 3000);
        return false;
      }
      if (!navigator.clipboard?.writeText) {
        toastRef.current.error("Clipboard access is unavailable", 3000);
        return false;
      }
      await navigator.clipboard.writeText(selection);
      toastRef.current.success("Copied to clipboard", 2000);
      return true;
    } catch {
      toastRef.current.error("Failed to copy to clipboard", 3000);
      return false;
    }
  }, []);

  const shareSelectionWithMcp = useCallback(async () => {
    const terminal = termRef.current;
    const owner = sessionRef.current.id;
    const data = terminal?.getSelection();
    if (!data?.trim()) {
      toastRef.current.info("Select terminal text to share first");
      return;
    }
    const limit = 32 * 1024;
    if (data.length > limit || new TextEncoder().encode(data).length > limit) {
      toastRef.current.error("Select up to 32 KiB of terminal text");
      return;
    }
    try {
      const { confirmed } = await askRunPrompt({
        title: "Share terminal selection with MCP?",
        message:
          "Review the selection for sensitive information. The one-time code expires after 60 seconds.",
        tone: "warning",
        confirmLabel: "Share selection",
        defaultAction: "cancel",
        preview: { label: "Selected terminal text", text: data },
      });
      if (
        !confirmed ||
        termRef.current !== terminal ||
        sessionRef.current.id !== owner
      )
        return;
      const code = await invoke<string>("mcp_share_terminal_selection", {
        data,
      });
      const copied = await copySecretToClipboard(code, "secret");
      if (copied.ok) {
        toastRef.current.success(
          "One-time terminal share code copied. Give it to the intended MCP client.",
        );
      } else {
        await message(`Give this code to the intended MCP client: ${code}`, {
          title: "Terminal selection share code",
        });
      }
    } catch (error) {
      toastRef.current.error(
        typeof error === "string"
          ? error
          : "Could not share the terminal selection with MCP.",
      );
    }
  }, [askRunPrompt]);

  const sendCancel = useCallback(async () => {
    replayAbortRef.current?.abort();
    if (!isSsh || !sshSessionId.current || !isSshReady.current) return;
    try {
      await invoke("send_ssh_input", {
        sessionId: sshSessionId.current,
        data: "\x03",
      });
    } catch (err) {
      console.error("Failed to send Ctrl+C:", err);
    }
  }, [isSsh]);

  /* ── Recording handlers ── */

  const handleStartRecording = useCallback(async () => {
    if (!sshSessionId.current) return;
    const fit = fitRef.current;
    const cols = fit ? (fit.proposeDimensions()?.cols ?? 80) : 80;
    const rows = fit ? (fit.proposeDimensions()?.rows ?? 24) : 24;
    try {
      await terminalRecorder.startRecording(
        sshSessionId.current,
        settings.recording?.recordInput ?? false,
        cols,
        rows,
      );
    } catch (err) {
      console.error("Failed to start recording:", err);
    }
  }, [terminalRecorder, settings]);

  const handleStopRecording = useCallback(async () => {
    if (!sshSessionId.current) return;
    const recording = await terminalRecorder.stopRecording(
      sshSessionId.current,
    );
    if (recording) {
      const name = `${session.hostname} - ${new Date().toLocaleString()}`;
      const saved: SavedRecording = {
        id: crypto.randomUUID(),
        name,
        recording,
        savedAt: new Date().toISOString(),
        connectionId: session.connectionId,
      };
      await macroService.saveRecording(saved);
    }
  }, [terminalRecorder, session.hostname, session.connectionId]);

  /* ── Macro handlers ── */

  const handleStartMacroRecording = useCallback(() => {
    try {
      captureQuickActionSession();
      recordedMacroSaveRef.current = captureMacroSave();
      macroRecorder.startRecording();
    } catch {
      toastRef.current.error(
        "The SSH session or app-wide macro library is unavailable. Check session access and reload the library before recording.",
      );
    }
  }, [macroRecorder, captureMacroSave, captureQuickActionSession]);

  const handleStopMacroRecording = useCallback(async () => {
    const save = recordedMacroSaveRef.current;
    recordedMacroSaveRef.current = null;
    const steps = macroRecorder.stopRecording();
    if (steps.length > 0) {
      const macro: TerminalMacro = {
        id: crypto.randomUUID(),
        name: `Macro - ${new Date().toLocaleString()}`,
        steps,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      try {
        if (!save) throw new Error("App-wide recording library unavailable");
        await save(macro);
      } catch {
        toastRef.current.error(
          "The macro could not be saved to the app-wide library. Recorded steps remain in this terminal.",
        );
      }
    }
  }, [macroRecorder]);

  const handleReplayMacro = useCallback(
    async (
      macro: TerminalMacro,
      assertReviewed?: () => Promise<void>,
      origin?: SshRunOrigin,
    ) => {
      if (
        !sshSessionId.current ||
        replayAbortRef.current ||
        macroReplayBusyRef.current
      )
        return;
      // Held from here until the replay has started (or nothing will be):
      // with a trusted macro no prompt stands between two triggers.
      macroReplayBusyRef.current = true;
      let assertCurrent: () => void;
      let assertLibrary: () => Promise<void>;
      let reviewed: TerminalMacro;
      let controller: AbortController;
      try {
        try {
          assertCurrent = captureQuickActionSession();
        } catch {
          toastRef.current.error(
            "Connect and authenticate this SSH session before replaying a macro.",
          );
          return;
        }
        reviewed = structuredClone(macro);
        try {
          assertLibrary = assertReviewed ?? reviewMacro(reviewed);
          if (settingsRef.current.macros?.confirmBeforeReplay !== false) {
            // The macro list paints above every dialog: close it before asking.
            setShowMacroList(false);
            if (
              !(await confirmSshRun({ kind: "macro", macro: reviewed, origin }))
            )
              return;
          }
          assertCurrent();
          await assertLibrary();
          assertCurrent();
        } catch {
          toastRef.current.error(
            "The SSH session changed while reviewing this macro. Nothing was replayed.",
          );
          return;
        }
        setShowMacroList(false);
        setReplayingMacro(true);
        controller = new AbortController();
        replayAbortRef.current = controller;
      } finally {
        macroReplayBusyRef.current = false;
      }
      const activitySession = sessionRef.current;
      const activityContext = activitySession.ownerDatabaseId
        ? {
            sessionId: activitySession.id,
            connectionId: activitySession.connectionId,
            databaseId: activitySession.ownerDatabaseId,
          }
        : undefined;
      const activityStart = performance.now();
      recordSessionActivity(activityContext, "ssh_macro", "started");
      try {
        await macroService.replayMacro(
          sshSessionId.current,
          reviewed,
          () => {
            assertCurrent();
            return assertLibrary().then(assertCurrent);
          },
          controller.signal,
        );
        recordSessionActivity(
          activityContext,
          "ssh_macro",
          controller.signal.aborted ? "failed" : "completed",
          { durationMs: performance.now() - activityStart },
        );
      } catch {
        recordSessionActivity(activityContext, "ssh_macro", "failed", {
          durationMs: performance.now() - activityStart,
        });
        if (!controller.signal.aborted)
          toastRef.current.error(
            "Macro replay stopped because the SSH session changed or a step failed.",
          );
      } finally {
        setReplayingMacro(false);
        replayAbortRef.current = null;
      }
    },
    [captureQuickActionSession, confirmSshRun, reviewMacro],
  );

  const handleStopReplay = useCallback(() => {
    replayAbortRef.current?.abort();
  }, []);

  /* ── Trusted scripts: what the rows show ── */

  // The marks are a hint before the click; every run still consults the record.
  const [trustBinding, setTrustBinding] =
    useState<ScriptTrustConnectionBinding | null>(null);
  const databaseAvailability = connectionContext.databaseAvailability;
  const getCurrentConnections = connectionContext.getCurrentConnections;
  useEffect(() => {
    let current = true;
    void resolveAuthenticatedTrustBinding().then((binding) => {
      if (current)
        setTrustBinding((previous) =>
          sameTrustBinding(previous, binding) ? previous : binding,
        );
    });
    return () => {
      current = false;
    };
  }, [
    state.connections,
    databaseAvailability,
    getCurrentConnections,
    session.connectionId,
    session.protocol,
    session.hostname,
    session.ownerDatabaseId,
    status,
    session.backendSessionId,
    resolveAuthenticatedTrustBinding,
  ]);

  const trustSubjects = useMemo<ScriptTrustMarkSubject[]>(
    () => [
      ...scripts.map((script) => ({
        kind: "ssh-script" as const,
        library: APP_LIBRARY,
        subjectId: script.id,
        content: sshScriptRunContent(
          script.language,
          sshScriptCommand(script.script),
        ),
      })),
      ...savedMacros.map((macro) => ({
        kind: "ssh-macro" as const,
        library: APP_LIBRARY,
        subjectId: macro.id,
        content: sshMacroRunContent(macro.steps),
      })),
    ],
    [scripts, savedMacros],
  );
  const trustMarks = useScriptTrustMarks(trustSubjects, trustBinding);
  const scriptMarks = useMemo(() => {
    const marks = new Map<string, ScriptTrustScope>();
    for (const script of scripts) {
      const scope = trustMarks.get(
        scriptTrustSubjectKey({
          kind: "ssh-script",
          library: APP_LIBRARY,
          subjectId: script.id,
        }),
      );
      if (scope) marks.set(script.id, scope);
    }
    return marks as ReadonlyMap<string, ScriptTrustScope>;
  }, [scripts, trustMarks]);
  const macroMarks = useMemo(() => {
    const marks = new Map<string, ScriptTrustScope>();
    for (const macro of savedMacros) {
      const scope = trustMarks.get(
        scriptTrustSubjectKey({
          kind: "ssh-macro",
          library: APP_LIBRARY,
          subjectId: macro.id,
        }),
      );
      if (scope) marks.set(macro.id, scope);
    }
    return marks as ReadonlyMap<string, ScriptTrustScope>;
  }, [savedMacros, trustMarks]);
  const revokeTrust = useCallback(
    async (
      subject: ScriptTrustSubjectRef,
    ): Promise<ScriptTrustRevokeResult> => {
      const everywhere = await revokeScriptTrust({
        ...subject,
        scope: "everywhere",
      });
      if (!everywhere.ok || !trustBinding) return everywhere;
      const here = await revokeScriptTrust({
        ...subject,
        scope: "connection",
        connection: {
          databaseId: trustBinding.databaseId,
          connectionId: trustBinding.connectionId,
        },
      });
      return here.ok
        ? { ok: true, removed: everywhere.removed + here.removed }
        : here;
    },
    [trustBinding],
  );
  const scriptTrust = useMemo<WebTerminalScriptTrust>(
    () => ({
      binding: trustBinding,
      scriptMarks,
      macroMarks,
      revoke: revokeTrust,
    }),
    [trustBinding, scriptMarks, macroMarks, revokeTrust],
  );

  /* ── TOTP ── */

  const quickActions = useSshQuickActions({
    session,
    ready: status === "connected",
    active: isTerminalActive,
    captureSession: captureQuickActionSession,
    runScript,
    replayMacro: handleReplayMacro,
  });

  const totpConfigs =
    connection?.credentialSource?.kind === "vault"
      ? []
      : (connection?.totpConfigs ?? []);

  const handleUpdateTotpConfigs = useCallback(
    (configs: TOTPConfig[]) => {
      // Also fence a retained local-editor callback after the source switches.
      if (
        !connection ||
        connectionRef.current !== connection ||
        connectionRef.current.credentialSource?.kind === "vault"
      )
        return;
      dispatch({
        type: "UPDATE_CONNECTION",
        payload: { ...connection, totpConfigs: configs },
      });
    },
    [connection, dispatch],
  );

  /* ── Computed ── */

  const statusToneClass = useMemo(() => {
    switch (status) {
      case "connected":
        return "app-badge--success";
      case "connecting":
      case "reconnecting":
        return "app-badge--warning";
      case "error":
        return "app-badge--error";
      default:
        return "app-badge--neutral";
    }
  }, [status]);

  const formatDuration = (ms: number) => {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  };

  return {
    scriptTrust,
    /* context */
    session,
    connection: connection
      ? withoutConnectionLocalCredentials(connection)
      : connection,
    settings,
    isSsh,
    sshTerminalConfig,
    sshConnectionConfig,
    /* refs */
    containerRef,
    keyPopupRef,
    totpBtnRef,
    macroListRef,
    /* status */
    status,
    error,
    sshFailure,
    isFullscreen,
    statusToneClass,
    quickActions,
    /* script selector */
    showScriptSelector,
    setShowScriptSelector,
    scriptSearchQuery,
    setScriptSearchQuery,
    scriptCategoryFilter,
    setScriptCategoryFilter,
    scriptLanguageFilter,
    setScriptLanguageFilter,
    scriptOsTagFilter,
    setScriptOsTagFilter,
    uniqueCategories,
    uniqueLanguages,
    uniqueOsTags,
    scriptsByCategory,
    closeScriptSelector,
    runScript,
    /* SSH trust */
    showKeyPopup,
    setShowKeyPopup,
    hostKeyIdentity,
    sshTrustPrompt,
    setSshTrustPrompt,
    sshTrustResolveRef,
    /* ProxyCommand import-confirmation gate */
    proxyCommandPrompt,
    setProxyCommandPrompt,
    proxyCommandResolveRef,
    /* TOTP */
    showTotpPanel,
    captureCredentialTarget,
    setShowTotpPanel,
    totpConfigs,
    vaultTotp,
    handleUpdateTotpConfigs,
    /* recording */
    terminalRecorder,
    macroRecorder,
    handleStartRecording,
    handleStopRecording,
    handleStartMacroRecording,
    handleStopMacroRecording,
    /* macros */
    showMacroList,
    setShowMacroList,
    savedMacros,
    terminalLibrary,
    replayingMacro,
    handleReplayMacro,
    handleStopReplay,
    /* actions */
    copySelection,
    shareSelectionWithMcp:
      settings.mcpServer &&
      mcpToolExposed(settings.mcpServer, "terminal_retrieve_shared_selection")
        ? shareSelectionWithMcp
        : undefined,
    pasteFromClipboard,
    sendCancel,
    disconnectSsh,
    handleReconnect,
    transportRetry,
    clearTerminal,
    toggleFullscreen,
    /* helpers */
    formatDuration,
    /* command history */
    commandHistory,
  };
}

export type WebTerminalMgr = ReturnType<typeof useWebTerminal>;
