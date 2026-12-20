import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { debugLog } from "../../utils/core/debugLogger";
import { signalMcpPointer } from "../window/mcpInputFeedback";
import {
  channelFailure,
  desktopEvents,
  useLiveMcpTab,
  useMcpVirtualFocus,
} from "../window/useLiveMcpTab";
import { captureSessionDatabaseAccess } from "../../utils/session/sessionDatabaseOwnership";
import { captureNativeCredentialTarget } from "../../utils/security/credentialTyping";
import {
  ConnectionSession,
  Connection,
  MAX_SESSION_VPN_LEASE_BINDINGS,
} from "../../types/connection/connection";
import {
  ClipboardDirection,
  RDPConnectionSettings,
  DEFAULT_RDP_SETTINGS,
} from "../../types/connection/connection";
import { mergeRdpSettings } from "../../utils/rdp/rdpSettingsMerge";
import { assertRdpBinaryIpcPreflight } from "../../utils/rdp/rdpBinaryIpcPreflight";
import { createRdpFrameDeliveryChannel } from "../../utils/rdp/rdpFrameDeliveryChannel";
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { ask, message, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { copySecretToClipboard } from "../../utils/security/credentialClipboard";
import { writeFile } from "@tauri-apps/plugin-fs";
import * as macroService from "../../utils/recording/macroService";
import { useConnections } from "../../contexts/useConnections";
import { useRuntimeCredentialVault } from "../security/useRuntimeCredentialVault";
import { useRuntimeVaultTotp } from "../security/useRuntimeVaultTotp";
import { withoutConnectionLocalCredentials } from "../../utils/security/runtimeCredentialVault";
import type { DatabaseCredentialFacets } from "../../types/security/databaseCredentialVault";
import { useSessionRenderActivity } from "../../contexts/SessionRenderActivityContext";
import { resolveRuntimeConnection } from "../../utils/session/runtimeConnectionRegistry";
import { useSettings } from "../../contexts/SettingsContext";
import { useToastContext } from "../../contexts/ToastContext";
import {
  verifyIdentity,
  trustIdentity,
  resolveEffectiveTrustPolicy,
  type CertIdentity,
  type TrustVerifyResult,
} from "../../utils/auth/trustStore";
import type { FrontendRendererType } from "../../components/rdp/rdpRenderers";
import {
  RdpFramePipeline,
  type FrameSchedulingMode,
} from "../../components/rdp/rdpFramePipeline";
import { useRdpFrameBackpressure } from "./useRdpFrameBackpressure";
import {
  RdpInputBackpressureError,
  RdpInputScheduler,
} from "../../utils/rdp/rdpInputScheduler";
import { useSessionFullscreen } from "../session/useSessionFullscreen";
import { mapClientPointToCanvas } from "../../utils/session/canvasCoordinates";
import { useSessionRecorder } from "../recording/useSessionRecorder";
import type {
  RDPStatusEvent,
  RDPPointerEvent,
  RDPStatsEvent,
  RdpCertFingerprintEvent,
  RDPTimingEvent,
  RDPLifecycleEvent,
  RdpH264RecoveryEvent,
  RdpSessionActivityResult,
} from "../../types/rdp/rdpEvents";
import { mouseButtonCode, keyToScancode } from "../../utils/rdp/rdpKeyboard";
import {
  formatRuntimeNetworkPathError,
  resolveRuntimeNetworkPath,
  type RuntimeNetworkPath,
} from "../../utils/network/resolveRuntimeNetworkPath";
import { connectSshTunnelTransport } from "../../utils/ssh/sshTunnelRuntime";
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
import {
  advanceSessionLifecycleAuthorityIfCurrent,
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
import {
  preserveForcedSessionCleanupEvidence,
  type ForcedSessionCleanupActor,
} from "../../utils/session/forcedSessionCleanupLedger";

const asImageDataArray = (data: Uint8ClampedArray): ImageDataArray =>
  data as Uint8ClampedArray<ArrayBuffer>;

const H264_RECOVERY_RETRY_MS = 2_000;
const H264_RECOVERY_RECONNECT_MS = 5_000;
const H264_RECOVERY_TERMINAL_MS = 5_000;
const MIN_RDP_VIEWPORT_DIMENSION = 100;

const resolveInitialDesktopSize = (
  display: NonNullable<RDPConnectionSettings["display"]> | undefined,
  container: HTMLDivElement | null,
): { width: number; height: number } => {
  const configured = {
    width: display?.width ?? 1920,
    height: display?.height ?? 1080,
  };
  if (!display?.resizeToWindow || !container) return configured;

  const rect = container.getBoundingClientRect();
  const width = Math.round(container.clientWidth || rect.width);
  const height = Math.round(container.clientHeight || rect.height);
  if (
    width <= MIN_RDP_VIEWPORT_DIMENSION ||
    height <= MIN_RDP_VIEWPORT_DIMENSION
  ) {
    return configured;
  }

  return { width, height };
};

interface RdpDesktopResizeRequest {
  backendSessionId: string;
  logicalSessionId: string;
  width: number;
  height: number;
  mode: "adaptive" | "fixed";
  generation: number;
}

interface RdpDesktopResizeCoordinator {
  inFlight: RdpDesktopResizeRequest | null;
  pending: RdpDesktopResizeRequest | null;
  awaitingNegotiation: RdpDesktopResizeRequest | null;
}

const createRdpFramePipeline = (
  settings: RDPConnectionSettings,
  onH264RecoveryStateChange: (event: RdpH264RecoveryEvent) => void,
  initiallyVisible = true,
): RdpFramePipeline => {
  const perf = settings.performance;
  const pipeline = new RdpFramePipeline({
    scheduling: (perf?.frameScheduling ?? "adaptive") as FrameSchedulingMode,
    tripleBuffering: perf?.tripleBuffering ?? true,
    targetFps: perf?.targetFps,
    onH264RecoveryStateChange,
  });
  pipeline.setVisibility(initiallyVisible);
  return pipeline;
};

interface VpnLeaseOwnerTracker {
  current: string | null;
  persisted: string | null;
  pending: Set<string>;
}

const MAX_TRACKED_VPN_LEASE_OWNERS = MAX_SESSION_VPN_LEASE_BINDINGS;

const trackedVpnLeaseOwnerIds = (tracker: VpnLeaseOwnerTracker): string[] => {
  const owners = new Set<string>(tracker.pending);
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
      "VPN cleanup is still pending for too many RDP attempts. Retry disconnect before reconnecting.",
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
      "VPN cleanup is still pending for too many RDP attempts. Retry disconnect before reconnecting.",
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

/** How long the viewer must stay dead before its tab is marked dead too. */
export const DEAD_VIEWER_SETTLE_MS = 2000;

// ─── Hook ────────────────────────────────────────────────────────────

export function useRDPClient(session: ConnectionSession) {
  const { isActive: isRenderActive } = useSessionRenderActivity();
  const mcpFocused = useMcpVirtualFocus(session.id);
  const connectionContext = useConnections();
  const connectionContextRef = useRef(connectionContext);
  connectionContextRef.current = connectionContext;
  const { state, dispatch } = connectionContext;
  const publishSessionUpdate = useCallback(
    (
      updatedSession: ConnectionSession,
      actor: ForcedSessionCleanupActor = updatedSession,
    ) => {
      const retained = preserveForcedSessionCleanupEvidence(
        updatedSession,
        actor,
      );
      if (retained) {
        if (!retained.persisted) {
          debugLog(
            `Late RDP cleanup evidence could not be saved: ${retained.error}`,
          );
        }
        return;
      }
      dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
    },
    [dispatch],
  );
  const { settings } = useSettings();
  const { toast } = useToastContext();

  // ─── Refs ──────────────────────────────────────────────────────────

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const magnifierCanvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  /** Stable ref for the configured renderer type (avoids stale closure in event listeners). */
  const frontendRendererTypeRef = useRef<FrontendRendererType>("auto");
  /** Accumulates fractional wheel deltas for smooth scrolling. */
  const wheelAccumRef = useRef({ v: 0, h: 0 });

  // ─── Derived values (needed before pipeline init) ─────────────────

  const connection = resolveRuntimeConnection(
    state.connections,
    session.connectionId,
  );
  const resolveVaultCredential = useRuntimeCredentialVault(session, connection);
  const vaultTotp = useRuntimeVaultTotp(session, connection);

  const rdpSettings: RDPConnectionSettings = useMemo(
    () => mergeRdpSettings(connection?.rdpSettings, settings.rdpDefaults),
    [connection?.rdpSettings, settings.rdpDefaults],
  );

  // ─── Frame pipeline (lives entirely outside React) ────────────────

  /** The pipeline owns the frame queue, render loop, renderer, and canvas
   *  context.  It never triggers React re-renders. */
  const frameRecoveryHandlerRef = useRef<(event: RdpH264RecoveryEvent) => void>(
    () => {},
  );
  const forwardFrameRecoveryRef = useRef((event: RdpH264RecoveryEvent) => {
    frameRecoveryHandlerRef.current(event);
  });
  const effectiveRenderActivityRef = useRef(
    isRenderActive &&
      (typeof document === "undefined" ||
        document.visibilityState !== "hidden"),
  );
  const pipelineRef = useRef<RdpFramePipeline | null>(null);
  if (!pipelineRef.current) {
    pipelineRef.current = createRdpFramePipeline(
      rdpSettings,
      forwardFrameRecoveryRef.current,
      effectiveRenderActivityRef.current,
    );
  }
  // Legacy compat shims so the rest of the hook can still reach these.
  // Always go through pipelineRef so we never read from a stale/destroyed pipeline.
  // Wrapped in useMemo so they are referentially stable across renders.
  const frameBufferRef = useMemo(
    () => ({
      get current() {
        return pipelineRef.current?.getFrameBuffer() ?? null;
      },
    }),
    [],
  );
  const rendererRef = useMemo(
    () => ({
      get current() {
        return pipelineRef.current?.getRenderer() ?? null;
      },
    }),
    [],
  );

  // ─── State ─────────────────────────────────────────────────────────

  const [isConnected, setIsConnected] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<
    "disconnected" | "connecting" | "connected" | "error" | "reconnecting"
  >("disconnected");
  const [statusMessage, setStatusMessage] = useState("");
  const [rdpSessionId, setRdpSessionId] = useState<string | null>(null);
  const [desktopSize, setDesktopSize] = useState({ width: 1920, height: 1080 });
  const desktopSizeRef = useRef(desktopSize);
  desktopSizeRef.current = desktopSize;
  const [pointerStyle, setPointerStyle] = useState<string>("default");
  const [stats, setStats] = useState<RDPStatsEvent | null>(null);
  const [lifecycle, setLifecycle] = useState<RDPLifecycleEvent | null>(null);
  const [magnifierActive, setMagnifierActive] = useState(false);
  // Sync magnifier state into the pipeline (outside React render cycle).
  pipelineRef.current?.setMagnifierActive(magnifierActive);
  const [magnifierPos, setMagnifierPos] = useState({ x: 0, y: 0 });
  const [certFingerprint, setCertFingerprint] = useState<string | null>(null);
  const [certIdentity, setCertIdentity] = useState<CertIdentity | null>(null);
  const [trustPrompt, setTrustPrompt] = useState<TrustVerifyResult | null>(
    null,
  );
  const [connectTiming, setConnectTiming] = useState<RDPTimingEvent | null>(
    null,
  );
  /** Which render backend the session is actually using (set from Rust event). */
  const [activeRenderBackend, setActiveRenderBackend] =
    useState<string>("webview");
  /** Which frontend renderer is actually active (may differ from config if fallback). */
  const [activeFrontendRenderer, setActiveFrontendRenderer] =
    useState<string>("canvas2d");

  const {
    pressureState: framePressureState,
    lastUpdate: frameBackpressureTelemetry,
    reset: resetFrameBackpressure,
  } = useRdpFrameBackpressure({
    sessionId: rdpSessionId,
    enabled: isConnected && !!rdpSessionId,
    getMetrics: () => pipelineRef.current?.getMetrics() ?? null,
    renderer: activeFrontendRenderer,
    isVisible: isRenderActive || mcpFocused,
    isDetached: !pipelineRef.current?.getCanvas(),
    sender: async (update) => {
      await invoke("rdp_report_frame_telemetry", {
        payload: {
          sessionId: update.sessionId,
          queuedFrames: update.queuedFrames,
          droppedFrames: update.droppedFrames,
          coalescedFrames: update.coalescedFrames,
          averageRenderMs: update.averageRenderMs,
          presentedFrames: update.presentedFrames,
          presentationEpoch: update.presentationEpoch,
          sampleSequence: update.sampleSequence,
          sampleTimeMs: update.sampleTimeMs,
          isVisible: update.isVisible,
        },
      });
    },
  });

  // Track current session ID for event filtering
  const sessionIdRef = useRef<string | null>(null);
  const sessionActivityGenerationRef = useRef(0);
  const sessionActivityIntentRef = useRef(0);
  const sessionActivityMountedRef = useRef(true);
  const lastRequestedActivityRef = useRef<{
    sessionId: string;
    active: boolean;
  } | null>(null);
  const activeRecoveryEpisodeRef = useRef<number | null>(null);
  const recoveryTimersRef = useRef<{
    retry: ReturnType<typeof setTimeout> | null;
    reconnect: ReturnType<typeof setTimeout> | null;
    terminal: ReturnType<typeof setTimeout> | null;
  }>({ retry: null, reconnect: null, terminal: null });
  const clearH264RecoveryTimers = useCallback(() => {
    const timers = recoveryTimersRef.current;
    if (timers.retry) clearTimeout(timers.retry);
    if (timers.reconnect) clearTimeout(timers.reconnect);
    if (timers.terminal) clearTimeout(timers.terminal);
    recoveryTimersRef.current = {
      retry: null,
      reconnect: null,
      terminal: null,
    };
    activeRecoveryEpisodeRef.current = null;
  }, []);
  const pendingRdpBackendCleanupRef = useRef(new Set<string>());
  const pendingRdpBackendOwnersRef = useRef(new Map<string, string>());
  const protectedVpnLeaseOwnersRef = useRef(new Set<string>());
  // VPN ownership persists with a backend RDP session so a view-only unmount
  // can reattach without tearing down the path that session still needs.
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
  // Tracks an SSH local-forward tunnel established for an imported mRemoteNG
  // SSH-tunnel/jump connection (RDP-through-SSH). Holds the backend SSH session
  // id and the RDP tunnel id so they can be torn down on disconnect/unmount.
  // Null when the RDP connection is direct (no imported tunnel layer).
  const rdpTunnelRef = useRef<{
    sshSessionId: string;
    tunnelId: string;
  } | null>(null);
  // Stable indirection so callbacks defined before teardownRdpTunnel (handleDisconnect,
  // cleanup) can trigger tunnel teardown without a temporal-dead-zone reference.
  const teardownRdpTunnelRef = useRef<() => Promise<void>>(() =>
    Promise.resolve(),
  );
  // Generation counter to detect stale async continuations (StrictMode double-mount).
  // Each initializeRDPConnection call increments this; after every await, we check
  // if it still matches to avoid overwriting state from a newer init.
  const initGenRef = useRef(0);
  const desktopResizeEffectGenerationRef = useRef(0);
  const desktopResizeCoordinatorRef = useRef<RdpDesktopResizeCoordinator>({
    inFlight: null,
    pending: null,
    awaitingNegotiation: null,
  });
  const desktopResizePumpRef = useRef<() => void>(() => undefined);
  desktopResizePumpRef.current = () => {
    const coordinator = desktopResizeCoordinatorRef.current;
    if (coordinator.inFlight || !coordinator.pending) return;

    const request = coordinator.pending;
    coordinator.pending = null;
    if (
      sessionIdRef.current !== request.backendSessionId ||
      sessionRef.current.id !== request.logicalSessionId ||
      desktopResizeEffectGenerationRef.current !== request.generation
    )
      return;
    coordinator.inFlight = request;
    void invoke<{ width: number; height: number }>("rdp_set_desktop_size", {
      sessionId: request.backendSessionId,
      width: request.width,
      height: request.height,
    })
      .then((written) => {
        // The receipt confirms a Display Control transport write, not server
        // negotiation. A later connected status is
        // authoritative for the dimensions negotiated during reactivation.
        if (
          sessionIdRef.current === request.backendSessionId &&
          sessionRef.current.id === request.logicalSessionId &&
          desktopResizeEffectGenerationRef.current === request.generation &&
          written
        ) {
          desktopResizeCoordinatorRef.current.awaitingNegotiation = {
            ...request,
            width: written.width,
            height: written.height,
          };
        }
      })
      .catch((error) => {
        if (
          sessionIdRef.current === request.backendSessionId &&
          sessionRef.current.id === request.logicalSessionId &&
          desktopResizeEffectGenerationRef.current === request.generation
        ) {
          debugLog(`Desktop resize sync error: ${error}`);
          setStatusMessage(
            "Remote desktop resize could not be confirmed. Showing the last negotiated resolution.",
          );
        }
      })
      .finally(() => {
        const current = desktopResizeCoordinatorRef.current;
        if (current.inFlight === request) current.inFlight = null;
        if (current.pending) desktopResizePumpRef.current();
      });
  };

  // Session recording
  const {
    state: recState,
    startRecording,
    stopRecording,
    pauseRecording,
    resumeRecording,
    getRecordingDetails,
  } = useSessionRecorder(canvasRef);

  const recordingErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (recState.error && recState.error !== recordingErrorRef.current) {
      toast.error(recState.error, 5000);
    }
    recordingErrorRef.current = recState.error;
  }, [recState.error, toast]);

  const magnifierEnabled = rdpSettings.display?.magnifierEnabled ?? false;
  const [magnifierZoomOverride, setMagnifierZoomOverride] = useState<
    number | null
  >(null);
  const magnifierZoom =
    magnifierZoomOverride ?? rdpSettings.display?.magnifierZoom ?? 3;
  const setMagnifierZoom = useCallback((z: number) => {
    setMagnifierZoomOverride(Math.max(2, Math.min(8, z)));
  }, []);
  const [magnifierCorner, setMagnifierCorner] = useState<
    "bottom-right" | "bottom-left" | "top-right" | "top-left"
  >("bottom-right");
  const [magnifierPipSize, setMagnifierPipSize] = useState(280);

  // Refs for values used inside stable event listeners / connection effect.
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const sessionRef = useRef(session);
  const activeRdpActorSessionRef = useRef<{
    backendSessionId: string;
    session: ConnectionSession;
  } | null>(null);
  // Captured at attach/connect, independently of incoming cleanup snapshots.
  const rdpStatusAuthorityRef = useRef<{
    backendSessionId: string;
    generation: number;
    writerId: string;
  } | null>(null);
  const incomingCleanupQuarantineRef = useRef(
    session.vpnLeaseCleanupQuarantine,
  );
  incomingCleanupQuarantineRef.current = session.vpnLeaseCleanupQuarantine;
  useEffect(() => {
    const current = sessionRef.current;
    const settled = settledVpnLeaseOwnersRef.current;
    const incomingOwnerIds = sessionVpnLeaseOwnerIds(session).filter(
      (ownerId) => !settled.has(ownerId),
    );
    const incomingBindings = (session.vpnLeaseBindings ?? []).filter(
      (binding) => !settled.has(binding.ownerId),
    );
    // A parent/webview can briefly render the legacy owner fields before the
    // binding dispatch lands. Preserve only local bindings for those same
    // still-live owners; never resurrect an owner already settled locally.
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
    const mergedSession: ConnectionSession = {
      ...current,
      ...session,
      backendSessionId:
        session.backendSessionId ??
        (carriedBindings.length > 0 ? current.backendSessionId : undefined),
      vpnLeaseOwnerId: primaryOwnerId,
      vpnLeaseOwnerIds: ownerIds.length > 0 ? ownerIds : undefined,
      vpnLeaseBindings: bindings.length > 0 ? bindings : undefined,
    };
    sessionRef.current = mergedSession;
    const activeActor = activeRdpActorSessionRef.current;
    if (
      activeActor &&
      session.backendSessionId === activeActor.backendSessionId
    ) {
      activeRdpActorSessionRef.current = {
        backendSessionId: activeActor.backendSessionId,
        session: mergedSession,
      };
    }
  }, [session]);
  const rdpSettingsRef = useRef(rdpSettings);
  rdpSettingsRef.current = rdpSettings;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // Live connection-store snapshot for chain/tunnel resolution inside the
  // stable (deps: []) tunnel-establishment callback.
  const connectionsRef = useRef(state.connections);
  connectionsRef.current = state.connections;
  // Keep the renderer type ref in sync with the resolved settings
  frontendRendererTypeRef.current = (rdpSettings.performance
    ?.frontendRenderer ?? "auto") as FrontendRendererType;

  const mouseEnabled = rdpSettings.input?.mouseEnabled ?? true;
  const keyboardEnabled = rdpSettings.input?.keyboardEnabled ?? true;
  const scrollSpeed = rdpSettings.input?.scrollSpeed ?? 1.0;
  const smoothScroll = rdpSettings.input?.smoothScroll ?? true;
  const localCursorMode = rdpSettings.input?.localCursor ?? "remote";

  const perfLabel =
    rdpSettings.performance?.connectionSpeed ?? "broadband-high";
  const audioEnabled = (rdpSettings.audio?.playbackMode ?? "local") === "local";
  const clipboardEnabled = rdpSettings.deviceRedirection?.clipboard ?? true;
  const clipboardDirection =
    rdpSettings.deviceRedirection?.clipboardDirection ?? "bidirectional";
  const clipboardCanSendToRemote =
    clipboardEnabled &&
    (clipboardDirection === "bidirectional" ||
      clipboardDirection === "client-to-server");
  const clipboardCanReceiveFromRemote =
    clipboardEnabled &&
    (clipboardDirection === "bidirectional" ||
      clipboardDirection === "server-to-client");
  const colorDepth = rdpSettings.display?.colorDepth ?? 32;

  const isCanvasReleaseCombo = useCallback(
    (event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey">) => {
      return (
        event.ctrlKey &&
        event.altKey &&
        (event.code === "End" || event.key === "End")
      );
    },
    [],
  );

  const isClipboardDirectionEnabled = useCallback(
    (direction: ClipboardDirection) => {
      const current =
        rdpSettingsRef.current.deviceRedirection?.clipboardDirection ??
        "bidirectional";
      const enabled =
        rdpSettingsRef.current.deviceRedirection?.clipboard ?? true;
      if (!enabled) return false;
      return current === "bidirectional" || current === direction;
    },
    [],
  );

  const clipboardOwnerGenerationRef = useRef(0);
  const clipboardRenderActiveRef = useRef(isRenderActive);
  if (clipboardRenderActiveRef.current !== isRenderActive)
    clipboardOwnerGenerationRef.current++;
  clipboardRenderActiveRef.current = isRenderActive;
  const clipboardLifetimeRef = useRef(0);
  const clipboardMountedRef = useRef(false);
  const clipboardPolicyTailRef = useRef<Promise<void>>(Promise.resolve());
  const clipboardPolicyRef = useRef({ key: "", generation: 0 });
  const clipboardPolicyKey = `${clipboardEnabled}:${clipboardDirection}`;
  if (clipboardPolicyRef.current.key !== clipboardPolicyKey)
    clipboardPolicyRef.current = {
      key: clipboardPolicyKey,
      generation: clipboardPolicyRef.current.generation + 1,
    };
  type ClipboardActor = NonNullable<typeof rdpStatusAuthorityRef.current>;
  const clipboardAppliedRef = useRef<{
    actor: ClipboardActor;
    generation: number;
  } | null>(null);
  const [clipboardPolicyStatus, setClipboardPolicyStatus] = useState<
    "pending" | "ready" | "error"
  >("pending");
  const [clipboardPasteBusy, setClipboardPasteBusy] = useState(false);
  const clipboardPasteRef = useRef<{
    actor: ClipboardActor;
    inputQueued: boolean;
    finish: (message?: string, type?: "success" | "error") => void;
  } | null>(null);
  const clipboardWriteTailRef = useRef<Promise<void>>(Promise.resolve());
  const clipboardCopyRef = useRef<{
    actor: ClipboardActor;
    toastId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const finishClipboardCopy = useCallback(
    (
      copy: NonNullable<typeof clipboardCopyRef.current>,
      message?: string,
      type: "success" | "error" = "error",
    ) => {
      if (clipboardCopyRef.current !== copy) return;
      clipboardCopyRef.current = null;
      clearTimeout(copy.timer);
      if (message) {
        toast.update(copy.toastId, { type, message });
      } else {
        toast.remove(copy.toastId);
      }
    },
    [toast],
  );
  const remoteClipboardRef = useRef<{
    actor: ClipboardActor;
    generation: number;
    requested: number;
  } | null>(null);
  const clipboardSuppressedKeysRef = useRef(new Set<string>());
  const clipboardPhysicalModifiersRef = useRef(
    new Map<string, { scancode: number; extended: boolean }>(),
  );
  const clipboardModifierActorRef = useRef<ClipboardActor | null>(null);
  const isClipboardActorCurrent = useCallback((actor: ClipboardActor) => {
    const current = sessionRef.current;
    return (
      clipboardMountedRef.current &&
      sessionIdRef.current === actor.backendSessionId &&
      rdpStatusAuthorityRef.current === actor &&
      current.backendSessionId === actor.backendSessionId &&
      current.status === "connected" &&
      getSessionLifecycleActorGeneration(current) === actor.generation &&
      getSessionLifecycleWriterId(current) === actor.writerId
    );
  }, []);
  const releaseClipboardModifiers = useCallback(() => {
    const held = [...clipboardPhysicalModifiersRef.current.values()];
    clipboardPhysicalModifiersRef.current.clear();
    const actor = rdpStatusAuthorityRef.current;
    if (
      held.length &&
      actor &&
      clipboardModifierActorRef.current === actor &&
      isClipboardActorCurrent(actor)
    )
      inputSchedulerRef.current?.enqueue(
        held.map((key) => ({
          type: "KeyboardKey",
          scancode: key.scancode,
          extended: key.extended,
          pressed: false,
        })),
        true,
      );
  }, [isClipboardActorCurrent]);
  useEffect(() => {
    clipboardMountedRef.current = true;
    const lifetime = ++clipboardLifetimeRef.current;
    const blur = () => {
      clipboardOwnerGenerationRef.current++;
      releaseClipboardModifiers();
      const copy = clipboardCopyRef.current;
      if (copy) {
        finishClipboardCopy(copy, "Remote clipboard copy was interrupted.");
      }
      clipboardPasteRef.current?.finish("Clipboard paste was interrupted.");
    };
    const changed = (event: Event) => {
      if (event.type === "blur") blur();
      else clipboardOwnerGenerationRef.current++;
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") blur();
    };
    window.addEventListener("blur", changed);
    window.addEventListener("focus", changed);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      releaseClipboardModifiers();
      clipboardMountedRef.current = false;
      window.removeEventListener("blur", changed);
      window.removeEventListener("focus", changed);
      document.removeEventListener("visibilitychange", hidden);
      clipboardLifetimeRef.current = lifetime + 1;
      clipboardPasteRef.current?.finish();
      clipboardPasteRef.current = null;
      const copy = clipboardCopyRef.current;
      if (copy) finishClipboardCopy(copy);
    };
  }, [finishClipboardCopy, releaseClipboardModifiers]);
  const clipboardHasActiveOwner = useCallback(
    () =>
      clipboardRenderActiveRef.current &&
      document.visibilityState !== "hidden" &&
      document.hasFocus(),
    [],
  );
  const isClipboardAllowed = useCallback(
    (direction: ClipboardDirection, actor: ClipboardActor) =>
      isClipboardActorCurrent(actor) &&
      clipboardHasActiveOwner() &&
      isClipboardDirectionEnabled(direction) &&
      clipboardAppliedRef.current?.actor === actor &&
      clipboardAppliedRef.current.generation ===
        clipboardPolicyRef.current.generation,
    [
      isClipboardActorCurrent,
      clipboardHasActiveOwner,
      isClipboardDirectionEnabled,
    ],
  );
  useEffect(() => {
    const copy = clipboardCopyRef.current;
    if (copy && !isClipboardAllowed("server-to-client", copy.actor)) {
      finishClipboardCopy(copy, "Remote clipboard copy was interrupted.");
    }
    const paste = clipboardPasteRef.current;
    if (paste && !isClipboardAllowed("client-to-server", paste.actor)) {
      paste.finish("Clipboard paste was interrupted.");
    }
  }, [
    clipboardPolicyKey,
    finishClipboardCopy,
    isClipboardAllowed,
    isConnected,
    isRenderActive,
    rdpSessionId,
  ]);

  useEffect(() => {
    clipboardAppliedRef.current = null;
    setClipboardPolicyStatus("pending");
    const actor = rdpStatusAuthorityRef.current;
    const pendingPaste = clipboardPasteRef.current;
    pendingPaste?.finish("Clipboard paste was interrupted.");
    // Once paste keys entered the scheduler, hold singleflight until they
    // settle. A policy flip must not let a new offer overtake those keys.
    if (
      !pendingPaste?.inputQueued ||
      pendingPaste.actor !== actor ||
      !isConnected
    ) {
      clipboardPasteRef.current = null;
      setClipboardPasteBusy(false);
    }
    if (!isConnected || clipboardModifierActorRef.current !== actor) {
      clipboardPhysicalModifiersRef.current.clear();
      clipboardModifierActorRef.current = actor;
    }
    if (!isConnected || !actor || !isClipboardActorCurrent(actor)) return;
    const generation = clipboardPolicyRef.current.generation;
    let disposed = false;
    const applied = clipboardPolicyTailRef.current.then(async () => {
      if (
        disposed ||
        !isClipboardActorCurrent(actor) ||
        generation !== clipboardPolicyRef.current.generation
      )
        return;
      await invoke("rdp_toggle_feature", {
        sessionId: actor.backendSessionId,
        feature: "clipboard",
        enabled: clipboardEnabled,
        direction: clipboardDirection,
      });
    });
    clipboardPolicyTailRef.current = applied.catch(() => {});
    void applied
      .then(() => {
        if (
          disposed ||
          !isClipboardActorCurrent(actor) ||
          generation !== clipboardPolicyRef.current.generation
        )
          return;
        clipboardAppliedRef.current = { actor, generation };
        setClipboardPolicyStatus("ready");
      })
      .catch(() => {
        if (
          disposed ||
          !isClipboardActorCurrent(actor) ||
          generation !== clipboardPolicyRef.current.generation
        )
          return;
        setClipboardPolicyStatus("error");
        toast.warning(
          "RDP clipboard settings could not be applied. Reconnect this session.",
        );
      });
    return () => {
      disposed = true;
    };
  }, [
    isConnected,
    rdpSessionId,
    clipboardEnabled,
    clipboardDirection,
    isClipboardActorCurrent,
    toast,
  ]);

  const refreshRemoteClipboard = useCallback(() => {
    const actor = rdpStatusAuthorityRef.current;
    if (!actor || !isClipboardAllowed("server-to-client", actor)) return;
    void invoke("rdp_clipboard_paste", {
      sessionId: actor.backendSessionId,
    }).catch(() => {
      if (isClipboardAllowed("server-to-client", actor))
        toast.warning("Remote clipboard could not be requested.");
    });
  }, [isClipboardAllowed, toast]);
  useEffect(() => {
    refreshRemoteClipboard();
    window.addEventListener("focus", refreshRemoteClipboard);
    document.addEventListener("visibilitychange", refreshRemoteClipboard);
    return () => {
      window.removeEventListener("focus", refreshRemoteClipboard);
      document.removeEventListener("visibilitychange", refreshRemoteClipboard);
    };
  }, [
    isRenderActive,
    rdpSessionId,
    clipboardPolicyStatus,
    refreshRemoteClipboard,
  ]);

  const releaseVpnLeaseOwner = useCallback(
    async (ownerId: string): Promise<boolean> => {
      const existing = vpnLeaseReleasesRef.current.get(ownerId);
      if (existing) return existing;

      const release = (async (): Promise<boolean> => {
        try {
          const result = await releaseSessionVpnLeases(ownerId);
          const cleanupError = vpnLeaseCleanupError(result);
          if (cleanupError) {
            toast.warning(`VPN cleanup needs attention: ${cleanupError}`, 5000);
          }
          return !cleanupError;
        } catch (error) {
          debugLog(`VPN lease release failed for ${ownerId}: ${error}`);
          toast.warning(
            "VPN cleanup failed; it will be retried on the next disconnect",
            5000,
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
    [toast],
  );

  const settleVpnLeaseOwner = useCallback(
    async (ownerId: string): Promise<boolean> => {
      const tracked = vpnLeaseOwnersRef.current;
      if (!trackedVpnLeaseOwnerIds(tracked).includes(ownerId)) {
        return true;
      }

      const confirmed = await releaseVpnLeaseOwner(ownerId);
      const tracker = vpnLeaseOwnersRef.current;
      if (!confirmed) {
        trackPendingVpnLeaseOwner(tracker, ownerId);
        const updatedSession = {
          ...sessionRef.current,
          ...persistTrackedVpnLeaseOwners(tracker),
        };
        sessionRef.current = updatedSession;
        publishSessionUpdate(updatedSession);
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
      publishSessionUpdate(updatedSession);
      return true;
    },
    [publishSessionUpdate, releaseVpnLeaseOwner],
  );

  // ─── Handlers ──────────────────────────────────────────────────────

  const handleScreenshot = useCallback(async () => {
    const sid = session.backendSessionId || rdpSessionId;
    if (!sid || desktopSize.width === 0) return;
    try {
      const filePath = await saveDialog({
        defaultPath: `screenshot-${session.name || "rdp"}-${Date.now()}.png`,
        filters: [
          { name: "PNG Image", extensions: ["png"] },
          { name: "JPEG Image", extensions: ["jpg", "jpeg"] },
          { name: "BMP Image", extensions: ["bmp"] },
        ],
      });
      if (filePath) {
        await invoke("rdp_save_screenshot", { sessionId: sid, filePath });
        toast.success("Screenshot saved to file");
      }
    } catch (error) {
      console.error("Screenshot failed:", error);
      toast.error("Screenshot failed. Check the console for details.");
    }
  }, [session, rdpSessionId, desktopSize, toast]);

  const handleScreenshotToClipboard = useCallback(async () => {
    if (desktopSize.width === 0) return;
    try {
      const fb = frameBufferRef.current;
      const canvas = canvasRef.current;

      const tmpCanvas = document.createElement("canvas");
      tmpCanvas.width = desktopSize.width;
      tmpCanvas.height = desktopSize.height;
      const tmpCtx = tmpCanvas.getContext("2d");
      if (!tmpCtx) return;

      if (fb && fb.hasPainted && canvas) {
        fb.syncFromVisible(canvas);
        tmpCtx.drawImage(fb.offscreen, 0, 0);
      } else if (canvas) {
        tmpCtx.drawImage(canvas, 0, 0);
      } else {
        return;
      }

      const blob = await new Promise<Blob | null>((resolve) =>
        tmpCanvas.toBlob(resolve, "image/png"),
      );
      if (blob) {
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": blob }),
        ]);
        toast.success("Screenshot copied to clipboard");
      } else {
        toast.error("Screenshot failed: could not capture canvas");
      }
    } catch (error) {
      console.error("Screenshot to clipboard failed:", error);
      toast.error("Failed to copy screenshot to clipboard");
    }
  }, [desktopSize, toast, frameBufferRef]);

  const shareScreenshotWithMcp = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return;
    try {
      const thumbnail = document.createElement("canvas");
      const scale = Math.min(1, 1280 / Math.max(canvas.width, canvas.height));
      thumbnail.width = Math.max(1, Math.round(canvas.width * scale));
      thumbnail.height = Math.max(1, Math.round(canvas.height * scale));
      const context = thumbnail.getContext("2d");
      if (!context) return;
      context.drawImage(canvas, 0, 0, thumbnail.width, thumbnail.height);
      const data = thumbnail.toDataURL("image/jpeg", 0.8).split(",")[1];
      if (!data) return;
      if (
        !(await ask(
          "Share one screenshot of this RDP session? The MCP client needs the one-time code and has 60 seconds to retrieve it.",
          { title: "Share RDP screenshot", kind: "warning" },
        ))
      )
        return;
      const code = await invoke<string>("mcp_share_rdp_snapshot", { data });
      const copied = await copySecretToClipboard(code, "secret");
      if (copied.ok) {
        toast.success(
          "One-time screenshot code copied. Give it to the intended MCP client.",
        );
      } else {
        await message(`Give this code to the intended MCP client: ${code}`, {
          title: "RDP screenshot share code",
        });
      }
    } catch (error) {
      toast.error(
        typeof error === "string"
          ? error
          : "Could not share the screenshot with MCP.",
      );
    }
  }, [toast]);

  const handleStartRecording = useCallback(
    (format: string) => {
      if (startRecording(format)) toast.info("Recording started", 2000);
    },
    [startRecording, toast],
  );

  const handlePauseRecording = useCallback(() => {
    pauseRecording();
    toast.warning("Recording paused", 2000);
  }, [pauseRecording, toast]);

  const handleResumeRecording = useCallback(() => {
    resumeRecording();
    toast.info("Recording resumed", 2000);
  }, [resumeRecording, toast]);

  const handleStopRecording = useCallback(async () => {
    const blob = await stopRecording();
    if (!blob) return;
    try {
      const recorded = getRecordingDetails();
      if (recorded?.limit && !recState.limitReached) {
        toast.warning(
          recorded.limit.replace("was saved", "is being saved"),
          5000,
        );
      }
      const format = recState.format || "webm";
      const connName = connection?.name || session.name || "RDP";
      const host = session.hostname;
      const name = `${connName} - ${new Date().toLocaleString()}`;

      const saved = await macroService.blobToRdpRecording(blob, {
        name,
        connectionId: session.connectionId,
        connectionName: connName,
        host,
        durationMs: recorded?.durationMs ?? recState.duration * 1000,
        format,
        width: recorded?.width ?? desktopSize.width,
        height: recorded?.height ?? desktopSize.height,
      });
      await macroService.saveRdpRecording(saved);

      // Enforce max recordings limit
      const maxRecordings = settings.rdpRecording?.maxStoredRdpRecordings ?? 50;
      if (maxRecordings > 0) {
        await macroService.trimRdpRecordings(maxRecordings);
      }

      toast.success("Recording saved to library", 3000);
    } catch (error) {
      console.error("Recording save failed:", error);
      toast.error("Failed to save recording", 3000);
    }
  }, [
    stopRecording,
    getRecordingDetails,
    recState.limitReached,
    recState.format,
    recState.duration,
    session,
    connection,
    desktopSize,
    settings.rdpRecording,
    toast,
  ]);

  useEffect(() => {
    if (!recState.limitReached) return;
    toast.warning(
      recState.limitReached.replace("was saved", "is being saved"),
      5000,
    );
    void handleStopRecording();
  }, [recState.limitReached, handleStopRecording, toast]);

  const handleDisconnect = useCallback(async () => {
    clearH264RecoveryTimers();
    initGenRef.current++; // abort any in-flight init
    const sid = sessionIdRef.current;
    const disconnectActor = { ...sessionRef.current };
    const backendSessionIds = [
      ...new Set(
        [
          ...sessionVpnBackendIds(sessionRef.current, "rdp"),
          ...pendingRdpBackendCleanupRef.current,
          sid,
          sessionRef.current.backendSessionId,
        ].filter((sessionId): sessionId is string => Boolean(sessionId)),
      ),
    ];
    for (const backendSessionId of backendSessionIds) {
      const cleanupActor = { ...disconnectActor, backendSessionId };
      const pendingOwnerId =
        pendingRdpBackendOwnersRef.current.get(backendSessionId);
      if (pendingOwnerId) {
        try {
          const correlated = withSessionVpnLeaseBinding(sessionRef.current, {
            ownerId: pendingOwnerId,
            backendSessionId,
            protocol: "rdp",
            status: "cleanup-pending",
          });
          sessionRef.current = correlated;
          publishSessionUpdate(correlated, cleanupActor);
        } catch (bindingError) {
          setConnectionStatus("error");
          setStatusMessage(String(bindingError));
          return false;
        }
      }

      const cleanup = await cleanupSessionVpnBackend({
        sessions: [sessionRef.current],
        protocol: "rdp",
        backendSessionId,
        closeBackend: () =>
          invoke("disconnect_rdp", { sessionId: backendSessionId }),
        onSessionsUpdated: ([updatedSession]) => {
          if (!updatedSession) return;
          sessionRef.current = updatedSession;
          const ownerIds = sessionVpnLeaseOwnerIds(updatedSession);
          const primary = updatedSession.vpnLeaseOwnerId ?? ownerIds[0] ?? null;
          vpnLeaseOwnersRef.current = {
            current: primary,
            persisted: primary,
            pending: new Set(ownerIds.filter((ownerId) => ownerId !== primary)),
          };
          publishSessionUpdate(updatedSession, cleanupActor);
        },
      });
      cleanup.releasedOwnerIds.forEach((ownerId) => {
        settledVpnLeaseOwnersRef.current.add(ownerId);
        safeBackendlessVpnLeaseOwnersRef.current.delete(ownerId);
      });
      if (!cleanup.backendClosed) {
        pendingRdpBackendCleanupRef.current.add(backendSessionId);
      } else {
        pendingRdpBackendCleanupRef.current.delete(backendSessionId);
        if (pendingOwnerId) {
          protectedVpnLeaseOwnersRef.current.delete(pendingOwnerId);
          pendingRdpBackendOwnersRef.current.delete(backendSessionId);
        }
      }
      if (
        !cleanup.backendClosed ||
        cleanup.failures.length > 0 ||
        cleanup.blockedReason
      ) {
        const message =
          cleanup.sessions[0]?.errorMessage ??
          cleanup.blockedReason ??
          "RDP cleanup could not be completed. Retry disconnect.";
        debugLog(message);
        setConnectionStatus("error");
        setStatusMessage(message);
        return false;
      }
      if (sessionIdRef.current === backendSessionId) {
        sessionIdRef.current = null;
      }
    }
    // Tear down any imported-mRemoteNG SSH tunnel backing this session.
    await teardownRdpTunnelRef.current();
    let backendlessClean = true;
    for (const ownerId of [...safeBackendlessVpnLeaseOwnersRef.current]) {
      if (!(await settleVpnLeaseOwner(ownerId))) backendlessClean = false;
    }
    const vpnClean =
      backendlessClean &&
      sessionVpnLeaseOwnerIds(sessionRef.current).length === 0;
    sessionIdRef.current = null;
    setRdpSessionId(null);
    setIsConnected(false);
    const cleanupMessage = vpnClean
      ? undefined
      : "RDP disconnected, but VPN cleanup needs attention. Disconnect again to retry.";
    setConnectionStatus(vpnClean ? "disconnected" : "error");
    setStatusMessage(cleanupMessage ?? "Disconnected by user");
    const updatedSession = {
      ...sessionRef.current,
      backendSessionId: undefined,
      status: vpnClean ? ("disconnected" as const) : ("error" as const),
      errorMessage: cleanupMessage,
      ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
    };
    sessionRef.current = updatedSession;
    publishSessionUpdate(updatedSession, disconnectActor);
    pipelineRef.current!.destroy();
    pipelineRef.current = createRdpFramePipeline(
      rdpSettingsRef.current,
      forwardFrameRecoveryRef.current,
      effectiveRenderActivityRef.current,
    );
    return vpnClean;
  }, [clearH264RecoveryTimers, publishSessionUpdate, settleVpnLeaseOwner]);

  const handleCopyToClipboard = useCallback(async () => {
    const actor = rdpStatusAuthorityRef.current;
    if (
      !actor ||
      clipboardCopyRef.current ||
      !isClipboardAllowed("server-to-client", actor)
    )
      return;
    const copy = {
      actor,
      toastId: toast.loading("Copying remote clipboard…"),
      timer: setTimeout(() => {
        finishClipboardCopy(copy, "Remote clipboard copy timed out.");
      }, 10_000),
    };
    clipboardCopyRef.current = copy;
    try {
      await invoke("rdp_clipboard_paste", {
        sessionId: actor.backendSessionId,
      });
    } catch {
      finishClipboardCopy(copy, "Remote clipboard could not be requested.");
    }
  }, [finishClipboardCopy, isClipboardAllowed, toast]);

  const handlePasteFromClipboard = useCallback(
    async (shortcut: "ctrl-v" | "shift-insert" = "ctrl-v") => {
      const actor = rdpStatusAuthorityRef.current;
      if (
        !actor ||
        !isClipboardAllowed("client-to-server", actor) ||
        rdpSettingsRef.current.input?.keyboardEnabled === false ||
        clipboardPasteRef.current ||
        !inputSchedulerRef.current?.canAcceptInput()
      )
        return;
      const toastId = toast.loading("Pasting from clipboard…");
      let finished = false;
      const operation = {
        actor,
        inputQueued: false,
        finish(message?: string, type: "success" | "error" = "error") {
          if (finished) return;
          finished = true;
          if (message) toast.update(toastId, { type, message });
          else toast.remove(toastId);
        },
      };
      clipboardPasteRef.current = operation;
      setClipboardPasteBusy(true);
      const generation = clipboardPolicyRef.current.generation;
      const lifetime = clipboardLifetimeRef.current;
      const ownership = clipboardOwnerGenerationRef.current;
      const current = () =>
        clipboardPasteRef.current === operation &&
        lifetime === clipboardLifetimeRef.current &&
        ownership === clipboardOwnerGenerationRef.current &&
        generation === clipboardPolicyRef.current.generation &&
        isClipboardAllowed("client-to-server", actor) &&
        rdpSettingsRef.current.input?.keyboardEnabled !== false &&
        inputSchedulerRef.current?.canAcceptInput();
      try {
        const text = await navigator.clipboard.readText();
        if (!current()) return;
        // Native resolves only after this exact actor has published the offer
        // through negotiated CLIPRDR. Rejection must never become key injection.
        await invoke("rdp_clipboard_copy", {
          sessionId: actor.backendSessionId,
          text,
        });
        if (!current()) return;
        const keys =
          shortcut === "shift-insert"
            ? [
                { scancode: 0x2a, extended: false },
                { scancode: 0x52, extended: true },
              ]
            : [
                { scancode: 0x1d, extended: false },
                { scancode: 0x2f, extended: false },
              ];
        function pasteKeyEvent(
          key: { scancode: number; extended: boolean },
          pressed: boolean,
        ) {
          return {
            type: "KeyboardKey",
            scancode: key.scancode,
            extended: key.extended,
            pressed,
          };
        }
        const held = [...clipboardPhysicalModifiersRef.current.values()];
        const events = [
          ...held.map((key) => pasteKeyEvent(key, false)),
          ...keys.map((key) => pasteKeyEvent(key, true)),
          ...keys
            .slice()
            .reverse()
            .map((key) => pasteKeyEvent(key, false)),
          ...held.map((key) => pasteKeyEvent(key, true)),
        ];
        inputSchedulerRef.current?.setSession(actor.backendSessionId);
        operation.inputQueued = true;
        inputSchedulerRef.current?.enqueue(events, true);
        await inputSchedulerRef.current?.waitForIdle();
        if (current()) {
          operation.finish("Clipboard paste sent to RDP.", "success");
        }
      } catch {
        operation.finish(
          "Clipboard text could not be pasted into this RDP session.",
        );
      } finally {
        operation.finish("Clipboard paste was interrupted.");
        if (clipboardPasteRef.current === operation) {
          clipboardPasteRef.current = null;
          if (lifetime === clipboardLifetimeRef.current)
            setClipboardPasteBusy(false);
        }
      }
    },
    [isClipboardAllowed, toast],
  );

  const handleSendKeys = useCallback(
    (combo: string) => {
      if (!isConnected || !sessionIdRef.current) return;
      const combos: Record<string, { scancode: number; extended: boolean }[]> =
        {
          "ctrl-alt-del": [
            { scancode: 0x1d, extended: false },
            { scancode: 0x38, extended: false },
            { scancode: 0x53, extended: true },
          ],
          "alt-tab": [
            { scancode: 0x38, extended: false },
            { scancode: 0x0f, extended: false },
          ],
          win: [{ scancode: 0x5b, extended: true }],
          "alt-f4": [
            { scancode: 0x38, extended: false },
            { scancode: 0x3e, extended: false },
          ],
          "print-screen": [{ scancode: 0x37, extended: true }],
          "win-l": [
            { scancode: 0x5b, extended: true },
            { scancode: 0x26, extended: false },
          ],
          "win-r": [
            { scancode: 0x5b, extended: true },
            { scancode: 0x13, extended: false },
          ],
        };

      const keys = combos[combo];
      if (!keys) return;

      const events: Record<string, unknown>[] = [];
      for (const k of keys) {
        events.push({
          type: "KeyboardKey",
          scancode: k.scancode,
          pressed: true,
          extended: k.extended,
        });
      }
      for (let i = keys.length - 1; i >= 0; i--) {
        events.push({
          type: "KeyboardKey",
          scancode: keys[i].scancode,
          pressed: false,
          extended: keys[i].extended,
        });
      }

      invoke("rdp_send_input", {
        sessionId: sessionIdRef.current,
        events,
      }).catch((e) => {
        debugLog(`Send keys error: ${e}`);
      });
    },
    [isConnected],
  );

  const handleSignOut = useCallback(() => {
    if (!sessionIdRef.current) return;
    invoke("rdp_sign_out", { sessionId: sessionIdRef.current }).catch((e) => {
      debugLog(`Sign out error: ${e}`);
    });
  }, []);

  const handleForceReboot = useCallback(() => {
    if (!sessionIdRef.current) return;
    invoke("rdp_force_reboot", { sessionId: sessionIdRef.current }).catch(
      (e) => {
        debugLog(`Force reboot error: ${e}`);
      },
    );
  }, []);

  const handleAutoTypeTOTP = useCallback(
    (code: string) => {
      if (!isConnected || !sessionIdRef.current) return;
      const digitScancodes: Record<string, number> = {
        "0": 0x0b,
        "1": 0x02,
        "2": 0x03,
        "3": 0x04,
        "4": 0x05,
        "5": 0x06,
        "6": 0x07,
        "7": 0x08,
        "8": 0x09,
        "9": 0x0a,
      };
      const events: Record<string, unknown>[] = [];
      for (const ch of code) {
        const sc = digitScancodes[ch];
        if (sc !== undefined) {
          events.push({
            type: "KeyboardKey",
            scancode: sc,
            pressed: true,
            extended: false,
          });
          events.push({
            type: "KeyboardKey",
            scancode: sc,
            pressed: false,
            extended: false,
          });
        }
      }
      if (events.length > 0) {
        invoke("rdp_send_input", {
          sessionId: sessionIdRef.current,
          events,
        }).catch((e) => {
          debugLog(`Auto-type TOTP error: ${e}`);
        });
      }
    },
    [isConnected],
  );

  const credentialRuntimeRef = useRef({
    isConnected,
    isRenderActive,
    keyboardEnabled,
  });
  credentialRuntimeRef.current = {
    isConnected,
    isRenderActive,
    keyboardEnabled,
  };
  const captureCredentialTarget = (
    isPopupControl: (element: Element) => boolean,
  ) =>
    captureNativeCredentialTarget(
      () => {
        const current = sessionRef.current;
        const surface = canvasRef.current;
        return surface && current.ownerDatabaseId && sessionIdRef.current
          ? {
              sessionId: current.id,
              backendSessionId: sessionIdRef.current,
              ownerDatabaseId: current.ownerDatabaseId,
              generation: `${getSessionLifecycleActorGeneration(current)}:${sessionActivityGenerationRef.current}:${initGenRef.current}`,
              protocol: "rdp" as const,
              connected:
                credentialRuntimeRef.current.isConnected &&
                credentialRuntimeRef.current.isRenderActive &&
                credentialRuntimeRef.current.keyboardEnabled &&
                !hasSessionVpnCleanupQuarantine(current),
              surface,
            }
          : null;
      },
      isPopupControl,
      invoke,
    );

  // ─── SSH-tunnel (imported mRemoteNG RDP-through-SSH) ────────────────

  /**
   * Tear down any SSH local-forward tunnel established for this RDP session.
   * Stops the RDP port forward (`stop_rdp_tunnel`) and closes the SSH session
   * (`disconnect_ssh`). Safe to call when no tunnel is active. Never throws.
   */
  const teardownRdpTunnel = useCallback(async () => {
    const t = rdpTunnelRef.current;
    if (!t) return;
    rdpTunnelRef.current = null;
    try {
      await invoke("stop_rdp_tunnel", { tunnelId: t.tunnelId });
    } catch (e) {
      debugLog(`stop_rdp_tunnel error: ${e}`);
    }
    try {
      await invoke("disconnect_ssh", { sessionId: t.sshSessionId });
    } catch (e) {
      debugLog(`tunnel disconnect_ssh error: ${e}`);
    }
  }, []);
  teardownRdpTunnelRef.current = teardownRdpTunnel;

  /**
   * If the strict runtime path ends at an SSH bastion, establish an SSH session
   * and forward the real RDP target through it via `setup_rdp_tunnel`.
   * Returns the local `{ host, port }` that RDP should dial (127.0.0.1:<port>),
   * or null when no tunnel is needed (direct connect). Throws on tunnel failure
   * so the caller surfaces a connection error rather than silently bypassing
   * the tunnel and dialing the target directly.
   */
  const establishRdpTunnel = useCallback(
    async (
      runtimePath: RuntimeNetworkPath,
      conn: Connection,
      targetHost: string,
      targetPort: number,
    ): Promise<{ host: string; port: number } | null> => {
      if (!runtimePath.rdpTunnel) return null;

      const bastion = runtimePath.rdpTunnel.bastion;
      const resolved = runtimePath.transport;

      const currentSettings = settingsRef.current;
      const referencedSources = connectionsRef.current.filter(
        (source) =>
          source.protocol === "ssh" &&
          runtimePath.snapshot.connectionIds.includes(source.id) &&
          source.hostname === bastion.host &&
          (source.port || 22) === (bastion.port || 22),
      );
      const effectivePolicies = [conn, ...referencedSources].map((source) =>
        resolveEffectiveTrustPolicy(
          source.sshTrustPolicy,
          currentSettings.sshTrustPolicy,
          currentSettings.trustPolicy,
        ),
      );
      // The resolved hop has no unique saved-source identity. Never infer a
      // host-key bypass from an RDP target or an ambiguous saved SSH source.
      const trustPolicy = effectivePolicies.includes("strict")
        ? "strict"
        : "always-ask";
      const sshSessionId = await connectSshTunnelTransport(bastion, resolved, {
        trustPolicy,
        sshConfig: {
          ...currentSettings.sshConnection,
          strictHostKeyChecking: true,
        },
        connectionId:
          referencedSources.length === 1 ? referencedSources[0].id : undefined,
        assertCurrent: runtimePath.assertCurrent,
      });
      try {
        const status = await invoke<{ tunnel_id?: string; local_port: number }>(
          "setup_rdp_tunnel",
          {
            sessionId: sshSessionId,
            config: {
              // Each session owns a distinct listener, even for the same
              // remote desktop. The native status returns its bound port.
              local_port: 0,
              remote_rdp_host: targetHost || "localhost",
              remote_rdp_port: targetPort,
              bind_interface: "127.0.0.1",
              label: conn.name ?? null,
            },
          },
        );
        rdpTunnelRef.current = {
          sshSessionId,
          tunnelId: status.tunnel_id ?? `rdp_${sshSessionId}`,
        };
        debugLog(
          `RDP-over-SSH tunnel up: 127.0.0.1:${status.local_port} -> ${targetHost}:${targetPort} via ${bastion.host}`,
        );
        return { host: "127.0.0.1", port: status.local_port };
      } catch (e) {
        // SSH connected but the forward failed — close the SSH session so we
        // don't leak it, then surface the error.
        invoke("disconnect_ssh", { sessionId: sshSessionId }).catch(() => {});
        rdpTunnelRef.current = null;
        throw e;
      }
    },
    [],
  );

  // ─── Connection lifecycle ──────────────────────────────────────────

  const initializeRDPConnection = useCallback(async () => {
    // Generation counter: if another init starts while we're awaiting, bail
    // out to avoid clobbering its state (happens with React StrictMode
    // double-mount in dev mode).
    const gen = ++initGenRef.current;
    const stale = () =>
      initGenRef.current !== gen ||
      hasSessionVpnCleanupQuarantine(sessionRef.current) ||
      hasSessionVpnCleanupQuarantine({
        vpnLeaseCleanupQuarantine: incomingCleanupQuarantineRef.current,
      });

    const conn = connectionRef.current;
    const sess = sessionRef.current;
    const expectedLifecycleAuthority = {
      generation: getSessionLifecycleActorGeneration(sess),
      writerId: getSessionLifecycleWriterId(sess),
    };
    const rdpCfg = rdpSettingsRef.current;
    let attemptVpnLeaseOwnerId: string | null = null;
    let attemptRdpBackendSessionId: string | null = null;
    let assertReattachAccess: (() => void) | undefined;
    let assertVaultAccess: (() => void) | undefined;
    let vaultFacets: DatabaseCredentialFacets | null = null;
    let lifecycleAttempt: SessionLifecycleActorAttempt | null = null;

    const publishAttemptSession = (
      updatedSession: ConnectionSession,
      backendSessionId = attemptRdpBackendSessionId ?? undefined,
    ) => {
      const authority = lifecycleAttempt ?? expectedLifecycleAuthority;
      publishSessionUpdate(updatedSession, {
        id: sess.id,
        connectionId: sess.connectionId,
        protocol: "rdp",
        backendSessionId,
        lifecycleActorGeneration: authority.generation,
        lifecycleWriterId: authority.writerId,
      });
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
        // connect_rdp never returned an actor, so retrying this owner cannot
        // tear down a live/replacement RDP backend.
        safeBackendlessVpnLeaseOwnersRef.current.add(ownerId);
      }
      await settleVpnLeaseOwner(ownerId);
    };

    const closeAttemptRdpBackend = async (): Promise<boolean> => {
      const backendSessionId = attemptRdpBackendSessionId;
      if (!backendSessionId) return true;
      try {
        await invoke("disconnect_rdp", { sessionId: backendSessionId });
      } catch (cleanupError) {
        pendingRdpBackendCleanupRef.current.add(backendSessionId);
        if (attemptVpnLeaseOwnerId) {
          pendingRdpBackendOwnersRef.current.set(
            backendSessionId,
            attemptVpnLeaseOwnerId,
          );
        }
        const message = `RDP attempt cleanup failed: ${String(cleanupError)}. Retry disconnect before releasing its VPN route.`;
        let failedSession = sessionRef.current;
        if (attemptVpnLeaseOwnerId) {
          try {
            failedSession = withSessionVpnLeaseBinding(failedSession, {
              ownerId: attemptVpnLeaseOwnerId,
              backendSessionId,
              protocol: "rdp",
              status: "cleanup-pending",
            });
          } catch {
            // Invalid/overflowed ownership remains fail-closed. The exact
            // actor/owner pair also remains in the in-memory retry registries.
          }
        }
        failedSession = withSessionLifecycleAttempt(
          {
            ...failedSession,
            backendSessionId,
            status: "error",
            errorMessage: message,
            ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
          },
          lifecycleAttempt,
        );
        sessionRef.current = failedSession;
        publishAttemptSession(failedSession, backendSessionId);
        setConnectionStatus("error");
        setStatusMessage(message);
        return false;
      }

      const closedSession = withSessionLifecycleAttempt(
        withSessionVpnBackendStatus(
          sessionRef.current,
          "rdp",
          backendSessionId,
          "backend-closed",
        ),
        lifecycleAttempt,
      );
      sessionRef.current = closedSession;
      publishAttemptSession(closedSession, backendSessionId);
      pendingRdpBackendCleanupRef.current.delete(backendSessionId);
      pendingRdpBackendOwnersRef.current.delete(backendSessionId);
      attemptRdpBackendSessionId = null;
      return true;
    };

    const stopIfStale = async (
      cleanupTarget?: () => Promise<boolean | void>,
    ) => {
      assertReattachAccess?.();
      assertVaultAccess?.();
      if (!stale()) return false;
      const targetClean = cleanupTarget ? await cleanupTarget() : true;
      if (targetClean !== false) await releaseAttemptVpnLease();
      console.log(`[RDP init gen=${gen}] STALE, aborting`);
      return true;
    };

    const handoffVpnLease = async (targetSessionId: string) => {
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
            protocol: "rdp",
            status: "active",
          }),
          lifecycleAttempt,
        );
        sessionRef.current = boundSession;
        publishAttemptSession(boundSession, targetSessionId);
      }
      for (const previousOwnerId of primaryOwnerIds) {
        if (previousOwnerId !== nextOwnerId) {
          trackPendingVpnLeaseOwner(tracker, previousOwnerId);
        }
      }
      tracker.current = nextOwnerId;
      if (nextOwnerId) {
        tracker.pending.delete(nextOwnerId);
      }

      for (const previousOwnerId of previousOwnerIds) {
        if (previousOwnerId !== nextOwnerId) {
          await settleVpnLeaseOwner(previousOwnerId);
        }
      }
    };

    const commitVpnLeaseHandoff = () => {
      if (attemptVpnLeaseOwnerId) {
        protectedVpnLeaseOwnersRef.current.delete(attemptVpnLeaseOwnerId);
      }
      attemptVpnLeaseOwnerId = null;
    };

    console.log(
      `[RDP init gen=${gen}] session=${sess?.id}, backendSessionId=${sess?.backendSessionId}, connectionId=${sess?.connectionId}, conn=${conn?.id ?? "NULL"}`,
    );
    // For reattach-only scenarios (e.g. RDP sessions panel), conn may be
    // null but backendSessionId is set.  We still proceed to attempt reattach.
    if (!conn && !sess.backendSessionId) return;

    let runtimePath: RuntimeNetworkPath | null = null;
    try {
      setConnectionStatus("connecting");
      setStatusMessage(
        conn?.credentialSource?.kind === "vault"
          ? "Checking the owning database credential..."
          : "Checking binary IPC transport...",
      );
      const vault = await resolveVaultCredential(() => {
        if (stale())
          throw new Error("The RDP credential attempt was cancelled.");
      });
      assertVaultAccess = vault?.assertCurrent;
      vaultFacets = vault?.facets ?? null;
      if (await stopIfStale()) return;
      if (sess.reattachOnly)
        assertReattachAccess = captureSessionDatabaseAccess(sess);
      const reservation = reserveSessionLifecycleActorAttempt(
        {
          ...sessionRef.current,
          status: "connecting",
          errorMessage: undefined,
        },
        expectedLifecycleAuthority,
      );
      lifecycleAttempt = reservation.attempt;
      sessionRef.current = reservation.session;
      publishAttemptSession(reservation.session);

      setConnectionStatus("connecting");
      setStatusMessage("Checking binary IPC transport...");

      // Fail closed before session discovery, VPN/tunnel setup, reattach, or
      // connect can start a native frame producer. The probe exercises Tauri's
      // large raw-channel fetch path and rejects JSON-serialized byte arrays.
      await assertRdpBinaryIpcPreflight();
      if (await stopIfStale()) return;
      setStatusMessage("Initiating connection...");

      const currentPipeline = pipelineRef.current!;
      // The preflight above guarantees a binary transport shape before this
      // high-volume channel exists. Keep the runtime type unknown because
      // Tauri may still provide either an ArrayBuffer or a typed-array view.
      const frameChannel = createRdpFrameDeliveryChannel(
        currentPipeline.onFrame,
        {
          onDeliveryPressure: ({ droppedFrames, nalChainBroken }) => {
            currentPipeline.handleNativeDeliveryPressure(
              droppedFrames,
              nalChainBroken,
            );
          },
        },
      );

      // Only reattach the actor carried by this tab through detach/reattach.
      // A saved connection can have several live actors; its ID cannot prove
      // ownership of a viewer or authorize taking over another tab's channel.
      let reattachId: string | undefined;

      try {
        const existingSessions = await invoke<
          Array<{
            id: string;
            connectionId?: string;
            connected: boolean;
          }>
        >("list_rdp_sessions");

        if (await stopIfStale()) return;

        console.log(
          `[RDP reattach gen=${gen}] list_rdp_sessions: ${existingSessions.length} session(s)`,
          existingSessions.map((s) => ({
            id: s.id,
            cid: s.connectionId,
            connected: s.connected,
          })),
        );

        reattachId = sess.backendSessionId
          ? existingSessions.find(
              (s) => s.id === sess.backendSessionId && s.connected,
            )?.id
          : undefined;

        if (reattachId) {
          console.log(`[RDP reattach gen=${gen}] found target: ${reattachId}`);
        } else {
          console.log(
            `[RDP reattach gen=${gen}] no existing backend session found`,
          );
        }
      } catch (listErr) {
        console.error("[RDP reattach] list_rdp_sessions failed:", listErr);
        toast.error("Failed to list RDP sessions", 4000);
      }

      if (await stopIfStale()) return;

      // Explicit Sessions reattach is actor-only; no discovery fallback or dial.
      if (sess.reattachOnly && !reattachId) {
        setConnectionStatus("error");
        setStatusMessage(
          "The RDP session ended. Reconnect explicitly to create a new session.",
        );
        return;
      }

      // Resolve and acquire the complete VPN path before either attaching to
      // an existing backend session or dialing a new one. The backend command
      // owns validation, readiness, rollback, and cross-session refcounts.
      if (conn) {
        setStatusMessage("Resolving network path...");
        runtimePath = await resolveRuntimeNetworkPath(
          conn,
          connectionsRef.current,
          "rdp",
          () => connectionContextRef.current,
        );
        if (await stopIfStale()) return;

        if (runtimePath.transport.vpnPreSteps.length > 0) {
          if (
            (sessionRef.current.vpnLeaseBindings?.length ?? 0) >=
            MAX_SESSION_VPN_LEASE_BINDINGS
          ) {
            throw new Error(
              `VPN ownership record reached the ${MAX_SESSION_VPN_LEASE_BINDINGS}-binding safety limit before RDP connect. Clean up pending sessions first.`,
            );
          }
          setStatusMessage("Establishing VPN network path...");
          attemptVpnLeaseOwnerId = createVpnLeaseAttemptOwnerId(sess.id, "rdp");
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
          publishAttemptSession(trackedSession);
          await acquireSessionVpnLeases(
            attemptVpnLeaseOwnerId,
            runtimePath.transport.vpnPreSteps,
          );
          if (await stopIfStale()) return;
        }
      }

      if (reattachId) {
        debugLog(
          `Re-attaching to existing session ${reattachId} for ${conn?.id ?? sess.connectionId}`,
        );
        setStatusMessage("Re-attaching to existing session...");

        try {
          const sessionInfo = await invoke<{
            id: string;
            desktopWidth: number;
            desktopHeight: number;
            serverCertFingerprint?: string | null;
            host: string;
            port: number;
          }>("attach_rdp_session", {
            sessionId: reattachId,
            frameChannel,
          });

          if (await stopIfStale()) return;

          // A connection definition means this init resolved the current path.
          // Hand off the attempt lease only after target attach succeeds; this
          // also releases an older persisted owner if the path changed.
          if (conn) {
            await handoffVpnLease(sessionInfo.id);
            if (await stopIfStale()) return;
            commitVpnLeaseHandoff();
          }

          setRdpSessionId(sessionInfo.id);
          sessionIdRef.current = sessionInfo.id;
          setDesktopSize({
            width: sessionInfo.desktopWidth,
            height: sessionInfo.desktopHeight,
          });

          // Restore certificate state from the backend session
          if (sessionInfo.serverCertFingerprint) {
            setCertFingerprint(sessionInfo.serverCertFingerprint);
            const now = new Date().toISOString();
            setCertIdentity({
              fingerprint: sessionInfo.serverCertFingerprint,
              subject: sessionInfo.host,
              firstSeen: now,
              lastSeen: now,
            });
          }

          const canvas = canvasRef.current;
          if (canvas) {
            // Clear stale content before reattach to prevent ghosting
            const ctx = canvas.getContext("2d");
            if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
            const rendererType = (rdpCfg.performance?.frontendRenderer ??
              "auto") as FrontendRendererType;
            currentPipeline.attach(
              canvas,
              sessionInfo.desktopWidth,
              sessionInfo.desktopHeight,
              rendererType,
            );
            // If the pipeline replaced a transferred canvas, sync our ref
            const currentCanvas = currentPipeline.getCanvas();
            if (currentCanvas && currentCanvas !== canvasRef.current) {
              (
                canvasRef as React.MutableRefObject<HTMLCanvasElement | null>
              ).current = currentCanvas;
            }
            setActiveFrontendRenderer(
              currentPipeline.getRenderer()?.name ?? "canvas2d",
            );
          }

          setIsConnected(true);
          setConnectionStatus("connected");
          setStatusMessage(
            `Re-attached (${sessionInfo.desktopWidth}x${sessionInfo.desktopHeight})`,
          );

          const updatedSession = withSessionLifecycleAttempt(
            {
              ...sessionRef.current,
              backendSessionId: sessionInfo.id,
              name: conn?.name || sess.name,
              status: "connected" as const,
              errorMessage: undefined,
              networkPath: runtimePath?.snapshot ?? sess.networkPath,
              ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
            },
            lifecycleAttempt,
          );
          sessionRef.current = updatedSession;
          activeRdpActorSessionRef.current = {
            backendSessionId: sessionInfo.id,
            session: updatedSession,
          };
          rdpStatusAuthorityRef.current = {
            backendSessionId: sessionInfo.id,
            generation: getSessionLifecycleActorGeneration(updatedSession),
            writerId: getSessionLifecycleWriterId(updatedSession),
          };
          publishAttemptSession(updatedSession, reattachId);
          return;
        } catch (attachErr) {
          console.error(
            `RDP reattach failed for session ${reattachId}:`,
            attachErr,
          );
          toast.error("Failed to reattach to session", 4000);
          // Fall through to new connection (if connection details available)
        }
      }

      // If we have no connection definition, we can't create a new session
      // (reattach-only scenario where the original connection isn't in the tree).
      if (!conn || sess.reattachOnly) {
        setConnectionStatus("error");
        setStatusMessage("Reattach failed — backend session not found");
        return;
      }

      if (await stopIfStale()) return;
      if (!runtimePath) {
        throw new Error("RDP network path was not resolved");
      }

      // Auto-detect keyboard layout from the OS if configured
      let effectiveSettings = rdpCfg;
      if (rdpCfg.input?.autoDetectLayout !== false) {
        try {
          const detectedLayout = await invoke<number>("detect_keyboard_layout");
          if (await stopIfStale()) return;
          const langId = detectedLayout & 0xffff;
          if (langId && langId !== 0) {
            effectiveSettings = {
              ...rdpCfg,
              input: { ...rdpCfg.input, keyboardLayout: langId },
            };
            debugLog(
              `Auto-detected keyboard layout: 0x${langId.toString(16).padStart(4, "0")}`,
            );
          }
        } catch {
          // Detection not available — use configured layout
        }
      }

      // In local cursor mode, disable software pointer rendering so IronRDP
      // emits PointerBitmap events instead of painting the cursor into the
      // frame buffer. We convert these bitmaps to CSS cursors on the
      // frontend for zero-latency cursor shape changes (hand, loading,
      // text beam, etc.).  Server pointer stays enabled so we receive the
      // shape change events.
      // In local/dot cursor mode we need:
      //   enableServerPointer: TRUE  — so IronRDP processes pointer events at all
      //   pointerSoftwareRendering: FALSE — so IronRDP emits PointerBitmap events
      //     instead of painting cursors into the frame buffer
      const cursorMode = effectiveSettings.input?.localCursor ?? "local";
      if (cursorMode === "local" || cursorMode === "dot") {
        effectiveSettings = {
          ...effectiveSettings,
          security: {
            ...effectiveSettings.security,
            enableServerPointer: true,
            pointerSoftwareRendering: false,
          },
        };
      }

      const display = effectiveSettings.display ?? DEFAULT_RDP_SETTINGS.display;
      const initialDesktopSize = resolveInitialDesktopSize(
        display,
        containerRef.current,
      );
      const resW = initialDesktopSize.width;
      const resH = initialDesktopSize.height;

      // A supported socket path for RDP always terminates in an SSH bastion;
      // the adapter has already rejected paths that cannot be represented.
      const targetHost = sess.hostname;
      const targetPort = conn.port || 3389;
      let dialHost = targetHost;
      let dialPort = targetPort;
      try {
        const tunnel = await establishRdpTunnel(
          runtimePath,
          conn,
          targetHost,
          targetPort,
        );
        if (tunnel) {
          if (await stopIfStale(teardownRdpTunnel)) return;
          setStatusMessage("SSH tunnel established — connecting RDP...");
          dialHost = tunnel.host;
          dialPort = tunnel.port;
        }
      } catch (tunnelErr) {
        if (await stopIfStale(teardownRdpTunnel)) return;
        throw tunnelErr;
      }

      const connectionDetails = {
        connectionId: conn.id,
        frontendSessionId: sess.id,
        host: dialHost,
        port: dialPort,
        targetHost,
        targetPort,
        username: vaultFacets
          ? (vaultFacets.username ?? "")
          : conn.username || "",
        password: vaultFacets
          ? (vaultFacets.password ?? "")
          : conn.password || "",
        domain: vaultFacets ? vaultFacets.domain : conn.domain,
        width: resW,
        height: resH,
        rdpSettings: effectiveSettings,
        frameChannel,
      };

      const mergedDrives = effectiveSettings.deviceRedirection?.drives ?? [];
      console.log(
        `[RDP init gen=${gen}] creating NEW connection to ${connectionDetails.host}:${connectionDetails.port}`,
      );
      console.log(
        `[RDP init] drives being sent to backend (${mergedDrives.length}):`,
        JSON.stringify(mergedDrives),
      );
      console.log(
        `[RDP init] global rdpDefaults.driveRedirections:`,
        JSON.stringify((settings.rdpDefaults as any)?.driveRedirections),
      );
      console.log(
        `[RDP init] conn deviceRedirection.drives:`,
        JSON.stringify(conn.rdpSettings?.deviceRedirection?.drives),
      );
      console.log(
        `[RDP init] conn inheritGlobalDrives:`,
        conn.rdpSettings?.deviceRedirection?.inheritGlobalDrives,
      );

      assertVaultAccess?.();
      runtimePath.assertCurrent?.();
      const sessionId = (await invoke(
        "connect_rdp",
        connectionDetails,
      )) as string;
      // Record the actor before binding/dispatch/handoff work that can throw.
      // The outer catch must close this exact actor before releasing its VPN.
      attemptRdpBackendSessionId = sessionId;
      if (attemptVpnLeaseOwnerId) {
        const boundSession = withSessionLifecycleAttempt(
          withSessionVpnLeaseBinding(sessionRef.current, {
            ownerId: attemptVpnLeaseOwnerId,
            backendSessionId: sessionId,
            protocol: "rdp",
            status: "active",
          }),
          lifecycleAttempt,
        );
        sessionRef.current = boundSession;
        publishAttemptSession(boundSession, sessionId);
      }

      const cleanupOrphanedRdp = async (): Promise<boolean> => {
        try {
          await invoke("disconnect_rdp", { sessionId });
        } catch (cleanupError) {
          pendingRdpBackendCleanupRef.current.add(sessionId);
          if (attemptVpnLeaseOwnerId) {
            pendingRdpBackendOwnersRef.current.set(
              sessionId,
              attemptVpnLeaseOwnerId,
            );
          }
          const message = `RDP stale session cleanup failed: ${String(cleanupError)}. Retry disconnect before releasing its VPN route.`;
          const updatedSession = withSessionLifecycleAttempt(
            {
              ...withSessionVpnBackendStatus(
                sessionRef.current,
                "rdp",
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
          publishAttemptSession(updatedSession, sessionId);
          setConnectionStatus("error");
          setStatusMessage(message);
          return false;
        }
        const closedSession = withSessionLifecycleAttempt(
          withSessionVpnBackendStatus(
            sessionRef.current,
            "rdp",
            sessionId,
            "backend-closed",
          ),
          lifecycleAttempt,
        );
        sessionRef.current = closedSession;
        publishAttemptSession(closedSession, sessionId);
        pendingRdpBackendCleanupRef.current.delete(sessionId);
        pendingRdpBackendOwnersRef.current.delete(sessionId);
        attemptRdpBackendSessionId = null;
        await teardownRdpTunnel();
        return true;
      };
      if (await stopIfStale(cleanupOrphanedRdp)) return;

      await handoffVpnLease(sessionId);
      if (await stopIfStale(cleanupOrphanedRdp)) return;
      commitVpnLeaseHandoff();

      debugLog(`RDP session created: ${sessionId}`);
      setRdpSessionId(sessionId);
      sessionIdRef.current = sessionId;

      const updatedSession = withSessionLifecycleAttempt(
        {
          ...sessionRef.current,
          backendSessionId: sessionId,
          name: conn.name || sess.name,
          status: "connecting" as const,
          networkPath: runtimePath.snapshot,
          ...persistTrackedVpnLeaseOwners(vpnLeaseOwnersRef.current),
        },
        lifecycleAttempt,
      );
      sessionRef.current = updatedSession;
      activeRdpActorSessionRef.current = {
        backendSessionId: sessionId,
        session: updatedSession,
      };
      rdpStatusAuthorityRef.current = {
        backendSessionId: sessionId,
        generation: getSessionLifecycleActorGeneration(updatedSession),
        writerId: getSessionLifecycleWriterId(updatedSession),
      };
      publishAttemptSession(updatedSession, sessionId);
      attemptRdpBackendSessionId = null;

      // Don't attach the pipeline here — the rdp://status 'connected'
      // handler is the single canonical attach point.  Attaching early
      // caused a double-attach race: the status handler would create a
      // *new* blank renderer, discarding any frames already painted.
    } catch (error) {
      assertReattachAccess = undefined;
      assertVaultAccess = undefined;
      if (
        await stopIfStale(async () => {
          const actorClean = await closeAttemptRdpBackend();
          if (actorClean) await teardownRdpTunnel();
          return actorClean;
        })
      ) {
        return;
      }
      const actorClean = await closeAttemptRdpBackend();
      await teardownRdpTunnel();
      if (actorClean) await releaseAttemptVpnLease();
      const safeError = formatRuntimeNetworkPathError(error, runtimePath, [
        vaultFacets?.password,
        vaultFacets?.username,
        conn?.password,
        conn?.passphrase,
      ]);
      setConnectionStatus("error");
      setStatusMessage(`Connection failed: ${safeError}`);
      setIsConnected(false);
      const current = sessionRef.current;
      const authority = lifecycleAttempt ?? expectedLifecycleAuthority;
      if (
        getSessionLifecycleActorGeneration(current) === authority.generation &&
        getSessionLifecycleWriterId(current) === authority.writerId
      ) {
        const failedSession = withSessionLifecycleAttempt(
          {
            ...current,
            status: "error",
            errorMessage: `Connection failed: ${safeError}`,
            lifecycleRevision: getSessionLifecycleRevision(current) + 1,
          },
          lifecycleAttempt,
        );
        sessionRef.current = failedSession;
        publishAttemptSession(failedSession);
      }
      console.error("RDP initialization failed:", safeError);
      toast.error("RDP connection failed", 5000);
    } finally {
      vaultFacets = null;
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
        publishAttemptSession(completedSession);
      }
      finishSessionLifecycleActorAttempt(lifecycleAttempt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- all mutable values read from refs
  }, []);

  const handleReconnect = useCallback(async () => {
    if (sessionRef.current.reattachOnly) {
      sessionRef.current = { ...sessionRef.current, reattachOnly: false };
      dispatch({ type: "UPDATE_SESSION", payload: sessionRef.current });
    }
    const sid = sessionIdRef.current;
    if (sid && connectionStatus === "reconnecting") {
      try {
        await invoke("reconnect_rdp_session", { sessionId: sid });
      } catch {
        /* ignore */
      }
      return;
    }
    if (!(await handleDisconnect())) return;
    setConnectionStatus("connecting");
    setStatusMessage("Reconnecting...");
    initializeRDPConnection();
  }, [initializeRDPConnection, connectionStatus, handleDisconnect, dispatch]);

  const setNativeSessionActivity = useCallback(
    async (
      sessionId: string,
      active: boolean,
      options: {
        allowStaleCorrection?: boolean;
        allowWhenUnmounted?: boolean;
      } = {},
    ): Promise<RdpSessionActivityResult> => {
      const intent = sessionActivityIntentRef.current + 1;
      sessionActivityIntentRef.current = intent;
      const invokeGeneration = async (
        generation: number,
      ): Promise<RdpSessionActivityResult> =>
        invoke<RdpSessionActivityResult>("rdp_set_session_activity", {
          sessionId,
          generation,
          active,
        });

      const generation = sessionActivityGenerationRef.current + 1;
      sessionActivityGenerationRef.current = generation;
      let result = await invokeGeneration(generation);
      if (
        !result ||
        typeof result !== "object" ||
        typeof result.appliedGeneration !== "number" ||
        typeof result.active !== "boolean" ||
        typeof result.stale !== "boolean"
      ) {
        throw new Error("Invalid rdp_set_session_activity response");
      }
      sessionActivityGenerationRef.current = Math.max(
        sessionActivityGenerationRef.current,
        result.appliedGeneration,
      );

      const canContinue =
        (sessionActivityMountedRef.current || options.allowWhenUnmounted) &&
        sessionActivityIntentRef.current === intent;
      if (
        canContinue &&
        options.allowStaleCorrection !== false &&
        result.stale &&
        result.active !== active
      ) {
        const correctionGeneration =
          Math.max(
            sessionActivityGenerationRef.current,
            result.appliedGeneration,
          ) + 1;
        sessionActivityGenerationRef.current = correctionGeneration;
        result = await invokeGeneration(correctionGeneration);
        sessionActivityGenerationRef.current = Math.max(
          sessionActivityGenerationRef.current,
          result.appliedGeneration,
        );
      }
      return result;
    },
    [],
  );

  const beginH264Recovery = useCallback(
    (event: RdpH264RecoveryEvent) => {
      const sessionId = sessionIdRef.current;
      if (
        !sessionActivityMountedRef.current ||
        !sessionId ||
        !effectiveRenderActivityRef.current ||
        event.state !== "awaitingRecovery"
      ) {
        return;
      }
      if (activeRecoveryEpisodeRef.current === event.episode) return;

      clearH264RecoveryTimers();
      activeRecoveryEpisodeRef.current = event.episode;
      setStatusMessage("Recovering the H.264 display stream...");
      void setNativeSessionActivity(sessionId, true).catch((error) => {
        debugLog(
          `RDP display recovery activity request failed: ${String(error)}`,
        );
      });

      const isCurrentRecovery = () =>
        sessionActivityMountedRef.current &&
        activeRecoveryEpisodeRef.current === event.episode &&
        sessionIdRef.current === sessionId &&
        pipelineRef.current?.isAwaitingH264Recovery() === true &&
        effectiveRenderActivityRef.current;

      recoveryTimersRef.current.retry = setTimeout(() => {
        if (!isCurrentRecovery()) return;
        void setNativeSessionActivity(sessionId, true).catch((error) => {
          debugLog(`RDP display recovery retry failed: ${String(error)}`);
        });
      }, H264_RECOVERY_RETRY_MS);

      recoveryTimersRef.current.reconnect = setTimeout(() => {
        if (!isCurrentRecovery()) return;
        void invoke("reconnect_rdp_session", { sessionId }).catch((error) => {
          debugLog(`RDP display recovery reconnect failed: ${String(error)}`);
        });
        recoveryTimersRef.current.terminal = setTimeout(() => {
          if (!isCurrentRecovery()) return;
          pipelineRef.current?.markH264RecoveryTerminal("recovery-timeout");
          clearH264RecoveryTimers();
          setIsConnected(false);
          setConnectionStatus("error");
          setStatusMessage(
            "RDP display recovery failed after refresh and reconnect attempts.",
          );
        }, H264_RECOVERY_TERMINAL_MS);
      }, H264_RECOVERY_RECONNECT_MS);
    },
    [clearH264RecoveryTimers, setNativeSessionActivity],
  );

  const handleH264RecoveryState = useCallback(
    (event: RdpH264RecoveryEvent) => {
      if (event.state === "healthy") {
        clearH264RecoveryTimers();
        if (sessionIdRef.current) setStatusMessage("Connected");
        return;
      }
      if (event.state === "terminal") {
        clearH264RecoveryTimers();
        return;
      }
      beginH264Recovery(event);
    },
    [beginH264Recovery, clearH264RecoveryTimers],
  );
  frameRecoveryHandlerRef.current = handleH264RecoveryState;

  useEffect(() => {
    const updateActivity = () => {
      const active =
        mcpFocused || (isRenderActive && document.visibilityState !== "hidden");
      if (effectiveRenderActivityRef.current !== active)
        clipboardOwnerGenerationRef.current++;
      effectiveRenderActivityRef.current = active;
      const pipeline = pipelineRef.current;
      if (!active) clearH264RecoveryTimers();
      if (!isRenderActive || document.visibilityState === "hidden")
        releaseClipboardModifiers();
      pipeline?.setVisibility(active);

      if (!rdpSessionId || !isConnected) {
        lastRequestedActivityRef.current = null;
        return;
      }

      const previous = lastRequestedActivityRef.current;
      if (previous?.sessionId === rdpSessionId && previous.active === active) {
        return;
      }
      lastRequestedActivityRef.current = {
        sessionId: rdpSessionId,
        active,
      };

      if (!active) {
        void setNativeSessionActivity(rdpSessionId, false).catch((error) => {
          debugLog(`RDP inactive display request failed: ${String(error)}`);
        });
        return;
      }

      if (pipeline?.isAwaitingH264Recovery()) {
        const metrics = pipeline.getMetrics();
        beginH264Recovery({
          state: "awaitingRecovery",
          episode: metrics.h264RecoveryEpisode,
          reason: metrics.h264RecoveryReason,
        });
      } else {
        void setNativeSessionActivity(rdpSessionId, true).catch((error) => {
          debugLog(`RDP active display request failed: ${String(error)}`);
        });
      }
    };

    updateActivity();
    document.addEventListener("visibilitychange", updateActivity);
    return () => {
      document.removeEventListener("visibilitychange", updateActivity);
    };
  }, [
    beginH264Recovery,
    clearH264RecoveryTimers,
    isConnected,
    isRenderActive,
    mcpFocused,
    releaseClipboardModifiers,
    rdpSessionId,
    setNativeSessionActivity,
  ]);

  const cleanup = useCallback(
    async (mountedSessionId = sessionRef.current.id) => {
      clearH264RecoveryTimers();
      // Bump generation so any in-flight initializeRDPConnection aborts
      initGenRef.current++;
      cancelSessionLifecycleActorAttempts(mountedSessionId);
      // Tear down any imported-mRemoteNG SSH tunnel backing this session. The
      // backend RDP session is intentionally kept for reattach (see note below),
      // but the SSH forward is per-mount and must be released.
      void teardownRdpTunnelRef.current();
      sessionIdRef.current = null;
      setIsConnected(false);
      setConnectionStatus("disconnected");
      setRdpSessionId(null);
      pipelineRef.current!.destroy();
      pipelineRef.current = createRdpFramePipeline(
        rdpSettingsRef.current,
        forwardFrameRecoveryRef.current,
        effectiveRenderActivityRef.current,
      );
      // Note: we intentionally do NOT call detach_rdp_session here.
      // The backend session keeps running so it can be reattached on
      // page reload, layout change, or window detach.  Explicit
      // disconnect is handled by handleDisconnect, and window detach
      // is handled by useSessionDetach which calls detach_rdp_session
      // before opening the new window.
    },
    [clearH264RecoveryTimers],
  );

  // ─── Trust accept / reject ─────────────────────────────────────────

  const handleTrustAccept = useCallback(async () => {
    const conn = connectionRef.current;
    const sess = sessionRef.current;
    if (certIdentity && conn) {
      const port = conn.port || 3389;
      try {
        await trustIdentity(
          sess.hostname,
          port,
          "rdp",
          certIdentity,
          true,
          conn.id,
        );
      } catch {
        setStatusMessage(
          "Certificate trust could not be saved. The connection was closed.",
        );
        cleanup();
        return;
      }
    }
    setTrustPrompt(null);
  }, [certIdentity, cleanup]);

  const handleTrustReject = useCallback(() => {
    setTrustPrompt(null);
    cleanup();
  }, [cleanup]);

  /** Reset error state and re-attempt connection (used by error screen). */
  const handleRetry = useCallback(() => {
    setConnectionStatus("disconnected");
    setStatusMessage("");
    setRdpSessionId(null);
    sessionIdRef.current = null;
    initializeRDPConnection();
  }, [initializeRDPConnection]);

  // ─── Unified cursor system ─────────────────────────────────────────
  // Handles three cursor types: 'arrow' (scaled SVG), 'dot' (scaled SVG),
  // and 'bitmap' (server RGBA scaled to canvas ratio).  All are rebuilt
  // on canvas resize to maintain proportional sizing.

  // The current cursor state — either a named shape or a server bitmap.
  const cursorStateRef = useRef<
    | { type: "arrow" | "dot" }
    | {
        type: "bitmap";
        rgba: Uint8ClampedArray;
        w: number;
        h: number;
        hx: number;
        hy: number;
      }
    | null
  >(null);

  // Compute canvas-to-desktop scale ratio
  const getScaleRatio = useCallback((): number => {
    const canvas = canvasRef.current;
    if (!canvas) return 1;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10) return 1;
    const desktopW = desktopSize.width || 1920;
    return Math.max(0.25, Math.min(2.0, rect.width / desktopW));
  }, [desktopSize.width]);

  // Build CSS cursor from the current cursorStateRef, applying scale.
  const applyCursorRef = useRef<() => void>(() => {});
  applyCursorRef.current = () => {
    const state = cursorStateRef.current;
    if (!state) return;
    const scale = getScaleRatio();

    if (state.type === "dot") {
      const size = Math.round(7 * scale);
      const r = Math.max(1.5, (size - 1) / 2);
      const c = size / 2;
      const hs = Math.round(c);
      setPointerStyle(
        'url("data:image/svg+xml,' +
          encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
              `<circle cx="${c}" cy="${c}" r="${r}" fill="white" stroke="black" stroke-width="0.8"/>` +
              "</svg>",
          ) +
          `") ${hs} ${hs}, auto`,
      );
      return;
    }

    if (state.type === "arrow") {
      const w = Math.round(20 * scale);
      const h = Math.round(20 * scale);
      if (w < 8 || w > 64) {
        setPointerStyle("default");
        return;
      }
      const hx = Math.round(1 * scale);
      const hy = Math.round(1 * scale);
      setPointerStyle(
        'url("data:image/svg+xml,' +
          encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 20 20">` +
              '<path d="M2 1 L2 17 L6.5 12.5 L10 19 L12.5 18 L9 11.5 L15 11.5 Z" ' +
              'fill="white" stroke="black" stroke-width="1.2" stroke-linejoin="round"/>' +
              "</svg>",
          ) +
          `") ${hx} ${hy}, auto`,
      );
      return;
    }

    if (state.type === "bitmap") {
      const sw = Math.max(1, Math.round(state.w * scale));
      const sh = Math.max(1, Math.round(state.h * scale));
      const shx = Math.min(Math.round(state.hx * scale), sw - 1);
      const shy = Math.min(Math.round(state.hy * scale), sh - 1);
      if (sw > 128 || sh > 128) {
        setPointerStyle("default");
        return;
      }

      try {
        // Draw at original size then scale
        const srcCanvas = document.createElement("canvas");
        srcCanvas.width = state.w;
        srcCanvas.height = state.h;
        const srcCtx = srcCanvas.getContext("2d");
        if (!srcCtx) {
          setPointerStyle("default");
          return;
        }
        srcCtx.putImageData(
          new ImageData(asImageDataArray(state.rgba), state.w, state.h),
          0,
          0,
        );

        // Scale to target size
        const dstCanvas = document.createElement("canvas");
        dstCanvas.width = sw;
        dstCanvas.height = sh;
        const dstCtx = dstCanvas.getContext("2d");
        if (!dstCtx) {
          setPointerStyle("default");
          return;
        }
        dstCtx.imageSmoothingEnabled = true;
        dstCtx.imageSmoothingQuality = "high";
        dstCtx.drawImage(srcCanvas, 0, 0, sw, sh);

        const png = dstCanvas.toDataURL("image/png");
        setPointerStyle(`url("${png}") ${shx} ${shy}, auto`);
      } catch {
        setPointerStyle("default");
      }
    }
  };

  // Rebuild cursor on canvas resize and desktop size change
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rebuild = () => applyCursorRef.current();
    const observer = new ResizeObserver(rebuild);
    observer.observe(canvas);
    window.addEventListener("resize", rebuild);
    rebuild();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", rebuild);
    };
  }, [desktopSize.width]);

  // Set initial cursor on connect
  useEffect(() => {
    if (!isConnected) return;
    const mode = localCursorMode;
    if (mode === "local" || mode === "dot") {
      cursorStateRef.current = { type: mode === "dot" ? "dot" : "arrow" };
      const timer = setTimeout(() => applyCursorRef.current(), 150);
      return () => clearTimeout(timer);
    }
  }, [isConnected, localCursorMode]);

  /** Set the cursor state and apply it immediately. */
  const setCursor = (state: NonNullable<typeof cursorStateRef.current>) => {
    cursorStateRef.current = state;
    applyCursorRef.current();
  };

  // ─── Event listeners ───────────────────────────────────────────────

  useEffect(() => {
    // Track whether this effect has been cleaned up.  Tauri's listen() is
    // async, so in StrictMode the cleanup runs before the promise resolves.
    // We use this flag to immediately unlisten when the promise does resolve.
    let cleaned = false;
    const unlisteners: UnlistenFn[] = [];

    const track = (p: Promise<UnlistenFn>) => {
      p.then((fn) => {
        if (cleaned) {
          fn();
          return;
        } // already unmounted — unregister immediately
        unlisteners.push(fn);
      });
    };

    track(
      listen<RDPStatusEvent>("rdp://status", (event) => {
        const status = event.payload;
        if (cleaned || status.session_id !== sessionIdRef.current) return;

        if (status.status !== "disconnected") {
          const current = sessionRef.current;
          const actor = rdpStatusAuthorityRef.current;
          // A viewer can retain the old native ID after a window handoff or
          // replacement. Only that actor's current authority may publish state.
          if (
            !actor ||
            actor.backendSessionId !== status.session_id ||
            current.backendSessionId !== status.session_id ||
            getSessionLifecycleActorGeneration(current) !== actor.generation ||
            getSessionLifecycleWriterId(current) !== actor.writerId ||
            hasSessionVpnCleanupQuarantine(current) ||
            hasSessionVpnCleanupQuarantine({
              vpnLeaseCleanupQuarantine: incomingCleanupQuarantineRef.current,
            })
          ) {
            return;
          }
          const nextStatus =
            status.status === "connected"
              ? "connected"
              : status.status === "error"
                ? "error"
                : ["connecting", "negotiating", "reconnecting"].includes(
                      status.status,
                    )
                  ? "connecting"
                  : null;
          if (!nextStatus) return;
          // SessionTabs reads the shared session, not this hook's local state.
          // Advance the revision so the lifecycle reducer accepts this event.
          const updatedSession: ConnectionSession = {
            ...current,
            status: nextStatus,
            errorMessage: nextStatus === "error" ? status.message : undefined,
            lifecycleRevision: getSessionLifecycleRevision(current) + 1,
          };
          sessionRef.current = updatedSession;
          activeRdpActorSessionRef.current = {
            backendSessionId: status.session_id,
            session: updatedSession,
          };
          dispatch({ type: "UPDATE_SESSION", payload: updatedSession });
          setIsConnected(nextStatus === "connected");
          setStatusMessage(status.message);
        }

        switch (status.status) {
          case "connected":
            setIsConnected(true);
            setConnectionStatus("connected");
            if (status.desktop_width && status.desktop_height) {
              const resizeCoordinator = desktopResizeCoordinatorRef.current;
              if (
                resizeCoordinator.awaitingNegotiation?.backendSessionId ===
                status.session_id
              ) {
                resizeCoordinator.awaitingNegotiation = null;
              }
              setDesktopSize({
                width: status.desktop_width,
                height: status.desktop_height,
              });
              const canvas = canvasRef.current;
              if (canvas) {
                // Clear stale content before attach to prevent ghosting
                const clearCtx = canvas.getContext("2d");
                if (clearCtx)
                  clearCtx.clearRect(0, 0, canvas.width, canvas.height);
                pipelineRef.current!.attach(
                  canvas,
                  status.desktop_width,
                  status.desktop_height,
                  frontendRendererTypeRef.current,
                );
                // If the pipeline replaced a transferred canvas with a fresh
                // element (tab reorder after OffscreenCanvas), sync our ref.
                const currentCanvas = pipelineRef.current!.getCanvas();
                if (currentCanvas && currentCanvas !== canvasRef.current) {
                  (
                    canvasRef as React.MutableRefObject<HTMLCanvasElement | null>
                  ).current = currentCanvas;
                }
                (canvasRef.current ?? canvas).focus();
                setActiveFrontendRenderer(
                  pipelineRef.current!.getRenderer()?.name ?? "canvas2d",
                );
              }
            }
            break;
          case "connecting":
          case "negotiating":
            setConnectionStatus("connecting");
            break;
          case "reconnecting":
            setConnectionStatus("reconnecting");
            break;
          case "error":
            setConnectionStatus("error");
            break;
          case "disconnected":
            {
              const backendSessionId = status.session_id;
              const activeActor = activeRdpActorSessionRef.current;
              const actorSnapshot =
                activeActor?.backendSessionId === backendSessionId
                  ? activeActor.session
                  : sessionRef.current.backendSessionId === backendSessionId
                    ? sessionRef.current
                    : null;
              if (!actorSnapshot) break;
              // Publish the terminal row before VPN/tunnel cleanup. Cleanup may
              // need retries, but it must not leave the tab manager observing a
              // live backend actor after the backend has already ended it.
              let backendClosedActorSnapshot = withSessionVpnBackendStatus(
                {
                  ...actorSnapshot,
                  backendSessionId,
                },
                "rdp",
                backendSessionId,
                "backend-closed",
              );
              const boundOwnerIds = new Set([
                ...(actorSnapshot.vpnLeaseBindings ?? []).map(
                  (binding) => binding.ownerId,
                ),
                ...(actorSnapshot.vpnLeaseCleanupQuarantine?.proofs ?? [])
                  .filter((proof) => proof.kind === "binding")
                  .map((proof) => proof.ownerId),
              ]);
              const uncorrelatedOwnerIds = sessionVpnLeaseOwnerIds(
                actorSnapshot,
              ).filter((ownerId) => !boundOwnerIds.has(ownerId));
              if (
                actorSnapshot.backendSessionId === backendSessionId &&
                uncorrelatedOwnerIds.length === 1 &&
                !actorSnapshot.vpnLeaseCleanupQuarantine
              ) {
                // Legacy rows could carry one owner without an exact binding.
                // Materialize that unambiguous correlation synchronously so
                // every terminal publication has monotonic close proof.
                backendClosedActorSnapshot = withSessionVpnLeaseBinding(
                  backendClosedActorSnapshot,
                  {
                    ownerId: uncorrelatedOwnerIds[0],
                    backendSessionId,
                    protocol: "rdp",
                    status: "backend-closed",
                  },
                );
              }
              const cleanupSeed: ConnectionSession = {
                ...backendClosedActorSnapshot,
                // Preserve legacy owner-only evidence until
                // prepareBackendCleanup correlates it with this exact actor.
                vpnLeaseOwnerId: actorSnapshot.vpnLeaseOwnerId,
                vpnLeaseOwnerIds: actorSnapshot.vpnLeaseOwnerIds,
                backendSessionId,
              };
              const expectedCleanupAuthority = {
                generation: getSessionLifecycleActorGeneration(cleanupSeed),
                writerId: getSessionLifecycleWriterId(cleanupSeed),
              };
              const currentSession = sessionRef.current;
              const currentActorStillOwnsBackend =
                currentSession.id === cleanupSeed.id &&
                currentSession.backendSessionId === backendSessionId &&
                getSessionLifecycleActorGeneration(currentSession) ===
                  expectedCleanupAuthority.generation &&
                getSessionLifecycleWriterId(currentSession) ===
                  expectedCleanupAuthority.writerId;
              const terminalProjection: ConnectionSession = {
                ...cleanupSeed,
                status: "disconnected",
                backendSessionId: undefined,
              };
              const terminalSession = currentActorStillOwnsBackend
                ? advanceSessionLifecycleAuthorityIfCurrent(
                    terminalProjection,
                    expectedCleanupAuthority,
                    expectedCleanupAuthority.writerId,
                  )
                : null;
              const cleanupAuthority = {
                generation: terminalSession
                  ? getSessionLifecycleActorGeneration(terminalSession)
                  : expectedCleanupAuthority.generation,
                writerId: terminalSession
                  ? getSessionLifecycleWriterId(terminalSession)
                  : expectedCleanupAuthority.writerId,
              };
              let terminalCleanupRevision = getSessionLifecycleRevision(
                terminalSession ?? cleanupSeed,
              );
              const terminalCleanupIsAuthoritative = () => {
                const current = sessionRef.current;
                return (
                  terminalSession != null &&
                  current.id === terminalSession.id &&
                  current.backendSessionId == null &&
                  getSessionLifecycleActorGeneration(current) ===
                    cleanupAuthority.generation &&
                  getSessionLifecycleWriterId(current) ===
                    cleanupAuthority.writerId
                );
              };
              if (terminalSession) {
                setStatusMessage(status.message);
                sessionRef.current = terminalSession;
                publishSessionUpdate(terminalSession, cleanupSeed);

                setRdpSessionId(null);
                sessionIdRef.current = null;
                const resizeCoordinator = desktopResizeCoordinatorRef.current;
                if (
                  resizeCoordinator.pending?.backendSessionId ===
                  backendSessionId
                ) {
                  resizeCoordinator.pending = null;
                }
                if (
                  resizeCoordinator.awaitingNegotiation?.backendSessionId ===
                  backendSessionId
                ) {
                  resizeCoordinator.awaitingNegotiation = null;
                }
                setConnectionStatus((prev) =>
                  prev === "error" ? "error" : "disconnected",
                );
                setIsConnected(false);
              }
              void (async () => {
                await teardownRdpTunnelRef.current();
                const cleanup = await cleanupSessionVpnBackend({
                  // Keep the backend correlation only in the cleanup seed. Every
                  // row published to React/store remains a terminal projection.
                  sessions: [cleanupSeed],
                  protocol: "rdp",
                  backendSessionId,
                  backendAlreadyClosed: true,
                  closeBackend: async () => undefined,
                  onSessionsUpdated: ([updatedSession]) => {
                    if (!updatedSession) return;
                    const releasedCleanupOwnerIds = new Set([
                      ...(updatedSession.vpnLeaseReleaseTombstones ?? []).map(
                        (proof) => proof.ownerId,
                      ),
                      ...(
                        updatedSession.vpnLeaseCleanupQuarantine?.proofs ?? []
                      )
                        .filter((proof) => proof.kind === "release-tombstone")
                        .map((proof) => proof.ownerId),
                    ]);
                    const projectedOwnerIds = [
                      ...new Set([
                        ...sessionVpnLeaseOwnerIds(updatedSession),
                        ...sessionVpnLeaseOwnerIds(cleanupSeed),
                      ]),
                    ].filter(
                      (ownerId) => !releasedCleanupOwnerIds.has(ownerId),
                    );
                    const projectedPrimaryOwnerId =
                      (updatedSession.vpnLeaseOwnerId &&
                      projectedOwnerIds.includes(updatedSession.vpnLeaseOwnerId)
                        ? updatedSession.vpnLeaseOwnerId
                        : undefined) ??
                      (cleanupSeed.vpnLeaseOwnerId &&
                      projectedOwnerIds.includes(cleanupSeed.vpnLeaseOwnerId)
                        ? cleanupSeed.vpnLeaseOwnerId
                        : projectedOwnerIds[0]);
                    const terminalUpdate: ConnectionSession = {
                      ...updatedSession,
                      // Ambiguous legacy owners are fail-closed by cleanup.
                      // Preserve their evidence until an exact release
                      // tombstone proves that an owner was settled.
                      vpnLeaseOwnerId: projectedPrimaryOwnerId,
                      vpnLeaseOwnerIds:
                        projectedOwnerIds.length > 0
                          ? projectedOwnerIds
                          : undefined,
                      status: terminalSession
                        ? updatedSession.status === "error"
                          ? "error"
                          : "disconnected"
                        : cleanupSeed.status,
                      backendSessionId: terminalSession
                        ? undefined
                        : cleanupSeed.backendSessionId,
                      errorMessage: terminalSession
                        ? updatedSession.errorMessage
                        : cleanupSeed.errorMessage,
                      lastActivity: terminalSession
                        ? updatedSession.lastActivity
                        : cleanupSeed.lastActivity,
                      lifecycleActorGeneration: cleanupAuthority.generation,
                      lifecycleWriterId: cleanupAuthority.writerId,
                      lifecycleRevision:
                        Math.max(
                          terminalCleanupRevision,
                          getSessionLifecycleRevision(updatedSession),
                        ) + 1,
                    };
                    delete terminalUpdate.lifecycleActorReservationId;
                    terminalCleanupRevision =
                      getSessionLifecycleRevision(terminalUpdate);
                    if (terminalCleanupIsAuthoritative()) {
                      sessionRef.current = terminalUpdate;
                      const ownerIds = sessionVpnLeaseOwnerIds(terminalUpdate);
                      const primary =
                        terminalUpdate.vpnLeaseOwnerId ?? ownerIds[0] ?? null;
                      vpnLeaseOwnersRef.current = {
                        current: primary,
                        persisted: primary,
                        pending: new Set(
                          ownerIds.filter((ownerId) => ownerId !== primary),
                        ),
                      };
                    }
                    // Always publish the fenced cleanup ledger. A replacement
                    // generation rejects this terminal epoch's actor fields but
                    // can still merge safe release proofs/tombstones.
                    publishSessionUpdate(terminalUpdate, cleanupSeed);
                  },
                });
                cleanup.releasedOwnerIds.forEach((ownerId) => {
                  settledVpnLeaseOwnersRef.current.add(ownerId);
                  safeBackendlessVpnLeaseOwnersRef.current.delete(ownerId);
                });
                if (
                  terminalCleanupIsAuthoritative() &&
                  (cleanup.failures.length > 0 || cleanup.blockedReason)
                ) {
                  setConnectionStatus("error");
                  setStatusMessage(
                    cleanup.sessions[0]?.errorMessage ??
                      cleanup.blockedReason ??
                      "RDP VPN cleanup needs attention.",
                  );
                }
              })();
            }
            break;
        }
      }),
    );

    // Track the last bitmap fingerprint to skip redundant cursor applies.
    // The server sends the same cursor bitmap on every mouse move over the
    // same element — dedup by (width, height, hotspot, first 16 bytes).
    let lastBitmapKey = "";

    track(
      listen<RDPPointerEvent>("rdp://pointer", (event) => {
        const ptr = event.payload;
        if (ptr.session_id !== sessionIdRef.current) return;

        const mode = rdpSettingsRef.current.input?.localCursor ?? "local";
        switch (ptr.pointer_type) {
          case "default":
            lastBitmapKey = "";
            if (mode === "local" || mode === "dot") {
              setCursor({ type: mode === "dot" ? "dot" : "arrow" });
            } else {
              setPointerStyle("default");
            }
            break;
          case "hidden":
            lastBitmapKey = "";
            if (mode === "local") {
              setCursor({ type: "arrow" });
            } else if (mode === "dot") {
              setCursor({ type: "dot" });
            } else {
              setPointerStyle("none");
            }
            break;
          case "bitmap":
            if (ptr.bitmap_rgba && ptr.bitmap_width && ptr.bitmap_height) {
              // Dedup: skip if this is the same cursor bitmap as last time.
              // Key on dimensions + hotspot + first 16 chars of base64 data.
              const bitmapKey = `${ptr.bitmap_width}x${ptr.bitmap_height}:${ptr.hotspot_x},${ptr.hotspot_y}:${ptr.bitmap_rgba.slice(0, 16)}`;
              if (bitmapKey === lastBitmapKey) break;
              lastBitmapKey = bitmapKey;

              try {
                const w = ptr.bitmap_width;
                const h = ptr.bitmap_height;
                const hx = Math.min(ptr.hotspot_x ?? 0, w - 1);
                const hy = Math.min(ptr.hotspot_y ?? 0, h - 1);
                if (w > 256 || h > 256 || w < 1 || h < 1) break;

                const raw = atob(ptr.bitmap_rgba);
                const expectedLen = w * h * 4;
                if (raw.length !== expectedLen) break;

                // Decode base64 to Uint8ClampedArray.
                // Accelerated mode (pointerSoftwareRendering=false) gives
                // non-premultiplied alpha — no conversion needed.
                const rgba = new Uint8ClampedArray(expectedLen);
                for (let i = 0; i < expectedLen; i++) {
                  rgba[i] = raw.charCodeAt(i);
                }

                setCursor({ type: "bitmap", rgba, w, h, hx, hy });
              } catch {
                setCursor({ type: mode === "dot" ? "dot" : "arrow" });
              }
            }
            break;
          case "position":
            break;
        }
      }),
    );

    track(
      listen<RDPStatsEvent>("rdp://stats", (event) => {
        const s = event.payload;
        if (s.session_id !== sessionIdRef.current) return;
        setStats(s);
        if (s.lifecycle) setLifecycle(s.lifecycle);
      }),
    );

    track(
      listen<RDPLifecycleEvent>("rdp://lifecycle", (event) => {
        const snapshot = event.payload;
        if (snapshot.sessionId !== sessionIdRef.current) return;
        setLifecycle(snapshot);
      }),
    );

    track(
      listen<RdpCertFingerprintEvent>(
        "rdp://cert-fingerprint",
        async (event) => {
          const fp = event.payload;
          if (fp.session_id !== sessionIdRef.current) return;
          setCertFingerprint(fp.fingerprint);

          const now = new Date().toISOString();
          const identity: CertIdentity = {
            fingerprint: fp.fingerprint,
            subject: fp.subject || fp.host,
            issuer: fp.issuer,
            firstSeen: now,
            lastSeen: now,
            validFrom: fp.valid_from,
            validTo: fp.valid_to,
            serial: fp.serial,
            signatureAlgorithm: fp.signature_algorithm,
            san: fp.san,
            pem: fp.pem,
          };
          setCertIdentity(identity);

          const conn = connectionRef.current;
          const connId = conn?.id;
          const currentSettings = settingsRef.current;
          // Legacy TLS is a last-resort compatibility fallback for older settings
          // shapes that do not yet have inherited RDP/root policies.
          const policy = resolveEffectiveTrustPolicy(
            conn?.rdpTrustPolicy,
            currentSettings.rdpTrustPolicy,
            currentSettings.trustPolicy,
            currentSettings.tlsTrustPolicy ?? "always-ask",
          );
          let result: TrustVerifyResult;
          try {
            result = await verifyIdentity(
              fp.host,
              fp.port,
              "rdp",
              identity,
              connId,
            );
          } catch {
            setStatusMessage(
              "Certificate trust verification is unavailable. The connection was closed.",
            );
            cleanup();
            return;
          }

          if (result.status === "trusted") return;

          if (result.status === "first-use" && policy === "tofu") {
            try {
              await trustIdentity(
                fp.host,
                fp.port,
                "rdp",
                identity,
                false,
                connId,
              );
            } catch {
              setStatusMessage(
                "Certificate trust could not be saved. The connection was closed.",
              );
              cleanup();
            }
            return;
          }

          if (result.status === "first-use" && policy === "always-trust") {
            try {
              await trustIdentity(
                fp.host,
                fp.port,
                "rdp",
                identity,
                false,
                connId,
              );
            } catch {
              setStatusMessage(
                "Certificate trust could not be saved. The connection was closed.",
              );
              cleanup();
            }
            return;
          }

          setTrustPrompt(result);
        },
      ),
    );

    track(
      listen<RDPTimingEvent>("rdp://timing", (event) => {
        const t = event.payload;
        if (t.session_id !== sessionIdRef.current) return;
        setConnectTiming(t);
      }),
    );

    track(
      listen<{ session_id: string; backend: string }>(
        "rdp://render-backend",
        (event) => {
          const rb = event.payload;
          if (rb.session_id !== sessionIdRef.current) return;
          setActiveRenderBackend(rb.backend);
          debugLog(`Render backend: ${rb.backend}`);
        },
      ),
    );

    track(
      listen<{ session_id: string; reason: "reconnect-required" }>(
        "rdp://clipboard-unavailable",
        (event) => {
          const actor = rdpStatusAuthorityRef.current;
          if (
            cleaned ||
            !actor ||
            event.payload.session_id !== actor.backendSessionId ||
            event.payload.reason !== "reconnect-required" ||
            !isClipboardActorCurrent(actor)
          )
            return;
          clipboardAppliedRef.current = null;
          clipboardPolicyRef.current = {
            ...clipboardPolicyRef.current,
            generation: clipboardPolicyRef.current.generation + 1,
          };
          const paste = clipboardPasteRef.current;
          const message =
            "RDP clipboard is unavailable. Reconnect this session.";
          paste?.finish(message);
          clipboardPasteRef.current = null;
          setClipboardPasteBusy(false);
          setClipboardPolicyStatus("error");
          const copy = clipboardCopyRef.current;
          if (copy?.actor === actor) finishClipboardCopy(copy, message);
          else if (!paste) toast.warning(message);
        },
      ),
    );

    // Clipboard events belong only to the active actor and remote snapshot.
    track(
      listen<{ session_id: string; has_text: boolean; generation: number }>(
        "rdp://clipboard-formats",
        (event) => {
          const cf = event.payload;
          const actor = rdpStatusAuthorityRef.current;
          if (
            cleaned ||
            !actor ||
            cf.session_id !== actor.backendSessionId ||
            !isClipboardActorCurrent(actor) ||
            !Number.isSafeInteger(cf.generation) ||
            cf.generation < 0
          )
            return;
          let remote = remoteClipboardRef.current;
          if (remote?.actor !== actor) {
            remote = { actor, generation: -1, requested: -1 };
            remoteClipboardRef.current = remote;
          }
          if (cf.generation < remote.generation) return;
          remote.generation = cf.generation;
          const copy = clipboardCopyRef.current;
          if (!cf.has_text && copy?.actor === actor) {
            finishClipboardCopy(
              copy,
              "The remote clipboard has no text to copy.",
            );
          }
          if (
            !isClipboardAllowed("server-to-client", actor) ||
            !cf.has_text ||
            remote.requested === cf.generation
          )
            return;
          remote.requested = cf.generation;
          void invoke("rdp_clipboard_paste", {
            sessionId: actor.backendSessionId,
          }).catch(() => {
            if (!cleaned && isClipboardAllowed("server-to-client", actor))
              toast.warning("Remote clipboard could not be requested.");
          });
        },
      ),
    );
    track(
      listen<{ session_id: string; text: string; generation: number }>(
        "rdp://clipboard-data",
        (event) => {
          const cd = event.payload;
          const actor = rdpStatusAuthorityRef.current;
          if (
            cleaned ||
            !actor ||
            cd.session_id !== actor.backendSessionId ||
            typeof cd.text !== "string" ||
            !Number.isSafeInteger(cd.generation) ||
            cd.generation < 0 ||
            !isClipboardActorCurrent(actor)
          )
            return;
          let remote = remoteClipboardRef.current;
          if (remote?.actor !== actor) {
            remote = { actor, generation: -1, requested: -1 };
            remoteClipboardRef.current = remote;
          }
          if (cd.generation < remote.generation) return;
          remote.generation = cd.generation;
          if (!isClipboardAllowed("server-to-client", actor)) return;
          const ownership = clipboardOwnerGenerationRef.current;
          const policyGeneration = clipboardPolicyRef.current.generation;
          const pendingCopy = clipboardCopyRef.current;
          const copy = pendingCopy?.actor === actor ? pendingCopy : null;
          clipboardWriteTailRef.current = clipboardWriteTailRef.current.then(
            async () => {
              if (
                cleaned ||
                ownership !== clipboardOwnerGenerationRef.current ||
                policyGeneration !== clipboardPolicyRef.current.generation ||
                remoteClipboardRef.current?.actor !== actor ||
                remoteClipboardRef.current.generation !== cd.generation ||
                !isClipboardAllowed("server-to-client", actor)
              )
                return;
              try {
                await navigator.clipboard.writeText(cd.text);
                if (copy) {
                  finishClipboardCopy(
                    copy,
                    "Remote clipboard copied.",
                    "success",
                  );
                }
              } catch {
                if (copy) {
                  finishClipboardCopy(
                    copy,
                    "Remote clipboard could not be copied to this device.",
                  );
                } else if (
                  !cleaned &&
                  isClipboardAllowed("server-to-client", actor)
                )
                  toast.warning(
                    "Remote clipboard could not be copied to this device.",
                  );
              }
            },
          );
        },
      ),
    );

    // ─── Audio playback via WebAudio ──────────────────────────────────
    let audioCtx: AudioContext | null = null;
    let audioNextTime = 0;

    track(
      listen<{
        sessionId: string;
        pcmBase64: string;
        channels: number;
        sampleRate: number;
        bitsPerSample: number;
      }>("rdp://audio-data", (event) => {
        const d = event.payload;
        if (d.sessionId !== sessionIdRef.current) return;
        if ((rdpSettingsRef.current.audio?.playbackMode ?? "local") !== "local")
          return;

        if (!audioCtx) {
          audioCtx = new AudioContext({ sampleRate: d.sampleRate });
          audioNextTime = 0;
        }

        // Decode base64 PCM
        const raw = atob(d.pcmBase64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);

        const channels = d.channels || 2;
        const bitsPerSample = d.bitsPerSample || 16;
        const bytesPerSample = bitsPerSample / 8;
        const frameCount = Math.floor(
          bytes.length / (channels * bytesPerSample),
        );
        if (frameCount === 0) return;

        const buffer = audioCtx.createBuffer(
          channels,
          frameCount,
          d.sampleRate,
        );
        const view = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );

        for (let ch = 0; ch < channels; ch++) {
          const channelData = buffer.getChannelData(ch);
          for (let i = 0; i < frameCount; i++) {
            const offset = (i * channels + ch) * bytesPerSample;
            if (offset + 1 >= bytes.length) break;
            // 16-bit signed LE PCM → float [-1, 1]
            const sample = view.getInt16(offset, true);
            channelData[i] = sample / 32768;
          }
        }

        const source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtx.destination);

        // Schedule seamlessly after previous buffer
        const now = audioCtx.currentTime;
        if (audioNextTime < now) audioNextTime = now;
        source.start(audioNextTime);
        audioNextTime += buffer.duration;
      }),
    );

    track(
      listen<{ sessionId: string; left: number; right: number }>(
        "rdp://audio-volume",
        (event) => {
          if (event.payload.sessionId !== sessionIdRef.current) return;
          // WebAudio doesn't have per-channel volume easily; just log
          debugLog(
            `RDP audio volume: L=${(event.payload.left * 100).toFixed(0)}% R=${(event.payload.right * 100).toFixed(0)}%`,
          );
        },
      ),
    );

    track(
      listen<{ sessionId: string }>("rdp://audio-close", (event) => {
        if (event.payload.sessionId !== sessionIdRef.current) return;
        if (audioCtx) {
          audioCtx.close().catch(() => {});
          audioCtx = null;
          audioNextTime = 0;
        }
      }),
    );

    return () => {
      cleaned = true;
      unlisteners.forEach((fn) => fn());
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    };
  }, [
    cleanup,
    dispatch,
    finishClipboardCopy,
    isClipboardAllowed,
    isClipboardActorCurrent,
    publishSessionUpdate,
    toast,
  ]);

  // ─── Connect on mount, disconnect on unmount ───────────────────────

  useEffect(() => {
    const mountedSessionId = session.id;
    sessionActivityMountedRef.current = true;
    initializeRDPConnection();
    return () => {
      const activeSessionId = sessionIdRef.current;
      sessionActivityMountedRef.current = false;
      clearH264RecoveryTimers();
      if (activeSessionId) {
        void setNativeSessionActivity(activeSessionId, false, {
          allowStaleCorrection: false,
          allowWhenUnmounted: true,
        }).catch((error) => {
          debugLog(
            `RDP final inactive display request failed: ${String(error)}`,
          );
        });
      }
      cleanup(mountedSessionId);
      resetFrameBackpressure();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- session.id is the only meaningful trigger
  }, [
    session.id,
    clearH264RecoveryTimers,
    resetFrameBackpressure,
    setNativeSessionActivity,
  ]);

  useEffect(() => {
    if (!rdpSessionId || !isConnected) {
      resetFrameBackpressure();
    }
  }, [rdpSessionId, isConnected, resetFrameBackpressure]);

  // ─── Keep the shared session honest about a dead viewer ────────────
  // The tab bar, session manager and "close dead connections" read the
  // shared session, while the Disconnected/Error overlay reads this hook's
  // local status. Several paths end the viewer locally without publishing
  // (failed reattach, rejected certificate, display-recovery timeout, an
  // attempt that never starts), which left the tab reported as alive.
  // Once the viewer has stayed dead past the settle delay — long enough to
  // skip the initial render, retries and StrictMode remounts — publish it.
  useEffect(() => {
    const isAlive = (status: ConnectionSession["status"]) =>
      status === "connected" ||
      status === "connecting" ||
      status === "reconnecting";
    if (connectionStatus !== "disconnected" && connectionStatus !== "error") {
      return;
    }
    if (!isAlive(session.status)) return;
    const deadStatus = connectionStatus;
    const timer = setTimeout(() => {
      const current = sessionRef.current;
      if (current.id !== session.id || !isAlive(current.status)) return;
      const updatedSession: ConnectionSession = {
        ...current,
        status: deadStatus,
        errorMessage:
          deadStatus === "error" ? statusMessage || undefined : undefined,
        lifecycleRevision: getSessionLifecycleRevision(current) + 1,
      };
      sessionRef.current = updatedSession;
      publishSessionUpdate(updatedSession);
    }, DEAD_VIEWER_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [
    connectionStatus,
    publishSessionUpdate,
    session.id,
    session.status,
    statusMessage,
  ]);

  // Pipeline cleanup is handled by the cleanup() call in the
  // connect-on-mount effect above — no separate unmount effect needed.
  // A second destroy-without-recreate was causing StrictMode to use a
  // dead pipeline on re-mount.

  // ─── Resize to window ──────────────────────────────────────────────

  useEffect(() => {
    const effectGeneration = ++desktopResizeEffectGenerationRef.current;
    const coordinator = desktopResizeCoordinatorRef.current;
    if (coordinator.pending?.logicalSessionId === session.id) {
      coordinator.pending = null;
    }
    if (!isConnected || !rdpSessionId) {
      return;
    }

    const queueResize = (
      width: number,
      height: number,
      mode: RdpDesktopResizeRequest["mode"],
    ) => {
      coordinator.pending = {
        backendSessionId: rdpSessionId,
        logicalSessionId: session.id,
        width,
        height,
        mode,
        generation: effectGeneration,
      };
      desktopResizePumpRef.current();
    };

    if (!rdpSettings.display?.resizeToWindow) {
      const width = rdpSettings.display?.width ?? 1920;
      const height = rdpSettings.display?.height ?? 1080;
      const hasOutstandingAdaptiveRequest = [
        coordinator.inFlight,
        coordinator.awaitingNegotiation,
      ].some(
        (request) =>
          request?.backendSessionId === rdpSessionId &&
          request.logicalSessionId === session.id &&
          request.mode === "adaptive",
      );
      if (
        hasOutstandingAdaptiveRequest ||
        desktopSizeRef.current.width !== width ||
        desktopSizeRef.current.height !== height
      ) {
        // An in-flight adaptive IPC cannot be cancelled. Serialize the fixed
        // request behind it so the newly selected mode is the final backend
        // command as well as the final frontend state.
        queueResize(width, height, "fixed");
      }

      return () => {
        if (desktopResizeEffectGenerationRef.current === effectGeneration) {
          desktopResizeEffectGenerationRef.current++;
        }
        if (coordinator.pending?.generation === effectGeneration) {
          coordinator.pending = null;
        }
      };
    }

    const container = containerRef.current;
    if (!container) return;

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let debouncedSize: { width: number; height: number } | null = null;

    const isCurrentEffect = () =>
      !disposed &&
      desktopResizeEffectGenerationRef.current === effectGeneration &&
      sessionIdRef.current === rdpSessionId &&
      rdpSettingsRef.current.display?.resizeToWindow === true;

    const observer = new ResizeObserver((entries) => {
      if (!isCurrentEffect()) return;
      cachedRectRef.current = null;
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      const w = Math.round(width);
      const h = Math.round(height);
      if (w <= MIN_RDP_VIEWPORT_DIMENSION || h <= MIN_RDP_VIEWPORT_DIMENSION)
        return;

      const matches = (request: RdpDesktopResizeRequest | null): boolean =>
        request?.backendSessionId === rdpSessionId &&
        request.logicalSessionId === session.id &&
        request.width === w &&
        request.height === h;
      if (
        matches(coordinator.inFlight) ||
        matches(coordinator.awaitingNegotiation)
      ) {
        if (coordinator.pending?.logicalSessionId === session.id) {
          coordinator.pending = null;
        }
        debouncedSize = null;
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = null;
        return;
      }
      if (matches(coordinator.pending)) return;
      if (
        !coordinator.inFlight &&
        !coordinator.pending &&
        !coordinator.awaitingNegotiation &&
        desktopSizeRef.current.width === w &&
        desktopSizeRef.current.height === h
      ) {
        return;
      }

      debouncedSize = { width: w, height: h };

      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        const nextSize = debouncedSize;
        debouncedSize = null;
        if (nextSize && isCurrentEffect()) {
          queueResize(nextSize.width, nextSize.height, "adaptive");
        }
      }, 150);
    });

    observer.observe(container);

    return () => {
      disposed = true;
      if (desktopResizeEffectGenerationRef.current === effectGeneration) {
        desktopResizeEffectGenerationRef.current++;
      }
      observer.disconnect();
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = null;
      debouncedSize = null;
      if (coordinator.pending?.generation === effectGeneration) {
        coordinator.pending = null;
      }
    };
  }, [
    isConnected,
    rdpSessionId,
    rdpSettings.display?.height,
    rdpSettings.display?.resizeToWindow,
    rdpSettings.display?.width,
    session.id,
  ]);

  // ─── Input buffering ───────────────────────────────────────────────

  const inputSchedulerRef = useRef<RdpInputScheduler | null>(null);
  inputSchedulerRef.current ??= new RdpInputScheduler(
    (sessionId, events) => invoke("rdp_send_input", { sessionId, events }),
    (error) => {
      debugLog(`Input send error: ${error}`);
      if (error instanceof RdpInputBackpressureError) {
        setStatusMessage(error.message);
        toast.error(error.message);
      }
    },
  );

  useEffect(() => {
    inputSchedulerRef.current?.setSession(isConnected ? rdpSessionId : null);
    return () => inputSchedulerRef.current?.setSession(null);
  }, [isConnected, rdpSessionId]);

  const sendInput = useCallback(
    (events: Record<string, unknown>[], immediate = false) => {
      if (!isConnected || !sessionIdRef.current) return;
      inputSchedulerRef.current?.setSession(sessionIdRef.current);
      inputSchedulerRef.current?.enqueue(events, immediate);
    },
    [isConnected],
  );

  /** Cached canvas bounding rect — invalidated on resize/scroll/fullscreen. */
  const cachedRectRef = useRef<DOMRect | null>(null);
  const reflowFullscreenCanvas = useCallback(() => {
    cachedRectRef.current = null;
    window.requestAnimationFrame(() => {
      cachedRectRef.current = null;
      window.dispatchEvent(new Event("resize"));
    });
  }, []);
  const { isFullscreen, toggleFullscreen } = useSessionFullscreen(session.id, {
    onEnter: reflowFullscreenCanvas,
    onExit: reflowFullscreenCanvas,
  });

  useEffect(() => {
    const invalidateRect = () => {
      cachedRectRef.current = null;
    };
    window.addEventListener("resize", invalidateRect, { passive: true });
    window.addEventListener("scroll", invalidateRect, { passive: true });
    document.addEventListener("fullscreenchange", invalidateRect);

    const canvas = canvasRef.current;
    let canvasObserver: ResizeObserver | undefined;
    if (canvas) {
      canvasObserver = new ResizeObserver(invalidateRect);
      canvasObserver.observe(canvas);
    }

    return () => {
      window.removeEventListener("resize", invalidateRect);
      window.removeEventListener("scroll", invalidateRect);
      document.removeEventListener("fullscreenchange", invalidateRect);
      canvasObserver?.disconnect();
    };
  }, []);
  const scaleCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      let rect = cachedRectRef.current;
      if (!rect) {
        rect = canvas.getBoundingClientRect();
        cachedRectRef.current = rect;
      }
      return mapClientPointToCanvas({
        clientX,
        clientY,
        rect,
        canvasWidth: canvas.width,
        canvasHeight: canvas.height,
        objectFitContain: isFullscreen,
      });
    },
    [isFullscreen],
  );

  // ─── Magnifier ─────────────────────────────────────────────────────

  const updateMagnifier = useCallback(
    (mouseX: number, mouseY: number) => {
      const canvas = canvasRef.current;
      const magCanvas = magnifierCanvasRef.current;
      if (!canvas || !magCanvas) return;

      const magCtx = magCanvas.getContext("2d");
      if (!magCtx) return;

      const fb = frameBufferRef.current;
      const source: CanvasImageSource =
        rendererRef.current && rendererRef.current.type !== "canvas2d" && fb
          ? fb.offscreen
          : canvas;

      const magW = magnifierPipSize;
      const magH = Math.round(magnifierPipSize * 0.75);
      magCanvas.width = magW;
      magCanvas.height = magH;

      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;

      const srcX = mouseX * scaleX;
      const srcY = mouseY * scaleY;
      const srcW = magW / magnifierZoom;
      const srcH = magH / magnifierZoom;

      magCtx.imageSmoothingEnabled = false;
      magCtx.clearRect(0, 0, magW, magH);

      magCtx.drawImage(
        source,
        srcX - srcW / 2,
        srcY - srcH / 2,
        srcW,
        srcH,
        0,
        0,
        magW,
        magH,
      );
    },
    [magnifierZoom, magnifierPipSize, frameBufferRef, rendererRef],
  );

  // ─── Mouse / keyboard handlers ─────────────────────────────────────

  const lastMcpPointer = useRef<{
    actor: string | null;
    point: [number, number];
  } | null>(null);
  useLiveMcpTab(
    session.id,
    !!settings.mcpServer?.allow_session_channels,
    () => {
      const canvas = canvasRef.current;
      const actor = sessionIdRef.current;
      const current = sessionRef.current;
      if (
        !canvas ||
        !canvas.width ||
        !canvas.height ||
        !actor ||
        !isConnected ||
        !mcpFocused ||
        hasSessionVpnCleanupQuarantine(current)
      )
        return;
      captureSessionDatabaseAccess(current)();
      return {
        identity: JSON.stringify([
          actor,
          initGenRef.current,
          getSessionLifecycleActorGeneration(current),
        ]),
        async run(tool, args) {
          const { width, height } = canvas;
          if (tool === "capture_rdp_screen") {
            const pointer = lastMcpPointer.current;
            const [x, y, w, h] = args.region ?? [0, 0, width, height];
            if (
              x < 0 ||
              y < 0 ||
              w < 1 ||
              h < 1 ||
              x + w > width ||
              y + h > height
            )
              return channelFailure("invalid_input");
            const scaled = Math.min(w, args.maxWidth ?? w);
            let surface = canvas;
            if (args.region || scaled !== w) {
              surface = document.createElement("canvas");
              surface.width = scaled;
              surface.height = Math.max(1, Math.round((h * scaled) / w));
              const ctx = surface.getContext("2d");
              if (!ctx) return channelFailure("capture_failed");
              ctx.drawImage(canvas, x, y, w, h, 0, 0, scaled, surface.height);
            }
            const data = surface
              .toDataURL("image/jpeg", (args.jpegQuality ?? 86) / 100)
              .split(",")[1];
            if (!data || data.length > 4 * 1024 * 1024)
              return channelFailure("capture_failed");
            return {
              status: "frame",
              width,
              height,
              pointer: pointer?.actor === actor ? pointer.point : null,
              ...(surface === canvas
                ? {}
                : {
                    region: [x, y, w, h],
                    imageSize: [surface.width, surface.height],
                  }),
              data,
            };
          }
          if (tool !== "send_rdp_input") return channelFailure("invalid_input");
          const keyboard = args.action === "type" || args.action === "key";
          if (
            !settings.mcpServer?.allow_session_input ||
            !(keyboard ? keyboardEnabled : mouseEnabled)
          )
            return channelFailure("input_disabled");
          const events = desktopEvents(args, width, height);
          if (!events?.length) return channelFailure("invalid_input");
          await invoke("rdp_send_input", { sessionId: actor, events });
          if (canvasRef.current === canvas && sessionIdRef.current === actor)
            signalMcpPointer(canvas, {
              action: args.action!,
              x: args.x,
              y: args.y,
            });
          if (!keyboard)
            lastMcpPointer.current = { actor, point: [args.x!, args.y!] };
          return { status: "submitted" };
        },
      };
    },
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (!isConnected) return;
      if (mouseEnabled) {
        const point = scaleCoords(e.clientX, e.clientY);
        if (!point) return;
        const { x, y } = point;
        lastMcpPointer.current = { actor: sessionIdRef.current, point: [x, y] };
        sendInput([{ type: "MouseMove", x, y }]);
      }

      if (magnifierActive) {
        let rect = cachedRectRef.current;
        if (!rect) {
          const canvas = canvasRef.current;
          if (canvas) {
            rect = canvas.getBoundingClientRect();
            cachedRectRef.current = rect;
          }
        }
        if (rect) {
          const mx = e.clientX - rect.left;
          const my = e.clientY - rect.top;
          setMagnifierPos({ x: mx, y: my });
          updateMagnifier(mx, my);
        }

        // Auto-reposition PiP when cursor approaches its corner.
        // Default: bottom-right ↔ bottom-left (same level, swap sides).
        // Fully configurable via magnifierAltCorner.
        const container = containerRef.current;
        if (container) {
          const cRect = container.getBoundingClientRect();
          const relX = e.clientX - cRect.left;
          const relY = e.clientY - cRect.top;
          const threshold = magnifierPipSize + 40;
          const nearRight = relX > cRect.width - threshold;
          const nearBottom = relY > cRect.height - threshold;
          const nearLeft = relX < threshold;
          const nearTop = relY < threshold;

          setMagnifierCorner((prev) => {
            // Check if cursor is in the current corner's zone
            const inZone =
              (prev === "bottom-right" && nearRight && nearBottom) ||
              (prev === "bottom-left" && nearLeft && nearBottom) ||
              (prev === "top-right" && nearRight && nearTop) ||
              (prev === "top-left" && nearLeft && nearTop);
            if (!inZone) return prev;

            // Move to the configured alt corner
            const altMap: Record<string, typeof prev> = {
              "bottom-right": "bottom-left",
              "bottom-left": "bottom-right",
              "top-right": "top-left",
              "top-left": "top-right",
            };
            return altMap[prev] ?? prev;
          });
        }
      }
    },
    [
      isConnected,
      mouseEnabled,
      scaleCoords,
      sendInput,
      magnifierActive,
      updateMagnifier,
      magnifierPipSize,
    ],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (!isConnected || !mouseEnabled) return;
      e.preventDefault();
      (e.target as HTMLCanvasElement).focus();
      const point = scaleCoords(e.clientX, e.clientY);
      if (!point) return;
      const { x, y } = point;
      sendInput(
        [
          {
            type: "MouseButton",
            x,
            y,
            button: mouseButtonCode(e.button),
            pressed: true,
          },
        ],
        true,
      );
    },
    [isConnected, mouseEnabled, scaleCoords, sendInput],
  );

  const handleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (!isConnected || !mouseEnabled) return;
      const point = scaleCoords(e.clientX, e.clientY);
      if (!point) return;
      const { x, y } = point;
      sendInput(
        [
          {
            type: "MouseButton",
            x,
            y,
            button: mouseButtonCode(e.button),
            pressed: false,
          },
        ],
        true,
      );
    },
    [isConnected, mouseEnabled, scaleCoords, sendInput],
  );

  // Native WheelEvent: the canvas registers this through `useNonPassiveWheel`
  // so `preventDefault()` applies. React's own wheel listener is passive.
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      if (!isConnected || !mouseEnabled) return;
      e.preventDefault();
      const point = scaleCoords(e.clientX, e.clientY);
      if (!point) return;
      const { x, y } = point;
      const horizontal = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);

      // RDP wheel units: 120 = one notch.  Positive = scroll up / left.
      // Browser deltaY: positive = scroll down, so we negate.
      // Browser deltaX: positive = scroll right, so we negate for RDP convention.
      const rawDelta = horizontal ? -(e.deltaX || e.deltaY) : -e.deltaY;

      if (smoothScroll) {
        // Accumulate fractional deltas (trackpads / high-res mice send many
        // small events).  Send an RDP wheel event only when a full notch
        // (120 units, scaled by scrollSpeed) has been accumulated.
        const accum = wheelAccumRef.current;
        const key = horizontal ? "h" : "v";
        // Scale: browser pixel deltas typically range 1-150 per event.
        // A standard mouse notch is ~100px in most browsers.
        // We map browser pixels → RDP wheel units with the speed multiplier.
        accum[key] += rawDelta * scrollSpeed;

        const NOTCH = 120;
        while (Math.abs(accum[key]) >= NOTCH) {
          const sign = accum[key] > 0 ? 1 : -1;
          sendInput(
            [{ type: "Wheel", x, y, delta: sign * NOTCH, horizontal }],
            true,
          );
          accum[key] -= sign * NOTCH;
        }
      } else {
        // Legacy mode: snap each event to ±120, apply speed multiplier
        // by scaling the number of notches sent.
        const notches =
          Math.round((rawDelta * scrollSpeed) / 120) || Math.sign(rawDelta);
        if (notches !== 0) {
          sendInput(
            [{ type: "Wheel", x, y, delta: notches * 120, horizontal }],
            true,
          );
        }
      }
    },
    [
      isConnected,
      mouseEnabled,
      scaleCoords,
      sendInput,
      scrollSpeed,
      smoothScroll,
    ],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (isCanvasReleaseCombo(e.nativeEvent)) {
        e.preventDefault();
        canvasRef.current?.blur();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        return;
      }
      if (!isConnected || !keyboardEnabled) return;
      e.preventDefault();
      const key = e.nativeEvent;
      const scan = keyToScancode(key);
      if (scan && /^(Control|Shift|Alt|Meta)(Left|Right)$/.test(key.code))
        clipboardPhysicalModifiersRef.current.set(key.code, scan);
      const pasteShortcut =
        key.ctrlKey &&
        !key.shiftKey &&
        !key.altKey &&
        !key.metaKey &&
        key.code === "KeyV"
          ? "ctrl-v"
          : key.shiftKey &&
              !key.ctrlKey &&
              !key.altKey &&
              !key.metaKey &&
              key.code === "Insert"
            ? "shift-insert"
            : null;
      if (pasteShortcut && isClipboardDirectionEnabled("client-to-server")) {
        clipboardSuppressedKeysRef.current.add(key.code);
        if (!key.repeat) void handlePasteFromClipboard(pasteShortcut);
        return;
      }

      if (scan) {
        sendInput(
          [
            {
              type: "KeyboardKey",
              scancode: scan.scancode,
              pressed: true,
              extended: scan.extended,
            },
          ],
          true,
        );
      }
    },
    [
      isCanvasReleaseCombo,
      isConnected,
      keyboardEnabled,
      sendInput,
      isClipboardDirectionEnabled,
      handlePasteFromClipboard,
    ],
  );

  const handleKeyUp = useCallback(
    (e: React.KeyboardEvent) => {
      if (clipboardSuppressedKeysRef.current.delete(e.nativeEvent.code)) {
        e.preventDefault();
        return;
      }
      if (isCanvasReleaseCombo(e.nativeEvent)) return;
      const wasModifier = clipboardPhysicalModifiersRef.current.delete(
        e.nativeEvent.code,
      );
      if (!isConnected || (!keyboardEnabled && !wasModifier)) return;
      e.preventDefault();

      const scan = keyToScancode(e.nativeEvent);
      if (scan) {
        sendInput(
          [
            {
              type: "KeyboardKey",
              scancode: scan.scancode,
              pressed: false,
              extended: scan.extended,
            },
          ],
          true,
        );
      }
    },
    [isCanvasReleaseCombo, isConnected, keyboardEnabled, sendInput],
  );

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    toggleFullscreen();
  }, [toggleFullscreen]);

  // ─── Update connection helper ──────────────────────────────────────

  const handleRenameConnection = useCallback(
    (name: string) => {
      if (connection) {
        dispatch({
          type: "UPDATE_CONNECTION",
          payload: { ...connection, name },
        });
      }
    },
    [connection, dispatch],
  );

  const handleUpdateTotpConfigs = useCallback(
    (configs: NonNullable<Connection["totpConfigs"]>) => {
      if (
        connection &&
        connectionRef.current === connection &&
        connectionRef.current.credentialSource?.kind !== "vault"
      ) {
        dispatch({
          type: "UPDATE_CONNECTION",
          payload: { ...connection, totpConfigs: configs },
        });
      }
    },
    [connection, dispatch],
  );

  const handleUpdateServerCertValidation = useCallback(
    (mode: "validate" | "warn" | "ignore") => {
      if (connection) {
        dispatch({
          type: "UPDATE_CONNECTION",
          payload: {
            ...connection,
            rdpSettings: {
              ...connection.rdpSettings,
              security: {
                ...connection.rdpSettings?.security,
                serverCertValidation: mode,
              },
            },
          },
        });
      }
    },
    [connection, dispatch],
  );

  const handleToggleInput = useCallback(
    (key: "mouseEnabled" | "keyboardEnabled", value: boolean) => {
      if (connection) {
        dispatch({
          type: "UPDATE_CONNECTION",
          payload: {
            ...connection,
            rdpSettings: {
              ...connection.rdpSettings,
              input: {
                ...connection.rdpSettings?.input,
                [key]: value,
              },
            },
          },
        });
      }
    },
    [connection, dispatch],
  );

  const handleToggleRedirection = useCallback(
    (
      key: keyof NonNullable<RDPConnectionSettings["deviceRedirection"]>,
      value: boolean,
    ) => {
      if (connection) {
        dispatch({
          type: "UPDATE_CONNECTION",
          payload: {
            ...connection,
            rdpSettings: {
              ...connection.rdpSettings,
              deviceRedirection: {
                ...connection.rdpSettings?.deviceRedirection,
                [key]: value,
              },
            },
          },
        });
        // Send live toggle to running session for supported features
        const sid = sessionIdRef.current;
        if (sid && key === "clipboard") {
          invoke("rdp_toggle_feature", {
            sessionId: sid,
            feature: "clipboard",
            enabled: value,
          }).catch(() => {});
        }
      }
    },
    [connection, dispatch],
  );

  const handleToggleAudio = useCallback(
    (enabled: boolean) => {
      if (connection) {
        dispatch({
          type: "UPDATE_CONNECTION",
          payload: {
            ...connection,
            rdpSettings: {
              ...connection.rdpSettings,
              audio: {
                ...connection.rdpSettings?.audio,
                playbackMode: enabled ? "local" : "disabled",
              },
            },
          },
        });
        // Send live toggle to running session
        const sid = sessionIdRef.current;
        if (sid) {
          invoke("rdp_toggle_feature", {
            sessionId: sid,
            feature: "audio",
            enabled,
          }).catch(() => {});
        }
      }
    },
    [connection, dispatch],
  );

  return {
    // Refs
    vaultTotp,
    canvasRef,
    magnifierCanvasRef,
    containerRef,
    // State
    isConnected,
    connectionStatus,
    statusMessage,
    isFullscreen,
    rdpSessionId,
    desktopSize,
    rdpSettings,
    pointerStyle,
    stats,
    lifecycle,
    magnifierActive,
    setMagnifierActive,
    magnifierPos,
    setMagnifierZoom,
    magnifierCorner,
    magnifierPipSize,
    setMagnifierPipSize,
    certFingerprint,
    certIdentity,
    trustPrompt,
    connectTiming,
    activeRenderBackend,
    activeFrontendRenderer,
    framePressureState,
    frameBackpressureTelemetry,
    activeScheduling: pipelineRef.current?.getActiveScheduling() ?? "vsync",
    tripleBuffered: pipelineRef.current?.getRenderer()?.tripleBuffered ?? false,
    // Derived
    connection: connection
      ? withoutConnectionLocalCredentials(connection)
      : connection,
    magnifierEnabled,
    magnifierZoom,
    perfLabel,
    audioEnabled,
    clipboardEnabled,
    clipboardCanSendToRemote:
      clipboardCanSendToRemote &&
      keyboardEnabled &&
      clipboardPolicyStatus === "ready" &&
      !clipboardPasteBusy,
    clipboardCanReceiveFromRemote:
      clipboardCanReceiveFromRemote && clipboardPolicyStatus === "ready",
    clipboardPolicyStatus,
    colorDepth,
    settings,
    // Recording
    recState,
    startRecording: handleStartRecording,
    pauseRecording: handlePauseRecording,
    resumeRecording: handleResumeRecording,
    // Handlers
    handleScreenshot,
    handleScreenshotToClipboard,
    shareScreenshotWithMcp: settings.mcpServer?.allow_rdp_snapshot
      ? shareScreenshotWithMcp
      : undefined,
    handleStopRecording,
    handleDisconnect,
    handleCopyToClipboard,
    handlePasteFromClipboard,
    handleSendKeys,
    handleSignOut,
    handleForceReboot,
    handleAutoTypeTOTP,
    handleReconnect,
    handleTrustAccept,
    handleTrustReject,
    handleRetry,
    initializeRDPConnection,
    toggleFullscreen: handleToggleFullscreen,
    handleRenameConnection,
    handleUpdateTotpConfigs,
    captureCredentialTarget,
    handleUpdateServerCertValidation,
    handleToggleInput,
    handleToggleRedirection,
    handleToggleAudio,
    mouseEnabled,
    keyboardEnabled,
    // Input handlers
    handleMouseMove,
    handleMouseDown,
    handleMouseUp,
    handleWheel,
    handleKeyDown,
    handleKeyUp,
    handleContextMenu,
  };
}

export type RDPClientMgr = ReturnType<typeof useRDPClient>;
