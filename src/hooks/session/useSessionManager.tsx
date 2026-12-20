import { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { getDocumentDraft } from "../../utils/documents/documentDrafts";
import { getCredentialVaultDraft } from "../../utils/security/credentialVaultDrafts";
import { invoke } from "@tauri-apps/api/core";
import { useConnections } from "../../contexts/useConnections";
import { DatabaseManager } from "../../utils/connection/databaseManager";
import { connectionEndpointHost } from "../../utils/connection/connectionEndpointHost";
import {
  getVaultRuntimeUnsupportedMessage,
  resolveRuntimeVaultCredential,
  runtimeCredentialTargetKey,
  withoutConnectionLocalCredentials,
} from "../../utils/security/runtimeCredentialVault";
import {
  Connection,
  ConnectionSession,
  isIntegrationConnectionProtocol,
} from "../../types/connection/connection";
import { isToolProtocol } from "../../components/app/toolSession";
import { isWinmgmtProtocol } from "../../components/windows/WindowsToolPanel.helpers";
import {
  hasNoLiveTransport,
  isRealConnectionSession,
} from "../../utils/session/sessionClassification";
import { SettingsManager } from "../../utils/settings/settingsManager";
import { StatusChecker } from "../../utils/connection/statusChecker";
import { ScriptEngine } from "../../utils/recording/scriptEngine";
import { raceWithTimeout } from "../../utils/core/raceWithTimeout";
import { generateId } from "../../utils/core/id";
import {
  getDirectSessionUnavailableMessage,
  usesLegacyGenericTimer,
} from "../../utils/session/protocolAvailability";
import {
  registerQuickConnectConnection,
  releaseRuntimeConnection,
  resolveRuntimeConnection,
} from "../../utils/session/runtimeConnectionRegistry";
import {
  createQuickConnectConnection,
  type QuickConnectConnectionInput,
} from "../../utils/session/quickConnectConnection";
import { ConfirmDialog } from "../../components/ui/dialogs/ConfirmDialog";
import { recordRdpSessionHistory } from "../../utils/rdp/rdpSessionHistory";
import {
  resolveConnectionRetryAttempts,
  resolveConnectionRetryDelay,
  resolveConnectionWarnOnClose,
} from "../../utils/behavior/legacyBehavior";
import { sanitizeBehaviorText } from "../../utils/behavior/template";
import { BehaviorWindowActionRuntime } from "../../utils/behavior/windowActions";
import {
  cleanupSessionVpnBackend,
  findAssociatedVpnSessions,
  sessionVpnBackendIds,
  sessionVpnLeaseOwnerIds,
} from "../../utils/network/sessionVpnLeaseCleanup";
import {
  useSessionLifecycleEvents,
  type SessionLifecycleNotification,
  type SessionReconnectRequest,
} from "./useSessionLifecycleEvents";
import type { PersistedConnectionSession } from "../../utils/session/sessionPersistence";
import { mysqlApi } from "../../utils/services/mysqlService";
import {
  hasSessionVpnCleanupQuarantine,
  VPN_CLEANUP_QUARANTINE_ERROR,
} from "../../utils/session/sessionLifecycle";
import {
  reconnectIntegrationSession,
  releaseIntegrationSession,
  type IntegrationSessionStateEvent,
} from "../integrations/IntegrationSessionLifecycle";
import {
  DEFAULT_RDP_SESSION_CLOSE_POLICY,
  DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
  formatSessionCloseLabel,
  RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS,
  type SessionCloseState,
  type SessionCloseStateById,
} from "../../utils/session/sessionClose";
import { recordForcedSessionCleanupEvidence } from "../../utils/session/forcedSessionCleanupLedger";
import { disconnectSynologySession } from "../../utils/session/synologySessionLifecycle";
import { isSynologyFileConnection } from "../../types/protocols/synology";
import { useNewToolTabFocus } from "./useNewToolTabFocus";
import { useWorkspaceSnapshot } from "./useWorkspaceSnapshot";
import {
  connectionAdmission,
  MEMORY_UNAVAILABLE,
} from "../../utils/session/connectionAdmission";

export function usesGenericSessionTimer(protocol: string): boolean {
  return usesLegacyGenericTimer(protocol);
}

export function getUnsupportedDirectSessionMessage(
  protocol: string,
): string | null {
  return getDirectSessionUnavailableMessage(protocol);
}

const SINGLETON_INTEGRATION_PROTOCOL_LABELS: Readonly<Record<string, string>> =
  {
    "integration:exchange": "Exchange",
    "integration:gdrive": "Google Drive",
    "integration:lxd": "LXD / Incus",
    "integration:proxmox": "Proxmox VE",
    "integration:vmware": "VMware vSphere",
    "integration:vmwareDesktop": "VMware Desktop",
  };

export function isSingletonIntegrationProtocol(protocol: string): boolean {
  return protocol in SINGLETON_INTEGRATION_PROTOCOL_LABELS;
}

function ownsSingletonIntegrationBackend(session: ConnectionSession): boolean {
  return (
    session.status === "connecting" ||
    session.status === "connected" ||
    session.status === "error" ||
    session.status === "reconnecting"
  );
}

function findSingletonIntegrationConflict(
  sessions: ConnectionSession[],
  protocol: string,
  sessionId?: string,
): ConnectionSession | undefined {
  if (!isSingletonIntegrationProtocol(protocol)) return undefined;
  return sessions.find(
    (candidate) =>
      candidate.id !== sessionId &&
      candidate.protocol === protocol &&
      ownsSingletonIntegrationBackend(candidate),
  );
}

function singletonIntegrationConflictMessage(
  protocol: string,
  action: "open" | "reconnect",
): string {
  const label =
    SINGLETON_INTEGRATION_PROTOCOL_LABELS[protocol] ?? "This integration";
  return `${label} uses one process-wide native session at a time. Disconnect or close the active ${label} session before you ${action} a different saved instance.`;
}

type SessionDialogRequest = {
  id: number;
  message: string;
  showCancel: boolean;
  resolve: (value: boolean) => void;
  title?: string;
  confirmText?: string;
  /** Optional third choice, shown between Cancel and the confirm button. */
  secondary?: { label: string; onSelect: () => void };
};

/**
 * How a close attempt treats its own confirmation prompt. `skip`: a bulk
 * prompt already approved it. `force`: the user asked to be asked about each
 * tab, so prompt even when the close-warning settings are off.
 */
type SessionCloseConfirmMode = "skip" | "force";

/** Names listed in the bulk close prompt before it says "and N more". */
const BULK_CLOSE_LISTED_NAMES = 8;

type GenericCompletionTimer = {
  completionTimer: ReturnType<typeof setTimeout>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  resolve: (completed: boolean) => void;
};

type SessionCloseWaitOutcome =
  | { readonly kind: "settled"; readonly value: boolean }
  | { readonly kind: "timed-out" }
  | { readonly kind: "forced" };

type SessionCloseActorSnapshot = Readonly<{
  sessionId: string;
  connectionId: string;
  protocol: string;
  hostname: string;
  startTime: string;
  backendSessionId?: string;
  shellId?: string;
  lifecycleRevision?: number;
  lifecycleActorGeneration?: number;
  lifecycleWriterId?: string;
  lifecycleActorReservationId?: number;
}>;

type SessionCloseAttempt = {
  readonly sessionId: string;
  readonly attemptId: number;
  readonly startedAt: number;
  readonly originalActor?: SessionCloseActorSnapshot;
  readonly waiters: Set<(outcome: SessionCloseWaitOutcome) => void>;
  readonly stateWaiters: Set<() => void>;
  resultPromise: Promise<boolean>;
  resolveResult: (value: boolean) => void;
  cleanupPromise?: Promise<boolean>;
  cleanupSettled: boolean;
  retainFailedCleanup?: boolean;
  forceAvailable?: boolean;
  autoForceCloseAt?: number;
  forceCloseTimer?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  forced: boolean;
  /** A global lock may retire this cleanup when storage is unlocked again. */
  isCurrent?: () => boolean;
  confirmMode?: SessionCloseConfirmMode;
};

const sessionStartTimeIdentity = (session: ConnectionSession): string =>
  session.startTime instanceof Date
    ? session.startTime.toISOString()
    : String(session.startTime);

const captureSessionCloseActor = (
  session: ConnectionSession | undefined,
): SessionCloseActorSnapshot | undefined =>
  session
    ? Object.freeze({
        sessionId: session.id,
        connectionId: session.connectionId,
        protocol: session.protocol,
        hostname: session.hostname,
        startTime: sessionStartTimeIdentity(session),
        backendSessionId: session.backendSessionId,
        shellId: session.shellId,
        lifecycleRevision: session.lifecycleRevision,
        lifecycleActorGeneration: session.lifecycleActorGeneration,
        lifecycleWriterId: session.lifecycleWriterId,
        lifecycleActorReservationId: session.lifecycleActorReservationId,
      })
    : undefined;

const isSameSessionCloseActor = (
  original: SessionCloseActorSnapshot | undefined,
  current: ConnectionSession,
): boolean =>
  Boolean(
    original &&
    original.sessionId === current.id &&
    original.connectionId === current.connectionId &&
    original.protocol === current.protocol &&
    original.hostname === current.hostname &&
    original.startTime === sessionStartTimeIdentity(current) &&
    (original.backendSessionId === current.backendSessionId ||
      (original.protocol === "rdp" &&
        original.lifecycleActorGeneration !== undefined &&
        !current.backendSessionId &&
        (current.status === "disconnected" || current.status === "error"))) &&
    original.shellId === current.shellId &&
    (original.lifecycleRevision === current.lifecycleRevision ||
      (original.protocol === "rdp" &&
        original.lifecycleActorGeneration !== undefined &&
        (current.lifecycleRevision ?? 0) >=
          (original.lifecycleRevision ?? 0))) &&
    original.lifecycleActorGeneration === current.lifecycleActorGeneration &&
    original.lifecycleWriterId === current.lifecycleWriterId &&
    original.lifecycleActorReservationId ===
      current.lifecycleActorReservationId,
  );

/**
 * The direct handle is cleared only after the RDP actor has ended. A
 * `disconnected` row can still carry backend-closed VPN bindings while owner
 * release settles, so actor termination and completed cleanup are distinct.
 * Viewer-detached rows retain their direct backend handle and are not terminal.
 */
const isTerminalRdpActor = (session: ConnectionSession): boolean =>
  session.protocol === "rdp" &&
  session.status === "disconnected" &&
  !session.backendSessionId;

const isCleanlyEndedRdpSession = (session: ConnectionSession): boolean =>
  isTerminalRdpActor(session) &&
  sessionVpnBackendIds(session, "rdp").length === 0 &&
  sessionVpnLeaseOwnerIds(session).length === 0 &&
  !hasSessionVpnCleanupQuarantine(session);

/**
 * Legacy owner arrays can outlive the exact backend binding introduced later.
 * They are cleanup evidence, but without a binding they do not prove which
 * native actor may be closed or which route may be released safely.
 */
const sessionVpnUncorrelatedOwnerIds = (
  session: ConnectionSession,
): string[] => {
  const boundOwnerIds = new Set([
    ...(session.vpnLeaseBindings ?? []).map((binding) => binding.ownerId),
    ...(session.vpnLeaseCleanupQuarantine?.proofs ?? [])
      .filter((proof) => proof.kind === "binding")
      .map((proof) => proof.ownerId),
  ]);
  return sessionVpnLeaseOwnerIds(session).filter(
    (ownerId) => !boundOwnerIds.has(ownerId),
  );
};

/**
 * Manages connection sessions and exposes helpers for session workflows.
 *
 * @returns Collection of session management utilities and state.
 */
export const useSessionManager = () => {
  const { t } = useTranslation();
  const { state, dispatch, credentialVault, databaseAvailability } =
    useConnections();
  const databaseAvailabilityRef = useRef(databaseAvailability);
  databaseAvailabilityRef.current = databaseAvailability;
  const credentialVaultRef = useRef(credentialVault);
  credentialVaultRef.current = credentialVault;

  const settingsManager = SettingsManager.getInstance();
  const admissionOwner = useRef(Symbol("session-manager-admission"));
  const admissionEpoch = useRef(0);
  useEffect(() => {
    const owner = admissionOwner.current;
    if (settingsManager.getSettings().connectionAdmissionMode === "automatic")
      void connectionAdmission.warm();
    return () => {
      admissionEpoch.current += 1;
      connectionAdmission.releaseOwner(owner);
    };
  }, [settingsManager]);
  useEffect(() => {
    connectionAdmission.reconcile(admissionOwner.current, state.sessions);
  }, [state.sessions]);
  const statusChecker = StatusChecker.getInstance();
  const scriptEngine = ScriptEngine.getInstance();

  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  useNewToolTabFocus(state.sessions, setActiveSessionId, () =>
    settingsManager.getSettings(),
  );
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  // Durable (non-secret) workspace snapshot for reload/crash recovery.
  useWorkspaceSnapshot({
    sessions: state.sessions,
    activeSessionId,
    getLayout: () => {
      const layout = settingsManager.getSettings().tabLayoutState;
      return layout ? { ...layout } : undefined;
    },
  });
  // Keep a ref to the latest state so timer callbacks can read current sessions
  const stateRef = useRef(state);
  stateRef.current = state;
  // Reconnect timers are independent, while generic connection-completion
  // timers are owned by their session so close/replacement can cancel them.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const genericCompletionTimersRef = useRef(
    new Map<string, GenericCompletionTimer>(),
  );
  const endingSessionIdsRef = useRef(new Set<string>());
  const closeAttemptsRef = useRef(new Map<string, SessionCloseAttempt>());
  const nextCloseAttemptIdRef = useRef(0);
  const [sessionCloseStates, setSessionCloseStates] =
    useState<SessionCloseStateById>({});
  const isUnmountedRef = useRef(false);
  const forceCloseDeadlineRef = useRef<(attempt: SessionCloseAttempt) => void>(
    () => {},
  );
  const settleTerminalCloseRef = useRef<(attempt: SessionCloseAttempt) => void>(
    () => {},
  );
  const pendingReconnectsRef = useRef(new Set<string>());
  const reconnectsInFlightRef = useRef(new Set<string>());
  const permissionRequestRef = useRef<Promise<NotificationPermission> | null>(
    null,
  );
  const handleSessionCloseRef = useRef<
    (
      sessionId: string,
      authoritativeSession?: ConnectionSession,
    ) => Promise<boolean>
  >(async () => false);
  const dialogQueueRef = useRef<SessionDialogRequest[]>([]);
  const nextDialogIdRef = useRef(0);
  const dialogStateRef = useRef<SessionDialogRequest | null>(null);
  const [dialogState, setDialogState] = useState<SessionDialogRequest | null>(
    null,
  );

  // Dialog helper used by confirm/alert wrappers
  const showDialog = (
    message: string,
    showCancel: boolean,
    extras?: (
      resolve: (value: boolean) => void,
    ) => Pick<SessionDialogRequest, "title" | "confirmText" | "secondary">,
  ) => {
    if (isUnmountedRef.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const request: SessionDialogRequest = {
        id: nextDialogIdRef.current++,
        message,
        showCancel,
        resolve,
        ...extras?.(resolve),
      };
      if (dialogStateRef.current) {
        dialogQueueRef.current.push(request);
        return;
      }
      dialogStateRef.current = request;
      setDialogState(request);
    });
  };

  const settleDialog = (value: boolean) => {
    const request = dialogStateRef.current;
    if (!request) return;

    const next = dialogQueueRef.current.shift() ?? null;
    dialogStateRef.current = next;
    setDialogState(next);
    request.resolve(value);
  };

  /** Settle the visible dialog through its secondary (third) choice. */
  const settleDialogSecondary = () => {
    const request = dialogStateRef.current;
    if (!request?.secondary) return;

    const next = dialogQueueRef.current.shift() ?? null;
    dialogStateRef.current = next;
    setDialogState(next);
    request.secondary.onSelect();
    // Release the queue promise too; the secondary choice already answered.
    request.resolve(false);
  };

  /** One prompt for a bulk close: close everything, ask per tab, or cancel. */
  const showBulkCloseDialog = (
    sessions: ConnectionSession[],
  ): Promise<"all" | "each" | "cancel"> => {
    let choseEach = false;
    const listed = sessions
      .slice(0, BULK_CLOSE_LISTED_NAMES)
      .map((session) => `• ${formatSessionCloseLabel(session)}`);
    const remaining = sessions.length - listed.length;
    if (remaining > 0) listed.push(`…and ${remaining} more`);
    const message = [`Close all ${sessions.length} tabs?`, "", ...listed].join(
      "\n",
    );
    return showDialog(message, true, () => ({
      title: "Close tabs",
      confirmText: "Close all",
      secondary: {
        label: "Ask one by one",
        onSelect: () => {
          choseEach = true;
        },
      },
    })).then((confirmed) =>
      choseEach ? "each" : confirmed ? "all" : "cancel",
    );
  };

  // Convenient wrappers around showDialog
  const showConfirm = (message: string) => showDialog(message, true);
  const showAlert = (message: string) => showDialog(message, false);

  // Register a timeout and track it for cleanup
  const startTimer = (fn: () => void, delay: number) => {
    const id = setTimeout(fn, delay);
    timers.current.push(id);
    return id;
  };

  const cancelGenericCompletionTimer = (
    sessionId: string,
    expected?: GenericCompletionTimer,
    settlePending = true,
  ) => {
    const entry = genericCompletionTimersRef.current.get(sessionId);
    if (!entry || (expected && entry !== expected)) return;

    genericCompletionTimersRef.current.delete(sessionId);
    clearTimeout(entry.completionTimer);
    if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    if (settlePending) entry.resolve(false);
  };

  const markSessionEnding = (sessionId: string) => {
    endingSessionIdsRef.current.add(sessionId);
    cancelGenericCompletionTimer(sessionId);
  };

  const moveSelectionAfterSessionClose = (sessionId: string) => {
    if (activeSessionIdRef.current !== sessionId) return;
    const nextSession = stateRef.current.sessions.find(
      (candidate) =>
        candidate.id !== sessionId && !candidate.layout?.isDetached,
    );
    activeSessionIdRef.current = nextSession?.id;
    setActiveSessionId(nextSession?.id);
  };

  const releaseUnusedConnectionResources = (session: ConnectionSession) => {
    // These resources are keyed by saved/runtime connection, not tab. A peer
    // may still need status monitoring or its temporary connection definition.
    const hasPeer = stateRef.current.sessions.some(
      (candidate) =>
        candidate.id !== session.id &&
        candidate.connectionId === session.connectionId &&
        !isToolProtocol(candidate.protocol) &&
        !isWinmgmtProtocol(candidate.protocol),
    );
    if (hasPeer) return;
    releaseRuntimeConnection(session.connectionId);
    statusChecker.stopChecking(session.connectionId);
  };

  /**
   * Remove an RDP tab whose backend already emitted its terminal disconnect
   * and completed VPN cleanup. This is also re-checked after an in-flight
   * detach call, because the backend can end while the user is closing it.
   */
  const removeCleanlyEndedRdpSession = (
    sessionId: string,
    attempt: SessionCloseAttempt,
  ): boolean => {
    const endedSession = stateRef.current.sessions.find(
      (candidate) => candidate.id === sessionId,
    );
    if (
      !endedSession ||
      !isCleanlyEndedRdpSession(endedSession) ||
      !isCurrentCloseAttempt(attempt)
    ) {
      return false;
    }

    markSessionEnding(sessionId);
    lifecycle.beginEnding(sessionId);

    const connection = resolveRuntimeConnection(
      stateRef.current.connections,
      endedSession.connectionId,
    );
    const now = new Date();
    const durationSecs = endedSession.startTime
      ? Math.round(
          (now.getTime() - new Date(endedSession.startTime).getTime()) / 1000,
        )
      : 0;
    recordRdpSessionHistory({
      connectionId: endedSession.connectionId || "",
      connectionName:
        endedSession.name || connection?.name || endedSession.hostname,
      hostname: endedSession.hostname,
      port: connection?.port || 3389,
      username: connection?.username || "",
      lastConnected: endedSession.startTime
        ? new Date(endedSession.startTime).toISOString()
        : now.toISOString(),
      disconnectedAt: now.toISOString(),
      duration: durationSecs,
      desktopWidth: 0,
      desktopHeight: 0,
    });

    connectionAdmission.releaseSession(sessionId);
    dispatch({ type: "REMOVE_SESSION", payload: sessionId });
    releaseUnusedConnectionResources(endedSession);
    if (connection) {
      settingsManager.logAction(
        "info",
        "Session closed",
        connection.id,
        `Session "${endedSession.name}" closed`,
      );
      void lifecycle
        .emitEnded(endedSession, connection, { reason: "user" })
        .catch((error) =>
          console.error("Failed to emit ended session lifecycle:", error),
        );
    }
    moveSelectionAfterSessionClose(sessionId);
    return true;
  };

  const waitForSessionStateChange = (
    attempt: SessionCloseAttempt,
    observedSession: ConnectionSession,
    timeoutMs: number,
  ): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        attempt.stateWaiters.delete(finish);
        resolve();
      };
      const timeout = setTimeout(finish, timeoutMs);
      attempt.stateWaiters.add(finish);
      const latest = stateRef.current.sessions.find(
        (candidate) => candidate.id === attempt.sessionId,
      );
      if (latest !== observedSession) finish();
    });

  /**
   * A native detach can finish concurrently with terminal VPN cleanup. Keep
   * the original close attempt pending until that authoritative cleanup either
   * settles cleanly (remove once) or publishes a fail-closed error row.
   */
  const waitForTerminalRdpSettlement = async (
    sessionId: string,
    attempt: SessionCloseAttempt,
  ): Promise<boolean> => {
    const deadline = Date.now() + DEFAULT_SESSION_CLOSE_TIMEOUT_MS * 2;
    while (isCurrentCloseAttempt(attempt)) {
      const current = stateRef.current.sessions.find(
        (candidate) => candidate.id === sessionId,
      );
      if (!current) return true;
      if (isCleanlyEndedRdpSession(current)) {
        return removeCleanlyEndedRdpSession(sessionId, attempt);
      }
      if (!isTerminalRdpActor(current)) return false;

      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await waitForSessionStateChange(attempt, current, remaining);
    }
    return false;
  };

  const publishSessionCloseState = (
    attempt: SessionCloseAttempt,
    state: Omit<SessionCloseState, "sessionId" | "attemptId" | "startedAt">,
  ) => {
    if (isUnmountedRef.current || !isCurrentCloseAttempt(attempt)) return;
    setSessionCloseStates((current) => ({
      ...current,
      [attempt.sessionId]: {
        sessionId: attempt.sessionId,
        attemptId: attempt.attemptId,
        startedAt: attempt.startedAt,
        autoForceCloseAt: attempt.autoForceCloseAt,
        ...state,
      },
    }));
  };

  const clearSessionCloseState = (attempt: SessionCloseAttempt) => {
    if (isUnmountedRef.current) return;
    setSessionCloseStates((current) => {
      if (current[attempt.sessionId]?.attemptId !== attempt.attemptId) {
        return current;
      }
      const next = { ...current };
      delete next[attempt.sessionId];
      return next;
    });
  };

  const isCurrentCloseAttempt = (attempt: SessionCloseAttempt): boolean =>
    !attempt.forced &&
    attempt.isCurrent?.() !== false &&
    closeAttemptsRef.current.get(attempt.sessionId) === attempt;

  const retireSessionCloseAttempt = (attempt: SessionCloseAttempt) => {
    clearTimeout(attempt.forceCloseTimer);
    if (closeAttemptsRef.current.get(attempt.sessionId) === attempt) {
      closeAttemptsRef.current.delete(attempt.sessionId);
    }
    clearSessionCloseState(attempt);
  };

  const waitForSessionCleanup = async (
    attempt: SessionCloseAttempt,
  ): Promise<boolean> => {
    const cleanupPromise = attempt.cleanupPromise;
    if (!cleanupPromise) return false;

    const outcome = await new Promise<SessionCloseWaitOutcome>((resolve) => {
      let settled = false;
      const finish = (value: SessionCloseWaitOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        attempt.waiters.delete(finish);
        resolve(value);
      };
      const timeout = setTimeout(
        () => finish({ kind: "timed-out" }),
        DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
      );
      attempt.waiters.add(finish);
      void cleanupPromise.then((value) => finish({ kind: "settled", value }));
    });

    if (!isCurrentCloseAttempt(attempt)) return false;
    if (outcome.kind === "timed-out") {
      attempt.timedOut = true;
      attempt.forceAvailable = true;
      publishSessionCloseState(attempt, {
        phase: "unresponsive",
        timeoutMs: DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
        cleanupPending: true,
        message:
          "Cleanup is still pending. Check again without starting another teardown, or force close the tab." +
          (attempt.autoForceCloseAt
            ? " The tab will close automatically one minute after disconnect started; unconfirmed cleanup evidence is retained."
            : ""),
      });
      return false;
    }
    return outcome.kind === "settled" ? outcome.value : false;
  };

  const runBoundedSessionCleanup = (
    attempt: SessionCloseAttempt,
    operation: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (attempt.cleanupPromise) return waitForSessionCleanup(attempt);

    publishSessionCloseState(attempt, {
      phase: "closing",
      timeoutMs: DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
      cleanupPending: true,
      message: "Closing session and waiting for cleanup…",
    });

    const cleanupPromise = Promise.resolve()
      .then(() => (isCurrentCloseAttempt(attempt) ? operation() : false))
      .catch((error) => {
        console.error("Session close cleanup failed:", error);
        return false;
      });
    attempt.cleanupPromise = cleanupPromise;
    void cleanupPromise.then((closed) => {
      attempt.cleanupSettled = true;
      // A returned native `still closing` error is not completed cleanup.
      // Keep recovery controls and the original deadline, even though IPC settled.
      if (
        !closed &&
        attempt.autoForceCloseAt &&
        isCurrentCloseAttempt(attempt)
      ) {
        attempt.retainFailedCleanup = true;
        attempt.forceAvailable = true;
        publishSessionCloseState(attempt, {
          phase: "unresponsive",
          timeoutMs: DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
          cleanupPending: true,
          message:
            "RDP cleanup is not confirmed. Force close now, or the tab will close automatically one minute after disconnect started. Background cleanup and its ownership evidence are retained.",
        });
        return;
      }
      if (attempt.timedOut || attempt.forced) {
        retireSessionCloseAttempt(attempt);
      }
    });
    return waitForSessionCleanup(attempt);
  };

  useEffect(() => {
    isUnmountedRef.current = false;
    const genericCompletionTimers = genericCompletionTimersRef.current;
    const closeAttempts = closeAttemptsRef.current;
    return () => {
      isUnmountedRef.current = true;
      // Clear any active timers when the hook unmounts
      timers.current.forEach(clearTimeout);
      timers.current = [];

      for (const entry of genericCompletionTimers.values()) {
        clearTimeout(entry.completionTimer);
        if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
        entry.resolve(false);
      }
      genericCompletionTimers.clear();

      for (const attempt of closeAttempts.values()) {
        clearTimeout(attempt.forceCloseTimer);
        attempt.forced = true;
        attempt.waiters.forEach((resolve) => resolve({ kind: "forced" }));
        attempt.waiters.clear();
        attempt.stateWaiters.forEach((resolve) => resolve());
        attempt.stateWaiters.clear();
        attempt.resolveResult(false);
      }
      closeAttempts.clear();

      const pendingDialogs = [
        ...(dialogStateRef.current ? [dialogStateRef.current] : []),
        ...dialogQueueRef.current,
      ];
      dialogStateRef.current = null;
      dialogQueueRef.current = [];
      pendingDialogs.forEach((request) => request.resolve(false));
    };
  }, []);

  useEffect(() => {
    for (const attempt of closeAttemptsRef.current.values()) {
      attempt.stateWaiters.forEach((resolve) => resolve());
      attempt.stateWaiters.clear();
      // A native terminal event can arrive after disconnect returned a timeout.
      // Remove a now-clean tab promptly instead of waiting for the force deadline.
      if (attempt.retainFailedCleanup) {
        settleTerminalCloseRef.current(attempt);
      }
    }
  }, [state.sessions]);

  const showNotification = useCallback(
    (notification: SessionLifecycleNotification) => {
      if (typeof window === "undefined") return;
      const NotificationCtor = window.Notification;
      if (!NotificationCtor) return;

      const notify = () => {
        try {
          new NotificationCtor(notification.title, {
            body: notification.body,
            silent: notification.silent,
            tag: notification.tag,
          });
        } catch {
          // Notification support varies by shell/webview. This setting must not
          // interfere with the connection lifecycle when the platform rejects it.
        }
      };

      if (NotificationCtor.permission === "granted") {
        notify();
        return;
      }

      if (NotificationCtor.permission !== "default") return;

      permissionRequestRef.current ??= NotificationCtor.requestPermission();
      permissionRequestRef.current
        .then((permission) => {
          if (permission === "granted") notify();
        })
        .finally(() => {
          permissionRequestRef.current = null;
        });
    },
    [],
  );

  const sendSessionNotification = useCallback(
    (
      kind: "connect" | "reconnect" | "disconnect" | "error",
      session: ConnectionSession,
    ) => {
      const settings = settingsManager.getSettings();
      const enabled =
        (kind === "connect" && settings.notifyOnConnect) ||
        (kind === "reconnect" && settings.notifyOnReconnect) ||
        (kind === "disconnect" && settings.notifyOnDisconnect) ||
        (kind === "error" && settings.notifyOnError);
      if (!enabled) return;

      const title =
        kind === "connect"
          ? "Session connected"
          : kind === "reconnect"
            ? "Session reconnected"
            : kind === "disconnect"
              ? "Session disconnected"
              : "Session error";
      const body =
        kind === "error"
          ? `${session.name}: ${sanitizeBehaviorText(
              session.errorMessage || "Connection failed",
            )}`
          : `${session.name} (${session.protocol.toUpperCase()} ${session.hostname})`;
      showNotification({
        title,
        body,
        silent: !settings.notificationSound,
        tag: `sortofremoteng:${kind}:${session.id}`,
      });
    },
    [settingsManager, showNotification],
  );

  const connectSession = async (
    session: ConnectionSession,
    connection: Connection,
  ): Promise<boolean> => {
    if (
      isUnmountedRef.current ||
      endingSessionIdsRef.current.has(session.id) ||
      hasSessionVpnCleanupQuarantine(session)
    ) {
      return false;
    }
    // This precedes onConnect automation, status probes and every reconnect.
    try {
      const availability = databaseAvailabilityRef.current;
      if (
        session.ownerDatabaseId &&
        stateRef.current.connections.some(
          (item) => item.id === session.connectionId,
        ) &&
        (availability?.status !== "ready" ||
          availability.databaseId !== session.ownerDatabaseId)
      )
        throw new Error(
          "Open and unlock this session's owning database. A connection from another database will not be substituted.",
        );
      const unsupported = getVaultRuntimeUnsupportedMessage(connection);
      if (unsupported) throw new Error(unsupported);
      if (connection.credentialSource?.kind === "vault") {
        const api = credentialVaultRef.current;
        const target =
          DatabaseManager.getInstance().captureCurrentDatabaseDataTarget();
        if (!api?.scope || !target)
          throw new Error(
            "Open and unlock the owning protected database before using vault credentials.",
          );
        const scopeKey = JSON.stringify(api.scope);
        const key = runtimeCredentialTargetKey(connection);
        await resolveRuntimeVaultCredential({
          api,
          connection,
          session,
          target,
          validateOnly: true,
          assertCurrent: () => {
            const latest = resolveRuntimeConnection(
              stateRef.current.connections,
              connection.id,
            );
            if (
              isUnmountedRef.current ||
              endingSessionIdsRef.current.has(session.id) ||
              credentialVaultRef.current?.changeRevision !==
                api.changeRevision ||
              JSON.stringify(credentialVaultRef.current?.scope) !== scopeKey ||
              !latest ||
              runtimeCredentialTargetKey(latest) !== key
            )
              throw new Error(
                "The vault credential attempt was cancelled because its database or connection changed.",
              );
          },
        });
      }
    } catch (error) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: {
          id: session.id,
          status: "error",
          errorMessage:
            error instanceof Error
              ? error.message
              : "The database vault credential is unavailable. No local fallback was used.",
        },
      });
      return false;
    }
    const settings = settingsManager.getSettings();
    const startTime = Date.now();

    settingsManager.logAction(
      "info",
      "Connection initiated",
      connection.id,
      `Connecting to ${connection.hostname}:${connection.port}`,
    );

    try {
      await scriptEngine.executeScriptsForTrigger("onConnect", {
        connection: withoutConnectionLocalCredentials(connection),
        session,
      });
    } catch (error) {
      console.error("Script execution failed:", error);
    }

    if (isUnmountedRef.current || endingSessionIdsRef.current.has(session.id)) {
      return false;
    }

    if (connection.statusCheck?.enabled) {
      statusChecker.startChecking(connection);
    }

    const runtimeCapabilities = await loadRuntimeCapabilities();
    const runtimeUnavailableMessage = getRuntimeProtocolUnavailableMessage(
      connection.protocol,
      runtimeCapabilities,
    );
    if (runtimeUnavailableMessage) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: {
          id: session.id,
          status: "error",
          errorMessage: runtimeUnavailableMessage,
        },
      });
      return false;
    }

    if (!usesGenericSessionTimer(connection.protocol)) {
      return true;
    }

    const timeout = (connection.timeout ?? settings.connectionTimeout) * 1000;
    cancelGenericCompletionTimer(session.id);
    let timerEntry!: GenericCompletionTimer;
    const connectionPromise = new Promise<boolean>((resolve) => {
      const completionTimer = setTimeout(() => {
        if (genericCompletionTimersRef.current.get(session.id) !== timerEntry) {
          resolve(false);
          return;
        }
        genericCompletionTimersRef.current.delete(session.id);
        if (timerEntry.timeoutTimer) clearTimeout(timerEntry.timeoutTimer);

        const currentState = stateRef.current;
        const currentSession = currentState.sessions.find(
          (candidate) => candidate.id === session.id,
        );
        if (
          !currentSession ||
          endingSessionIdsRef.current.has(session.id) ||
          (currentSession.status !== "connecting" &&
            currentSession.status !== "reconnecting")
        ) {
          resolve(false);
          return;
        }
        const currentConnection = resolveRuntimeConnection(
          currentState.connections,
          currentSession.connectionId,
        );
        if (!currentConnection) {
          resolve(false);
          return;
        }

        const connectionTime = Date.now() - startTime;
        const metrics = {
          connectionTime,
        };

        settingsManager.recordPerformanceMetric({
          ...metrics,
          dataTransferred: null,
          latency: null,
          throughput: null,
          cpuUsage: null,
          memoryUsage: null,
          source: "connection-timing",
          timestamp: Date.now(),
        });

        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            ...currentSession,
            status: "connected",
            metrics: {
              ...currentSession.metrics,
              ...metrics,
            },
          },
        });

        dispatch({
          type: "UPDATE_CONNECTION",
          payload: {
            ...currentConnection,
            lastConnected: new Date().toISOString(),
            connectionCount: (currentConnection.connectionCount || 0) + 1,
          },
        });

        settingsManager.logAction(
          "info",
          "Connection established",
          currentConnection.id,
          `Connected successfully in ${connectionTime}ms`,
          connectionTime,
        );
        resolve(true);
      }, 2000);
      timerEntry = { completionTimer, resolve };
      genericCompletionTimersRef.current.set(session.id, timerEntry);
    });
    let raced: Promise<boolean>;
    if (timeout === 0) {
      raced = connectionPromise;
    } else {
      const { promise, timer: timeoutTimer } = raceWithTimeout(
        connectionPromise,
        timeout,
        () => cancelGenericCompletionTimer(session.id, timerEntry, false),
      );
      timerEntry.timeoutTimer = timeoutTimer;
      raced = promise;
    }

    try {
      const completed = await raced;
      if (!completed) return false;
    } catch (error) {
      const safeError = sanitizeBehaviorText(
        error instanceof Error ? error.message : "Unknown error",
      );
      const cur = stateRef.current.sessions.find((s) => s.id === session.id);
      if (cur) {
        dispatch({
          type: "UPDATE_SESSION",
          payload: { ...cur, status: "error", errorMessage: safeError },
        });
      }

      settingsManager.logAction(
        "error",
        "Connection failed",
        connection.id,
        safeError,
      );

      await requestReconnect({
        session: cur
          ? { ...cur, status: "error", errorMessage: safeError }
          : session,
        connection,
        action: {
          type: "reconnect",
          delayMs: resolveConnectionRetryDelay(
            connection.retryDelay,
            settings.retryDelay,
          ),
          maxAttempts: session.maxReconnectAttempts,
          backoff: "fixed",
        },
        reason: "error",
      });
    }
    return true;
  };

  /**
   * Creates a new session for a given connection and begins establishing it.
   * @param connection - Connection definition to open.
   */
  const handleConnect = async (
    connection: Connection,
    assertCurrent?: () => void,
    onSessionOpened?: () => void,
  ): Promise<string | undefined> => {
    const openingEpoch = admissionEpoch.current;
    const assertAdmissionCurrent = () => {
      if (openingEpoch !== admissionEpoch.current || isUnmountedRef.current)
        throw new Error("Connection opening was cancelled.");
      assertCurrent?.();
    };
    assertCurrent?.();
    const settings = settingsManager.getSettings();
    const runtimeCapabilities = await loadRuntimeCapabilities();
    assertAdmissionCurrent();
    const unsupportedMessage =
      getVaultRuntimeUnsupportedMessage(connection) ??
      getRuntimeProtocolUnavailableMessage(
        isSynologyFileConnection(connection) ? "synology" : connection.protocol,
        runtimeCapabilities,
      ) ??
      getUnsupportedDirectSessionMessage(connection.protocol);

    // Direct connections get a fresh tab/transport identity on every Connect.
    // Integration panels may own a shared native instance; keep their reuse
    // and singleton safeguards until those backends support independent actors.
    if (isIntegrationConnectionProtocol(connection.protocol)) {
      const existingSession = stateRef.current.sessions.find(
        (session) =>
          session.protocol === connection.protocol &&
          session.connectionId === connection.id &&
          ownsSingletonIntegrationBackend(session),
      );
      if (existingSession) {
        onSessionOpened?.();
        setActiveSessionId(existingSession.id);
        return existingSession.id;
      }
      const singletonConflict = findSingletonIntegrationConflict(
        stateRef.current.sessions,
        connection.protocol,
      );
      if (singletonConflict) {
        await showAlert(
          singletonIntegrationConflictMessage(connection.protocol, "open"),
        );
        return;
      }
    }

    // singleConnectionMode and maxConcurrentConnections both speak
    // about *connections*. Tool tabs and Windows management panels
    // share the session list for storage/UX reasons, but they are
    // not connections — counting them against these limits would
    // be misleading (and lock the user out of opening a session
    // because they have a Settings tab open).
    const realSessions = stateRef.current.sessions.filter(
      (session) =>
        isRealConnectionSession(session) ||
        (isIntegrationConnectionProtocol(session.protocol) &&
          session.status !== "disconnected"),
    );
    const closedForReplacement = new Set<string>();

    if (settings.singleConnectionMode && realSessions.length > 0) {
      const proceed = await showConfirm(
        `Close existing connection${realSessions.length === 1 ? "" : "s"} ${realSessions.map(formatSessionCloseLabel).join(", ")} and open ${formatSessionCloseLabel(connection)}?`,
      );
      if (!proceed) {
        return;
      }
      // Only close real connections; leave tool tabs in place so the user
      // doesn't lose unsaved tool state when "switching". Use the normal,
      // awaited close path so integration controllers, native transports and
      // VPN ownership are released before the replacement session is opened.
      for (const session of realSessions) {
        assertCurrent?.();
        const closed = await handleSessionCloseRef.current(session.id, session);
        if (!closed) {
          await showAlert(
            `Could not close "${session.name}". The new connection was not opened so cleanup can be retried safely.`,
          );
          return;
        }
        closedForReplacement.add(session.id);
      }
    }

    const admissionContext = () => {
      const latest = settingsManager.getSettings();
      return {
        settings: latest,
        sessions: stateRef.current.sessions.filter(
          (session) =>
            !closedForReplacement.has(session.id) &&
            (isRealConnectionSession(session) ||
              isIntegrationConnectionProtocol(session.protocol)) &&
            (latest.connectionAdmissionMode !== "automatic"
              ? !isIntegrationConnectionProtocol(session.protocol) ||
                session.status !== "disconnected"
              : (session.status !== "disconnected" &&
                  session.status !== "error") ||
                session.vpnLeaseBindings?.some(
                  (binding) => binding.status === "active",
                )),
        ),
      };
    };
    let admission:
      Awaited<ReturnType<typeof connectionAdmission.acquire>> | undefined;
    try {
      admission = await connectionAdmission.acquire(
        admissionOwner.current,
        connection.protocol,
        admissionContext,
        assertAdmissionCurrent,
      );
      admission.revalidate();
    } catch (error) {
      admission?.release();
      assertAdmissionCurrent();
      await showAlert(
        error instanceof Error ? error.message : MEMORY_UNAVAILABLE,
      );
      return;
    }
    if (!admission) return;
    try {
      const isIntegrationSession = isIntegrationConnectionProtocol(
        connection.protocol,
      );
      assertCurrent?.();
      const session: ConnectionSession = {
        id: generateId(),
        connectionId: connection.id,
        ...(connection.credentialSource?.kind === "vault"
          ? { ownerDatabaseId: credentialVaultRef.current?.scope?.databaseId }
          : {}),
        name:
          settings.hostnameOverride && connection.hostname
            ? connection.hostname
            : connection.name,
        // Integration panels own their backend connection. Do not claim a live
        // transport until their connection hook reports a successful command.
        status: isIntegrationSession ? "disconnected" : "connecting",
        startTime: new Date(),
        // Internal compatibility route only; saved File Station connections are HTTP(S).
        protocol: isSynologyFileConnection(connection)
          ? "synology"
          : connection.protocol,
        hostname: connectionEndpointHost(connection),
        backendSessionId: isIntegrationSession
          ? connection.integration?.instanceId
          : undefined,
        integration: isIntegrationSession ? connection.integration : undefined,
        reconnectAttempts: 0,
        maxReconnectAttempts: resolveConnectionRetryAttempts(
          connection.retryAttempts,
          settings.retryAttempts,
        ),
        ...(unsupportedMessage
          ? { status: "error" as const, errorMessage: unsupportedMessage }
          : {}),
      };

      endingSessionIdsRef.current.delete(session.id);
      admission.commit(session.id);
      try {
        dispatch({ type: "ADD_SESSION", payload: session });
      } catch (error) {
        admission.abort();
        throw error;
      }
      // Capture ownership before an awaited lifecycle hook can throw and before
      // React necessarily publishes the newly dispatched session to stateRef.
      onSessionOpened?.();
      await lifecycle.emitStarted(session, connection, { reason: "user" });

      // Per-connection focusOnConnect overrides the global setting
      const shouldFocus =
        connection.focusOnConnect ?? !settings.openConnectionInBackground;
      if (shouldFocus) {
        setActiveSessionId(session.id);
      }

      if (unsupportedMessage) {
        settingsManager.logAction(
          "error",
          "Connection unavailable",
          connection.id,
          unsupportedMessage,
        );
        await lifecycle.emitInitialStatus(session, connection, {
          reason: "error",
        });
        return session.id;
      }

      const completed = await connectSession(session, connection);
      if (completed) {
        await lifecycle.emitInitialStatus(session, connection);
      }
      return session.id;
    } finally {
      admission.release();
    }
  };

  const reconnectSession = async (
    session: ConnectionSession,
    connection: Connection,
  ) => {
    if (session.protocol === "synology") {
      try {
        await disconnectSynologySession(session.id);
        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            id: session.id,
            status: "disconnected",
            errorMessage:
              "Sign in again in this NAS tab. One-time codes and failed file operations are not replayed.",
          },
        });
      } catch {
        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            id: session.id,
            status: "error",
            errorMessage:
              "NAS cleanup failed. Retry Disconnect before signing in again.",
          },
        });
      }
      return;
    }
    if (hasSessionVpnCleanupQuarantine(session)) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: {
          ...session,
          status: "error",
          errorMessage: VPN_CLEANUP_QUARANTINE_ERROR,
        },
      });
      return;
    }
    if (isIntegrationConnectionProtocol(session.protocol)) {
      const singletonConflict = findSingletonIntegrationConflict(
        stateRef.current.sessions,
        session.protocol,
        session.id,
      );
      if (singletonConflict) {
        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            ...session,
            status: "disconnected",
            errorMessage: singletonIntegrationConflictMessage(
              session.protocol,
              "reconnect",
            ),
          },
        });
        return;
      }
      const updatedSession: ConnectionSession = {
        ...session,
        status: "reconnecting",
        errorMessage: undefined,
        reconnectAttempts: (session.reconnectAttempts ?? 0) + 1,
        startTime: new Date(),
      };
      dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
      try {
        const started = await reconnectIntegrationSession(session.id);
        if (!started) {
          dispatch({
            type: "UPDATE_SESSION",
            payload: {
              ...updatedSession,
              status: "disconnected",
              errorMessage:
                "No live integration connection is available to reconnect. Open the panel and connect again.",
            },
          });
        }
      } catch (error) {
        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            ...updatedSession,
            status: "error",
            errorMessage:
              typeof error === "string"
                ? error
                : error instanceof Error
                  ? error.message
                  : String(error),
          },
        });
      }
      return;
    }
    const updatedSession: ConnectionSession = {
      ...session,
      status: "reconnecting",
      reconnectAttempts: (session.reconnectAttempts ?? 0) + 1,
      startTime: new Date(),
    };

    dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
    settingsManager.logAction(
      "info",
      "Reconnection attempt",
      connection.id,
      `Attempt ${updatedSession.reconnectAttempts}/${updatedSession.maxReconnectAttempts}`,
    );

    endingSessionIdsRef.current.delete(updatedSession.id);
    await connectSession(updatedSession, connection);
  };

  type ManagedReconnectRequest = SessionReconnectRequest & {
    ignoreAttemptLimit?: boolean;
    reason?: "user" | "error" | "network" | "restore";
  };

  const requestReconnect = async (
    request: ManagedReconnectRequest,
  ): Promise<boolean> => {
    const latest =
      stateRef.current.sessions.find(
        (candidate) => candidate.id === request.session.id,
      ) ?? request.session;
    if (
      !resolveRuntimeConnection(
        stateRef.current.connections,
        latest.connectionId,
      )
    ) {
      return false;
    }
    if (hasSessionVpnCleanupQuarantine(latest)) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: {
          ...latest,
          status: "error",
          errorMessage: VPN_CLEANUP_QUARANTINE_ERROR,
        },
      });
      return false;
    }
    const attempts = latest.reconnectAttempts ?? 0;
    const maxAttempts =
      request.action.maxAttempts ?? latest.maxReconnectAttempts ?? 0;
    if (!request.ignoreAttemptLimit && attempts >= maxAttempts) return false;
    if (
      pendingReconnectsRef.current.has(latest.id) ||
      (reconnectsInFlightRef.current.has(latest.id) &&
        request.reason !== "error")
    ) {
      return false;
    }

    const baseDelay = request.action.delayMs ?? 0;
    const delay = Math.min(
      request.action.backoff === "exponential"
        ? baseDelay * 2 ** attempts
        : baseDelay,
      2_147_483_647,
    );
    lifecycle.prepareEvent(latest.id, "session.reconnectStarted", {
      parentEventId: request.parentEventId,
      reason: request.reason ?? "user",
    });
    pendingReconnectsRef.current.add(latest.id);
    startTimer(() => {
      pendingReconnectsRef.current.delete(latest.id);
      const current = stateRef.current.sessions.find(
        (candidate) => candidate.id === latest.id,
      );
      if (!current) {
        return;
      }
      const currentAttempts = current.reconnectAttempts ?? 0;
      if (!request.ignoreAttemptLimit && currentAttempts >= maxAttempts) {
        return;
      }
      const currentConnection = resolveRuntimeConnection(
        stateRef.current.connections,
        current.connectionId,
      );
      // A pending reconnect must not resurrect a released runtime definition
      // (or deleted saved record) from the request's stale credential snapshot.
      if (!currentConnection) return;
      reconnectsInFlightRef.current.add(latest.id);
      void reconnectSession(current, currentConnection).finally(() => {
        reconnectsInFlightRef.current.delete(latest.id);
      });
    }, delay);
    return true;
  };

  /**
   * Initiates a reconnect for a given session.
   * @param session - Session to re-establish.
   */
  const handleReconnect = async (session: ConnectionSession) => {
    const connection = resolveRuntimeConnection(
      stateRef.current.connections,
      session.connectionId,
    );
    if (!connection) return;
    const singletonConflict = findSingletonIntegrationConflict(
      state.sessions,
      session.protocol,
      session.id,
    );
    if (singletonConflict) {
      await showAlert(
        singletonIntegrationConflictMessage(session.protocol, "reconnect"),
      );
      return;
    }

    await requestReconnect({
      session,
      connection,
      action: { type: "reconnect", delayMs: 2000, backoff: "fixed" },
      ignoreAttemptLimit: true,
      reason: "user",
    });
  };

  /**
   * Opens a temporary connection based on hostname and protocol.
   * @param hostname - Target host name.
   * @param protocol - Connection protocol.
   */
  const handleQuickConnect = async (payload: QuickConnectConnectionInput) => {
    let tempConnection: Connection;
    try {
      tempConnection = createQuickConnectConnection(
        payload,
        t("connections.quickConnect"),
      );
    } catch (error) {
      await showAlert(
        error instanceof Error
          ? error.message
          : "Invalid Quick Connect endpoint.",
      );
      return;
    }
    registerQuickConnectConnection(tempConnection);
    let sessionOpened = false;
    const releaseIfUnclaimed = () => {
      if (
        !sessionOpened &&
        !stateRef.current.sessions.some(
          (session) => session.connectionId === tempConnection.id,
        )
      ) {
        releaseRuntimeConnection(tempConnection.id);
      }
    };
    try {
      const sessionId = await handleConnect(tempConnection, undefined, () => {
        sessionOpened = true;
      });
      if (!sessionId) releaseIfUnclaimed();
    } catch {
      releaseIfUnclaimed();
      // Lifecycle errors may occur after ADD_SESSION. Keep its definition and
      // credentials available for normal close/reconnect; never log secrets.
      await showAlert(
        "Quick Connect encountered an error. Review the session or try connecting again.",
      );
    }
  };

  /**
   * Closes an active session and performs cleanup.
   * @param sessionId - ID of the session to close.
   */
  const performSessionClose = async (
    sessionId: string,
    attempt: SessionCloseAttempt,
    authoritativeSession?: ConnectionSession,
  ): Promise<boolean> => {
    const storedState = stateRef.current;
    const storedSession = storedState.sessions.find((s) => s.id === sessionId);
    if (!storedSession) return false;
    const session =
      authoritativeSession?.id === sessionId
        ? { ...storedSession, ...authoritativeSession }
        : storedSession;
    const currentState =
      session === storedSession
        ? storedState
        : {
            ...storedState,
            sessions: storedState.sessions.map((candidate) =>
              candidate.id === sessionId ? session : candidate,
            ),
          };

    // Tool/winmgmt tabs just get removed — no connection lifecycle.
    if (
      isToolProtocol(session.protocol) ||
      isWinmgmtProtocol(session.protocol)
    ) {
      const documentDraft = getDocumentDraft(sessionId);
      const vaultDraft = getCredentialVaultDraft(sessionId);
      if (vaultDraft?.busy) {
        await showAlert(
          "A credential vault operation is still running. Wait for it to finish before closing this tab.",
        );
        return false;
      }
      if (vaultDraft?.dirty) {
        if (
          !(await showConfirm(
            "Discard the unsaved credential changes and close this vault tab?",
          ))
        )
          return false;
        const latestVaultDraft = getCredentialVaultDraft(sessionId);
        if (
          !vaultDraft.isCurrent() ||
          !latestVaultDraft ||
          latestVaultDraft.busy ||
          latestVaultDraft.scopeKey !== vaultDraft.scopeKey ||
          latestVaultDraft.revision !== vaultDraft.revision
        )
          return false;
      }
      if (documentDraft?.busy) {
        await showAlert(
          "A document operation is still running. Wait for it to finish before closing this tab.",
        );
        return false;
      }
      if (documentDraft?.dirty) {
        if (
          !(await showConfirm(
            "Discard unsaved document and service-desk changes and close this tab?",
          ))
        )
          return false;
        const latestDraft = getDocumentDraft(sessionId);
        if (
          latestDraft?.busy ||
          (latestDraft && latestDraft.revision !== documentDraft.revision)
        )
          return false;
      }
      if (!isCurrentCloseAttempt(attempt)) return false;
      markSessionEnding(sessionId);
      connectionAdmission.releaseSession(sessionId);
      dispatch({ type: "REMOVE_SESSION", payload: sessionId });
      return true;
    }

    // A natural RDP disconnect already closed the exact native actor. Applying
    // the normal "detach and preserve" policy here would target a missing
    // backend and keep the terminal "Session ended" tab open forever.
    if (isCleanlyEndedRdpSession(session)) {
      return runBoundedSessionCleanup(attempt, async () =>
        removeCleanlyEndedRdpSession(sessionId, attempt),
      );
    }

    const connection = resolveRuntimeConnection(
      currentState.connections,
      session.connectionId,
    );
    const settings = settingsManager.getSettings();
    const closeLabel = formatSessionCloseLabel(session);
    // A bulk close either pre-approved this tab or asked to confirm each one.
    const forceConfirm = attempt.confirmMode === "force";
    const confirmClose = (message: string) =>
      attempt.confirmMode === "skip"
        ? Promise.resolve(true)
        : showConfirm(message);
    let disconnectRdpBackend = false;
    let preserveRdpBackend = false;
    const retryingVpnCleanup =
      session.status === "error" &&
      ((session.vpnLeaseBindings ?? []).some(
        (binding) => binding.status !== "active",
      ) ||
        session.errorMessage?.includes("VPN cleanup needs attention") ===
          true ||
        session.errorMessage?.includes("VPN ownership") === true);
    // A session that never reached a live transport (still connecting, or
    // failed) must always close: no confirmations, no RDP detach, and
    // backend/VPN cleanup is best-effort — failures are logged and surfaced
    // via a non-blocking alert instead of keeping the tab. The one exception
    // (an *active* VPN binding) is folded into `hasNoLiveTransport`.
    const abandoned = hasNoLiveTransport(session);
    const reportAbandonedCleanupIncomplete = (message: string) => {
      console.error("Session cleanup incomplete:", message);
      settingsManager.logAction(
        "error",
        "Session cleanup incomplete",
        connection?.id,
        message,
      );
      void showAlert(message);
    };

    // Integration providers register their exact backend cleanup with the
    // mounted host. Await it before removing the owning session; host unmount
    // remains an idempotent fallback.
    if (session.protocol === "synology" && !authoritativeSession) {
      const confirmActive =
        settings.confirmCloseActiveTab &&
        session.id === activeSessionIdRef.current &&
        session.status === "connected";
      const warn =
        resolveConnectionWarnOnClose(
          connection?.warnOnClose,
          settings.warnOnClose,
        ) && !abandoned;
      if (
        (confirmActive || warn || (forceConfirm && !abandoned)) &&
        !(await confirmClose(
          `Close ${closeLabel}? Running file operations will be cancelled.`,
        ))
      )
        return false;
      if (!isCurrentCloseAttempt(attempt)) return false;
    }
    if (
      isIntegrationConnectionProtocol(session.protocol) ||
      session.protocol === "synology"
    ) {
      return runBoundedSessionCleanup(attempt, async () => {
        markSessionEnding(sessionId);
        lifecycle.beginEnding(sessionId);
        try {
          if (session.protocol === "synology")
            await disconnectSynologySession(sessionId);
          else await releaseIntegrationSession(sessionId);
        } catch (error) {
          if (!isCurrentCloseAttempt(attempt)) return false;
          const detail =
            typeof error === "string"
              ? error
              : error instanceof Error
                ? error.message
                : String(error);
          if (abandoned) {
            reportAbandonedCleanupIncomplete(
              `Integration cleanup failed while closing "${session.name}" (the panel never connected). The provider may need manual cleanup. ${detail}`,
            );
          } else {
            dispatch({
              type: "UPDATE_SESSION",
              payload: {
                ...session,
                status: "error",
                errorMessage: `Integration cleanup failed and the session was kept open so cleanup can be retried. Retry Close after resolving the provider error. ${detail}`,
                lastActivity: new Date(),
              },
            });
            return false;
          }
        }
        if (!isCurrentCloseAttempt(attempt)) return false;
        connectionAdmission.releaseSession(sessionId);
        dispatch({ type: "REMOVE_SESSION", payload: sessionId });
        releaseUnusedConnectionResources(session);
        if (connection) {
          settingsManager.logAction(
            "info",
            "Session closed",
            connection.id,
            `Session "${session.name}" closed`,
          );
          void lifecycle
            .emitEnded(session, connection, { reason: "user" })
            .catch((error) =>
              console.error("Failed to emit ended session lifecycle:", error),
            );
        }
        moveSelectionAfterSessionClose(sessionId);
        return true;
      });
    }

    // These settings require confirmation of the same close action, not two
    // independent approvals. Let the protocol-specific outcome choose the one
    // prompt (especially RDP's preserve-versus-disconnect distinction).
    const confirmActive =
      settings.confirmCloseActiveTab &&
      !authoritativeSession &&
      session.id === activeSessionIdRef.current &&
      session.status === "connected";

    // RDP sessions use their own close policy instead of the generic warnOnClose.
    // Per-connection override takes precedence over the global setting.
    if (session.protocol === "rdp") {
      if (authoritativeSession) {
        // singleConnectionMode already obtained confirmation to close the old
        // connection. A detach would leave it running and violate that mode.
        disconnectRdpBackend = true;
      } else if (abandoned) {
        // Nothing is running for a failed/connecting attempt: never detach it
        // into a hidden background row, and never ask about it.
        disconnectRdpBackend = true;
      } else if (retryingVpnCleanup) {
        // A panel already closed the native backend. Retry only its retained
        // owners, regardless of the normal tab close/detach preference.
        disconnectRdpBackend = true;
      } else if (isTerminalRdpActor(session)) {
        // The worker already ended and cleared the direct actor. Any retained
        // backend-closed binding belongs to VPN cleanup, not to a detachable
        // RDP session; route it through the fail-closed cleanup path below.
        disconnectRdpBackend = true;
      } else {
        const perConn = connection?.rdpSettings?.advanced?.sessionClosePolicy;
        const closePolicy =
          perConn && perConn !== "global"
            ? perConn
            : (settings.rdpSessionClosePolicy ??
              DEFAULT_RDP_SESSION_CLOSE_POLICY);

        if (closePolicy === "ask" || closePolicy === "detach") {
          if (
            (closePolicy === "ask" || confirmActive || forceConfirm) &&
            !(await confirmClose(
              `Close the tab for ${closeLabel}? The session will keep running in the background. You can reattach it from the RDP Sessions panel.`,
            ))
          )
            return false;
          preserveRdpBackend = true;
        } else {
          const shouldWarn = resolveConnectionWarnOnClose(
            connection?.warnOnClose,
            settings.warnOnClose,
          );
          if (
            (shouldWarn || confirmActive || forceConfirm) &&
            !(await confirmClose(`Disconnect ${closeLabel}?`))
          )
            return false;
          disconnectRdpBackend = true;
        }
      }
    } else {
      // Either close-warning setting is sufficient; one acceptance covers both.
      const shouldWarn = resolveConnectionWarnOnClose(
        connection?.warnOnClose,
        settings.warnOnClose,
      );
      if (
        (shouldWarn || confirmActive || forceConfirm) &&
        !authoritativeSession &&
        !abandoned
      ) {
        const confirmed = await confirmClose(
          `${t("dialogs.confirmClose")} ${closeLabel}`,
        );
        if (!confirmed) return false;
      }
    }

    if (!isCurrentCloseAttempt(attempt)) return false;

    if (preserveRdpBackend) {
      return runBoundedSessionCleanup(attempt, async () => {
        const beforeDetach = stateRef.current.sessions.find(
          (candidate) => candidate.id === sessionId,
        );
        if (
          !beforeDetach ||
          !isSameSessionCloseActor(attempt.originalActor, beforeDetach)
        )
          return false;
        try {
          await invoke("detach_rdp_session", {
            ...(session.backendSessionId
              ? { sessionId: session.backendSessionId }
              : { connectionId: session.connectionId }),
          });
        } catch (error) {
          // The native actor may have emitted its terminal disconnect while
          // detach was in flight. In that case the failed detach is obsolete:
          // close the now-clean frontend row instead of converting it to an
          // error tab that requires another close attempt.
          if (removeCleanlyEndedRdpSession(sessionId, attempt)) return true;
          const latest = stateRef.current.sessions.find(
            (candidate) => candidate.id === sessionId,
          );
          if (latest && isTerminalRdpActor(latest)) {
            return waitForTerminalRdpSettlement(sessionId, attempt);
          }
          if (
            !isCurrentCloseAttempt(attempt) ||
            !latest ||
            !isSameSessionCloseActor(attempt.originalActor, latest)
          )
            return false;
          const message = `RDP detach failed: ${sanitizeBehaviorText(error) || "Unknown error"}`;
          dispatch({
            type: "UPDATE_SESSION",
            payload: { id: sessionId, status: "error", errorMessage: message },
          });
          return false;
        }

        // A successful detach response can race the same terminal event. The
        // latest lifecycle state wins over the stale preserve decision.
        if (removeCleanlyEndedRdpSession(sessionId, attempt)) return true;
        const latest = stateRef.current.sessions.find(
          (candidate) => candidate.id === sessionId,
        );
        if (latest && isTerminalRdpActor(latest)) {
          return waitForTerminalRdpSettlement(sessionId, attempt);
        }

        if (
          !isCurrentCloseAttempt(attempt) ||
          !latest ||
          !isSameSessionCloseActor(attempt.originalActor, latest)
        )
          return false;
        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            // This is a local presentation update, not a replay of the
            // unchanged lifecycle revision captured before confirmation.
            id: sessionId,
            layout: {
              x: latest.layout?.x ?? 0,
              y: latest.layout?.y ?? 0,
              width: latest.layout?.width ?? 100,
              height: latest.layout?.height ?? 100,
              zIndex: latest.layout?.zIndex ?? 1,
              isDetached: true,
              windowId: undefined,
            },
            lastActivity: new Date(),
          },
        });
        moveSelectionAfterSessionClose(sessionId);
        return true;
      });
    }

    // From this point onward every user-facing close policy has been accepted.
    // Cancelling in-flight rules here cannot bypass a confirmation dialog.
    if (disconnectRdpBackend) {
      // This point is after close-policy/confirmation handling, so a cancelled
      // prompt or an intentional detach can never arm automatic force closure.
      attempt.autoForceCloseAt =
        Date.now() + RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS;
      attempt.forceCloseTimer = setTimeout(() => {
        if (isCurrentCloseAttempt(attempt))
          forceCloseDeadlineRef.current(attempt);
      }, RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS);
    }
    return runBoundedSessionCleanup(attempt, async () => {
      markSessionEnding(sessionId);
      lifecycle.beginEnding(sessionId);

      if (connection) {
        try {
          await scriptEngine.executeScriptsForTrigger("onDisconnect", {
            connection: withoutConnectionLocalCredentials(connection),
            session,
          });
        } catch (error) {
          console.error("Script execution failed:", error);
        }
      }
      if (!isCurrentCloseAttempt(attempt)) return false;

      const vpnBackedProtocol =
        session.protocol === "ssh" ||
        (session.protocol === "rdp" && disconnectRdpBackend);
      if (vpnBackedProtocol) {
        const protocol = session.protocol as "ssh" | "rdp";
        let workingSessions = [...currentState.sessions];
        let targetSession =
          workingSessions.find((candidate) => candidate.id === session.id) ??
          session;
        const backendSessionIds = sessionVpnBackendIds(targetSession, protocol);
        // cleanupSessionVpnBackend intentionally persists only owners that have
        // exact bindings while a binding ledger exists. Preserve any older,
        // uncorrelated RDP owners across the loop so a successful cleanup of
        // actor A cannot silently erase unrelated owner evidence. This applies
        // whether A enters cleanup as active, cleanup-pending, or already
        // backend-closed: none of those states correlates the orphan owners.
        const retainedUncorrelatedRdpOwnerIds =
          protocol === "rdp" && backendSessionIds.length > 0
            ? sessionVpnUncorrelatedOwnerIds(targetSession)
            : [];
        let reportedOwnerOnlyEvidence = false;

        // An old owner-only cleanup row has no durable proof that its actor was
        // closed. Releasing it would risk tearing down a live replacement route.
        if (
          backendSessionIds.length === 0 &&
          sessionVpnLeaseOwnerIds(targetSession).length > 0
        ) {
          const message = `${protocol.toUpperCase()} VPN ownership is from an older uncorrelated session record and cannot be released automatically. Verify the route in the VPN manager and remove it manually.`;
          if (abandoned) {
            reportAbandonedCleanupIncomplete(message);
            reportedOwnerOnlyEvidence = true;
          } else {
            if (!isCurrentCloseAttempt(attempt)) return false;
            dispatch({
              type: "UPDATE_SESSION",
              payload: {
                ...targetSession,
                status: "error",
                errorMessage: message,
                lastActivity: new Date(),
              },
            });
            return false;
          }
        }

        let cleanupFailed = false;
        for (const backendSessionId of backendSessionIds) {
          const associated = findAssociatedVpnSessions(
            workingSessions,
            protocol,
            backendSessionId,
            targetSession.connectionId,
          );
          if (
            !associated.some((candidate) => candidate.id === targetSession.id)
          ) {
            associated.push(targetSession);
          }
          const cleanup = await cleanupSessionVpnBackend({
            sessions: associated,
            protocol,
            backendSessionId,
            closeBackend: () =>
              invoke(protocol === "ssh" ? "disconnect_ssh" : "disconnect_rdp", {
                sessionId: backendSessionId,
              }),
            onSessionsUpdated: (updatedSessions) => {
              const updatedById = new Map(
                updatedSessions.map((candidate) => [candidate.id, candidate]),
              );
              workingSessions = workingSessions.map(
                (candidate) => updatedById.get(candidate.id) ?? candidate,
              );
              targetSession =
                workingSessions.find(
                  (candidate) => candidate.id === targetSession.id,
                ) ?? targetSession;
              if (isCurrentCloseAttempt(attempt)) {
                updatedSessions.forEach((candidate) => {
                  dispatch({ type: "UPDATE_SESSION", payload: candidate });
                });
              }
            },
          });
          if (!isCurrentCloseAttempt(attempt)) return false;
          if (
            !cleanup.backendClosed ||
            cleanup.failures.length > 0 ||
            cleanup.blockedReason
          ) {
            cleanupFailed = true;
          }
        }

        const remainingBackendSessionIds = sessionVpnBackendIds(
          targetSession,
          protocol,
        );
        const remainingOwnerIds = sessionVpnLeaseOwnerIds(targetSession);
        const uncorrelatedOwnerIds = [
          ...new Set([
            ...retainedUncorrelatedRdpOwnerIds,
            ...sessionVpnUncorrelatedOwnerIds(targetSession),
          ]),
        ];

        // Re-evaluate the post-cleanup shape before removing the tab. In
        // particular, releasing a proven backend binding must not turn older
        // owner-only evidence into an apparently clean row. Those owners were
        // never released because no exact actor correlation exists, so retain
        // them and fail closed for a manual cleanup decision.
        if (
          remainingBackendSessionIds.length === 0 &&
          (remainingOwnerIds.length > 0 || uncorrelatedOwnerIds.length > 0)
        ) {
          const retainedOwnerIds = [
            ...new Set([...remainingOwnerIds, ...uncorrelatedOwnerIds]),
          ];
          const message = `${protocol.toUpperCase()} VPN ownership is from an older uncorrelated session record and cannot be released automatically. Verify the route in the VPN manager and remove it manually.`;
          targetSession = {
            ...targetSession,
            vpnLeaseOwnerId:
              targetSession.vpnLeaseOwnerId &&
              retainedOwnerIds.includes(targetSession.vpnLeaseOwnerId)
                ? targetSession.vpnLeaseOwnerId
                : retainedOwnerIds[0],
            vpnLeaseOwnerIds: retainedOwnerIds,
            status: "error",
            errorMessage: message,
            lastActivity: new Date(),
          };
          workingSessions = workingSessions.map((candidate) =>
            candidate.id === targetSession.id ? targetSession : candidate,
          );
          if (!isCurrentCloseAttempt(attempt)) return false;
          if (!abandoned || retainedUncorrelatedRdpOwnerIds.length > 0) {
            dispatch({ type: "UPDATE_SESSION", payload: targetSession });
            return false;
          }
          if (!reportedOwnerOnlyEvidence) {
            reportAbandonedCleanupIncomplete(message);
          }
        }

        if (cleanupFailed) {
          if (!isCurrentCloseAttempt(attempt)) return false;
          if (!abandoned) return false;
          reportAbandonedCleanupIncomplete(
            `${protocol.toUpperCase()} backend/VPN cleanup did not complete while closing "${session.name}" (the session never connected). The tab was closed; verify the route in the VPN manager and remove it manually if it is still present.`,
          );
        }
      }

      if (session.protocol === "raw" && session.backendSessionId) {
        try {
          await invoke("disconnect_raw_socket", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect Raw Socket session:", error);
        }
      }

      if (session.protocol === "ard" && session.backendSessionId) {
        try {
          await invoke("disconnect_ard", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect ARD session:", error);
        }
      }

      if (session.protocol === "serial" && session.backendSessionId) {
        try {
          await invoke("serial_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect Serial session:", error);
        }
      }

      if (session.protocol === "rlogin" && session.backendSessionId) {
        try {
          await invoke("disconnect_rlogin", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect RLogin session:", error);
        }
      }

      if (session.protocol === "winrm" && session.backendSessionId) {
        try {
          await invoke("close_powershell_session", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to close PowerShell session:", error);
        }
      }

      if (session.protocol === "telnet" && session.backendSessionId) {
        try {
          await invoke("disconnect_telnet", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect Telnet session:", error);
        }
      }

      if (session.protocol === "sftp" && session.backendSessionId) {
        try {
          await invoke("sftp_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect SFTP session:", error);
        }
      }

      if (session.protocol === "ftp" && session.backendSessionId) {
        try {
          await invoke("ftp_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect FTP session:", error);
        }
      }

      if (session.protocol === "scp" && session.backendSessionId) {
        try {
          await invoke("scp_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect SCP session:", error);
        }
      }

      if (session.protocol === "anydesk" && session.backendSessionId) {
        try {
          await invoke("disconnect_anydesk", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to stop AnyDesk launcher process:", error);
        }
      }

      if (session.protocol === "rustdesk" && session.backendSessionId) {
        try {
          await invoke("rustdesk_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect RustDesk session:", error);
        }
      }

      if (session.protocol === "smb" && session.backendSessionId) {
        try {
          await invoke("smb_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect SMB session:", error);
        }
      }

      if (session.protocol === "mysql" && session.backendSessionId) {
        try {
          await mysqlApi.disconnect(session.backendSessionId);
        } catch (error) {
          console.error("Failed to disconnect MySQL session:", error);
        }
      }

      if (session.protocol === "postgresql" && session.backendSessionId) {
        try {
          await invoke("pg_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect PostgreSQL session:", error);
        }
      }

      if (session.protocol === "mongodb" && session.backendSessionId) {
        try {
          await invoke("mongo_disconnect", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to disconnect MongoDB session:", error);
        }
      }

      if (session.protocol === "spice" && session.backendSessionId) {
        try {
          await invoke("disconnect_spice", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to stop SPICE remote-viewer process:", error);
        }
      }

      if (session.protocol === "xdmcp" && session.backendSessionId) {
        try {
          await invoke("disconnect_xdmcp", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to stop XDMCP X server process:", error);
        }
      }

      if (session.protocol === "x2go" && session.backendSessionId) {
        try {
          await invoke("disconnect_x2go", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to stop X2Go Client process:", error);
        }
      }

      if (session.protocol === "nx" && session.backendSessionId) {
        try {
          await invoke("disconnect_nx", {
            sessionId: session.backendSessionId,
          });
        } catch (error) {
          console.error("Failed to stop NoMachine Client process:", error);
        }
      }

      if (!isCurrentCloseAttempt(attempt)) return false;

      // Notify detached windows that this session has been closed from main window.
      // Delivery is observational; a stuck event bus cannot own tab removal.
      const isTauri =
        typeof window !== "undefined" &&
        Boolean(
          (window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__,
        );
      if (isTauri && session.layout?.isDetached) {
        void import("@tauri-apps/api/event")
          .then(({ emit }) => emit("main-session-closed", { sessionId }))
          .catch((error) =>
            console.error("Failed to emit main-session-closed event:", error),
          );
      }

      // Record RDP session to history before removing
      if (session.protocol === "rdp") {
        const now = new Date();
        const durationSecs = session.startTime
          ? Math.round(
              (now.getTime() - new Date(session.startTime).getTime()) / 1000,
            )
          : 0;
        recordRdpSessionHistory({
          connectionId: session.connectionId || "",
          connectionName: session.name || connection?.name || session.hostname,
          hostname: session.hostname,
          port: connection?.port || 3389,
          username: connection?.username || "",
          lastConnected: session.startTime
            ? new Date(session.startTime).toISOString()
            : now.toISOString(),
          disconnectedAt: now.toISOString(),
          duration: durationSecs,
          desktopWidth: 0,
          desktopHeight: 0,
        });
      }

      connectionAdmission.releaseSession(sessionId);
      dispatch({ type: "REMOVE_SESSION", payload: sessionId });
      releaseUnusedConnectionResources(session);

      if (connection) {
        settingsManager.logAction(
          "info",
          "Session closed",
          connection.id,
          `Session "${session.name}" closed`,
        );
      }

      moveSelectionAfterSessionClose(sessionId);

      if (connection) {
        void lifecycle
          .emitEnded(session, connection, { reason: "user" })
          .catch((error) =>
            console.error("Failed to emit ended session lifecycle:", error),
          );
      }
      return true;
    });
  };

  const handleSessionClose = (
    sessionId: string,
    authoritativeSession?: ConnectionSession,
    isCurrent?: () => boolean,
    confirmMode?: SessionCloseConfirmMode,
  ): Promise<boolean> => {
    if (isCurrent?.() === false) return Promise.resolve(false);
    const existing = closeAttemptsRef.current.get(sessionId);
    if (existing) {
      if (existing.isCurrent?.() === false) {
        existing.forced = true;
        retireSessionCloseAttempt(existing);
        existing.resolveResult(false);
      } else {
        if (isCurrent) {
          const previous = existing.isCurrent;
          existing.isCurrent = () => previous?.() !== false && isCurrent();
        }
        return existing.resultPromise;
      }
    }

    const storedSession = stateRef.current.sessions.find(
      (candidate) => candidate.id === sessionId,
    );
    const originalSession =
      storedSession && authoritativeSession?.id === sessionId
        ? { ...storedSession, ...authoritativeSession }
        : storedSession;

    let resolveResult = (_value: boolean) => {};
    const resultPromise = new Promise<boolean>((resolve) => {
      resolveResult = resolve;
    });
    const attempt: SessionCloseAttempt = {
      sessionId,
      attemptId: ++nextCloseAttemptIdRef.current,
      startedAt: Date.now(),
      originalActor: captureSessionCloseActor(originalSession),
      waiters: new Set(),
      stateWaiters: new Set(),
      resultPromise,
      resolveResult,
      cleanupSettled: false,
      timedOut: false,
      forced: false,
      isCurrent,
      confirmMode,
    };
    closeAttemptsRef.current.set(sessionId, attempt);
    publishSessionCloseState(attempt, {
      phase: "closing",
      timeoutMs: DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
      cleanupPending: false,
      message: "Preparing to close session…",
    });

    void performSessionClose(sessionId, attempt, authoritativeSession).then(
      (closed) => {
        if (
          !attempt.cleanupPromise ||
          (attempt.cleanupSettled && !attempt.retainFailedCleanup)
        ) {
          retireSessionCloseAttempt(attempt);
        }
        attempt.resolveResult(closed);
      },
      (error) => {
        console.error("Session close failed:", error);
        retireSessionCloseAttempt(attempt);
        attempt.resolveResult(false);
      },
    );
    return resultPromise;
  };

  handleSessionCloseRef.current = handleSessionClose;

  /**
   * Close several tabs as one action. When any of them is still live, ask
   * once for the whole set, with the option to be asked about each tab
   * instead. Tabs with nothing running close without a prompt.
   */
  const handleSessionsClose = async (sessionIds: string[]): Promise<void> => {
    const targets = [...new Set(sessionIds)]
      .map((id) =>
        stateRef.current.sessions.find((candidate) => candidate.id === id),
      )
      .filter((session): session is ConnectionSession => Boolean(session));
    if (targets.length === 0) return;

    const hasLiveTarget = targets.some(
      (session) =>
        session.status !== "disconnected" && !hasNoLiveTransport(session),
    );
    if (targets.length === 1 || !hasLiveTarget) {
      await Promise.all(
        targets.map((session) => handleSessionClose(session.id)),
      );
      return;
    }

    const choice = await showBulkCloseDialog(targets);
    if (choice === "cancel") return;
    if (choice === "all") {
      await Promise.all(
        targets.map((session) =>
          handleSessionClose(session.id, undefined, undefined, "skip"),
        ),
      );
      return;
    }
    // One prompt at a time, in tab order; declining one keeps that tab only.
    for (const session of targets) {
      await handleSessionClose(session.id, undefined, undefined, "force");
    }
  };

  const behaviorWindowActionsRef = useRef<BehaviorWindowActionRuntime | null>(
    null,
  );
  if (!behaviorWindowActionsRef.current) {
    behaviorWindowActionsRef.current = new BehaviorWindowActionRuntime({
      getWindow: async (windowId) => {
        const isTauri =
          typeof window !== "undefined" &&
          Boolean(
            (window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__,
          );
        if (!isTauri) return undefined;
        const { getAllWindows } = await import("@tauri-apps/api/window");
        return (await getAllWindows()).find(
          (candidate) => candidate.label === windowId,
        );
      },
      activateSession: async (windowId, sessionId) => {
        const session = stateRef.current.sessions.find(
          (candidate) => candidate.id === sessionId,
        );
        if (!session) return false;
        const owner =
          session.layout?.isDetached && session.layout.windowId
            ? session.layout.windowId
            : "main";
        if (owner !== windowId) return false;
        if (windowId === "main") {
          setActiveSessionId(sessionId);
          return true;
        }
        const { emitTo } = await import("@tauri-apps/api/event");
        const { BEHAVIOR_ACTIVATE_SESSION_EVENT } =
          await import("../../utils/behavior/windowActions");
        await emitTo(windowId, BEHAVIOR_ACTIVATE_SESSION_EVENT, {
          windowId,
          sessionId,
        });
        return true;
      },
      closeSession: (sessionId) => handleSessionCloseRef.current(sessionId),
    });
  }

  const lifecycle = useSessionLifecycleEvents({
    sessions: state.sessions,
    connections: state.connections,
    activeSessionId,
    settingsManager,
    scriptEngine,
    showNotification,
    requestReconnect: (request) => requestReconnect(request),
    windowActions: behaviorWindowActionsRef.current,
    onTransition: sendSessionNotification,
  });

  const retrySessionClose = (sessionId: string): Promise<boolean> => {
    const attempt = closeAttemptsRef.current.get(sessionId);
    if (attempt?.retainFailedCleanup && isCurrentCloseAttempt(attempt)) {
      const current = stateRef.current.sessions.find(
        (candidate) => candidate.id === sessionId,
      );
      const closed = Boolean(
        current &&
        isSameSessionCloseActor(attempt.originalActor, current) &&
        removeCleanlyEndedRdpSession(sessionId, attempt),
      );
      if (closed) retireSessionCloseAttempt(attempt);
      return Promise.resolve(closed);
    }
    if (
      !attempt ||
      attempt.forced ||
      attempt.cleanupSettled ||
      !attempt.cleanupPromise
    ) {
      return Promise.resolve(false);
    }

    publishSessionCloseState(attempt, {
      phase: "closing",
      timeoutMs: DEFAULT_SESSION_CLOSE_TIMEOUT_MS,
      cleanupPending: true,
      message:
        "Checking the existing cleanup attempt; no second teardown was started…",
    });
    return waitForSessionCleanup(attempt);
  };

  const forceSessionClose = (sessionId: string, automatic = false): boolean => {
    const attempt = closeAttemptsRef.current.get(sessionId);
    if (attempt?.isCurrent?.() === false) {
      attempt.forced = true;
      retireSessionCloseAttempt(attempt);
      attempt.resolveResult(false);
      return false;
    }
    const session = stateRef.current.sessions.find(
      (candidate) => candidate.id === sessionId,
    );
    if (
      !attempt ||
      attempt.forced ||
      (!attempt.forceAvailable &&
        !(
          automatic &&
          attempt.autoForceCloseAt &&
          Date.now() >= attempt.autoForceCloseAt
        )) ||
      !session
    ) {
      return false;
    }

    if (!isSameSessionCloseActor(attempt.originalActor, session)) {
      attempt.forced = true;
      attempt.waiters.forEach((resolve) => resolve({ kind: "forced" }));
      attempt.waiters.clear();
      attempt.stateWaiters.forEach((resolve) => resolve());
      attempt.stateWaiters.clear();
      endingSessionIdsRef.current.delete(sessionId);
      retireSessionCloseAttempt(attempt);

      const warning = `Force close was refused because session "${session.name}" now belongs to a different or newer backend actor. The stale cleanup attempt was retired without recording or removing the current tab. Start a new close attempt for the current session.`;
      console.warn(warning, {
        originalActor: attempt.originalActor,
        currentActor: captureSessionCloseActor(session),
      });
      settingsManager.logAction(
        "warn",
        "Stale session force close refused",
        session.connectionId,
        warning,
        undefined,
        session.name,
      );
      void showAlert(warning);
      return false;
    }

    if (removeCleanlyEndedRdpSession(sessionId, attempt)) {
      retireSessionCloseAttempt(attempt);
      attempt.resolveResult(true);
      return true;
    }

    attempt.forced = true;
    attempt.waiters.forEach((resolve) => resolve({ kind: "forced" }));
    attempt.waiters.clear();
    attempt.stateWaiters.forEach((resolve) => resolve());
    attempt.stateWaiters.clear();
    retireSessionCloseAttempt(attempt);
    attempt.resolveResult(true);

    markSessionEnding(sessionId);
    pendingReconnectsRef.current.delete(sessionId);
    reconnectsInFlightRef.current.delete(sessionId);
    lifecycle.beginEnding(sessionId);

    const evidence = recordForcedSessionCleanupEvidence(
      session,
      attempt.attemptId,
    );
    const proofCount =
      (session.vpnLeaseBindings?.length ?? 0) +
      (session.vpnLeaseReleaseTombstones?.length ?? 0) +
      (session.vpnLeaseCleanupQuarantine?.proofs.length ?? 0);
    const backendSummary = session.backendSessionId
      ? ` Backend handle: ${session.backendSessionId}.`
      : " No backend handle was available.";
    const proofSummary =
      proofCount > 0
        ? ` ${proofCount} VPN cleanup proof record${proofCount === 1 ? " was" : "s were"} retained.`
        : " No VPN cleanup proof was present.";
    const persistenceSummary = evidence.persisted
      ? ` Local evidence record: ${evidence.record.id}.`
      : ` Local evidence persistence failed: ${evidence.error ?? "unknown storage error"}.`;
    const warning = `Session "${session.name}" was ${automatic ? "automatically force closed after one minute" : "force closed in the app after cleanup stopped responding"}. Backend cleanup was not confirmed and the remote session may still be running.${backendSummary}${proofSummary}${persistenceSummary}`;

    console.warn(warning, evidence.record);
    settingsManager.logAction(
      "warn",
      "Session force closed - cleanup unconfirmed",
      session.connectionId,
      `${warning} Evidence: ${JSON.stringify(evidence.record)}`,
      undefined,
      session.name,
    );

    connectionAdmission.releaseSession(sessionId);
    dispatch({ type: "REMOVE_SESSION", payload: sessionId });
    releaseUnusedConnectionResources(session);

    moveSelectionAfterSessionClose(sessionId);

    const isTauri =
      typeof window !== "undefined" &&
      Boolean((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__);
    if (isTauri && session.layout?.isDetached) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit("main-session-closed", { sessionId }))
        .catch((error) =>
          console.error("Failed to notify detached session window:", error),
        );
    }

    void showAlert(
      `${warning}\n\nThe tab and its frontend state were removed without claiming a clean shutdown. Verify the remote endpoint and VPN manager before reconnecting.`,
    );
    return true;
  };

  forceCloseDeadlineRef.current = (attempt) => {
    forceSessionClose(attempt.sessionId, true);
  };
  settleTerminalCloseRef.current = (attempt) => {
    const current = stateRef.current.sessions.find(
      (candidate) => candidate.id === attempt.sessionId,
    );
    if (
      !current ||
      (isSameSessionCloseActor(attempt.originalActor, current) &&
        removeCleanlyEndedRdpSession(attempt.sessionId, attempt))
    )
      retireSessionCloseAttempt(attempt);
  };

  const activeSession = state.sessions.find((s) => s.id === activeSessionId);

  const handleIntegrationSessionState = useCallback(
    (sessionId: string, event: IntegrationSessionStateEvent): void => {
      const current = stateRef.current.sessions.find(
        (candidate) => candidate.id === sessionId,
      );
      if (!current || !isIntegrationConnectionProtocol(current.protocol)) {
        return;
      }
      dispatch({
        type: "UPDATE_SESSION",
        payload: {
          ...current,
          status: event.status,
          errorMessage:
            event.status === "error" ? event.errorMessage : undefined,
          lastActivity: new Date(),
        },
      });
    },
    [dispatch],
  );

  /**
   * Restores a session from persisted data without creating a new one.
   * Used to restore sessions on page reload.
   * @param sessionData - Saved session data to restore.
   * @param connection - The connection definition.
   */
  const restoreSession = async (
    sessionData: PersistedConnectionSession,
    connection: Connection,
    options?: { adoptLive?: boolean },
  ) => {
    const settings = settingsManager.getSettings();
    const cleanupQuarantined = hasSessionVpnCleanupQuarantine(sessionData);
    const restoredProtocol = connection.protocol;

    // Restoring the same tab is idempotent, but different tab IDs may point to
    // the same saved connection. Only shared integration backends retain the
    // connection-level reuse guard. Read the ref rather than a stale closure.
    const existingSession = stateRef.current.sessions.find(
      (s) =>
        s.id === sessionData.id ||
        (isIntegrationConnectionProtocol(restoredProtocol) &&
          s.connectionId === sessionData.connectionId &&
          s.protocol === restoredProtocol &&
          s.status !== "disconnected" &&
          s.status !== "error"),
    );
    if (existingSession) {
      setActiveSessionId(existingSession.id);
      return;
    }

    // Restore the session with its original state
    const restoredSession: ConnectionSession = {
      id: sessionData.id,
      connectionId: sessionData.connectionId,
      ...(sessionData.ownerDatabaseId
        ? { ownerDatabaseId: sessionData.ownerDatabaseId }
        : {}),
      name: connection.name,
      // SessionViewer mounts a protocol client (SSH terminal, RDP, web, ...)
      // only for connecting/connected/reconnecting. A restored tab must
      // therefore start as "connecting": its own hook then adopts the live
      // backend session (replaying its buffer) or dials a new one. Restored
      // as "disconnected" it showed "Session ended" and never reattached.
      // Integration panels mount in any status and stay truthfully
      // disconnected until their own connection hook succeeds.
      status: cleanupQuarantined
        ? "error"
        : isIntegrationConnectionProtocol(restoredProtocol)
          ? "disconnected"
          : "connecting",
      startTime: sessionData.startTime
        ? new Date(sessionData.startTime)
        : new Date(),
      protocol: restoredProtocol,
      hostname: connectionEndpointHost(connection),
      reconnectAttempts: 0,
      maxReconnectAttempts: resolveConnectionRetryAttempts(
        connection.retryAttempts,
        settings.retryAttempts,
      ),
      // Only the boot reconciler sets adoptLive, after confirming the backend
      // session is still alive; the protocol hook then re-adopts it (SSH
      // replay / RDP attach) instead of dialling a new session.
      backendSessionId:
        cleanupQuarantined ||
        (options?.adoptLive &&
          sessionData.backendSessionId &&
          (restoredProtocol === "ssh" ||
            restoredProtocol === "rdp" ||
            restoredProtocol === "vnc" ||
            restoredProtocol === "telnet" ||
            restoredProtocol === "serial"))
          ? sessionData.backendSessionId
          : undefined,
      integration: isIntegrationConnectionProtocol(restoredProtocol)
        ? connection.integration
        : undefined,
      shellId: cleanupQuarantined ? sessionData.shellId : undefined,
      vpnLeaseOwnerId: sessionData.vpnLeaseOwnerId,
      vpnLeaseOwnerIds: sessionData.vpnLeaseOwnerIds,
      vpnLeaseBindings: sessionData.vpnLeaseBindings,
      vpnLeaseReleaseTombstones: sessionData.vpnLeaseReleaseTombstones,
      vpnLeaseCleanupQuarantine: sessionData.vpnLeaseCleanupQuarantine,
      errorMessage: cleanupQuarantined
        ? VPN_CLEANUP_QUARANTINE_ERROR
        : undefined,
      lifecycleRevision: (sessionData.lifecycleRevision ?? 0) + 1,
      lifecycleActorGeneration: (sessionData.lifecycleActorGeneration ?? 0) + 1,
      lifecycleWriterId: "main",
      zoomLevel: sessionData.zoomLevel,
      tabColor: sessionData.tabColor,
      group: sessionData.group,
      lastActivity: sessionData.lastActivity
        ? new Date(sessionData.lastActivity)
        : undefined,
    };

    endingSessionIdsRef.current.delete(restoredSession.id);
    dispatch({ type: "ADD_SESSION", payload: restoredSession });
    setActiveSessionId(restoredSession.id);

    if (cleanupQuarantined) return;

    await lifecycle.emitStarted(restoredSession, connection, {
      reason: "restore",
    });
    await lifecycle.emitInitialStatus(restoredSession, connection, {
      reason: "restore",
    });

    // Integration providers cannot recreate an opaque live client from a
    // backend handle after process reload. Their persisted instance reference
    // is restored above and the panel remains truthfully disconnected until
    // its real connection hook succeeds.
    if (!isIntegrationConnectionProtocol(restoredSession.protocol)) {
      await connectSession(restoredSession, connection);
    }
  };

  const confirmDialog = dialogState ? (
    <ConfirmDialog
      key={dialogState.id}
      isOpen={true}
      message={dialogState.message}
      title={dialogState.title}
      confirmText={dialogState.confirmText}
      secondaryAction={
        dialogState.secondary
          ? {
              label: dialogState.secondary.label,
              onClick: settleDialogSecondary,
            }
          : undefined
      }
      onConfirm={() => settleDialog(true)}
      onCancel={dialogState.showCancel ? () => settleDialog(false) : undefined}
      presentation="toast"
      autoFocusConfirm
    />
  ) : null;

  return {
    activeSessionId,
    setActiveSessionId,
    activeSession,
    handleConnect,
    handleReconnect,
    handleQuickConnect,
    handleSessionClose,
    handleSessionsClose,
    retrySessionClose,
    forceSessionClose,
    sessionCloseStates,
    restoreSession,
    handleIntegrationSessionState,
    emitWindowSignal: lifecycle.emitWindowSignal,
    confirmDialog,
  };
};
import {
  getRuntimeProtocolUnavailableMessage,
  loadRuntimeCapabilities,
} from "../../utils/runtime/runtimeCapabilities";
