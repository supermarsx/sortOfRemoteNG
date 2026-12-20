import { perfMark } from "./utils/perf/metrics";
import { uniqueSessionsById } from "./utils/session/uniqueSessions";
import { useSecureClipboardConfig } from "./hooks/security/useSecureClipboardConfig";
import { requestInPlaceSshReconnect } from "./utils/ssh/sshReconnectEvent";
import {
  revealSessionInLayout,
  SESSION_REVEAL_EVENT,
} from "./utils/session/revealSession";
import { useSessionRevealFeedback } from "./hooks/session/useSessionRevealFeedback";
import React, {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import dynamic from "next/dynamic";
import { useTrustCenterSession } from "./hooks/security/useTrustCenterSession";
import { useSecurityToolSession } from "./hooks/security/useSecurityToolSession";
import { useIconExplorerSession } from "./hooks/icons/useIconExplorerSession";
import { useDocumentSession } from "./hooks/documents/useDocumentSession";
import { useTabPreloaders } from "./hooks/app/useTabPreloaders";
import { useCacheScope } from "./hooks/perf/useCacheScope";
import { useStartupPrefetch } from "./hooks/app/useStartupPrefetch";
import { Monitor, Zap, Plus, Database } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen, emitTo } from "@tauri-apps/api/event";
import {
  Connection,
  ConnectionSession,
  TabLayout,
  TabLayoutMode,
} from "./types/connection/connection";
import { resolveConnectionDeleteConfirmation } from "./utils/behavior/legacyBehavior";
import {
  buildTabLayout,
  clampGridDim,
  hasFreeSlot,
} from "./utils/session/tabLayoutBuilder";
import { isRealConnectionSession } from "./utils/session/sessionClassification";
import { formatSessionCloseLabel } from "./utils/session/sessionClose";
import {
  CloudSyncProvider,
  GlobalSettings,
  defaultCloudSyncConfig,
} from "./types/settings/settings";
import {
  cloudSyncStatusUpdate,
  providersFromCloudSyncConfig,
  syncCloudTargets,
  syncTargetsFromCloudSyncConfig,
} from "./utils/services/cloudSyncService";
import { SettingsManager } from "./utils/settings/settingsManager";
import { useCloudSyncScheduler } from "./hooks/sync/useCloudSyncScheduler";
import { showCloudSyncReviewToast } from "./components/sync/cloudSyncReviewToast";
import { StatusChecker } from "./utils/connection/statusChecker";
import { DatabaseManager } from "./utils/connection/databaseManager";
import { captureSessionDatabaseAccess } from "./utils/session/sessionDatabaseOwnership";
import {
  DatabaseNotFoundError,
  InvalidPasswordError,
} from "./utils/core/errors";
import { useSessionManager } from "./hooks/session/useSessionManager";
import { useSessionHostHeartbeat } from "./hooks/session/useSessionHostHeartbeat";
import { useAppLifecycle } from "./hooks/window/useAppLifecycle";
import { useAppFormPrivacy } from "./hooks/window/useAppFormPrivacy";
import { ConnectionProvider } from "./contexts/ConnectionProvider";
import { useConnections } from "./contexts/useConnections";
import { collectConnectionSubtreeIds } from "./utils/connection/recycleBin";
import { ToastProvider, useToastContext } from "./contexts/ToastContext";
import type { DatabaseOpenObserver } from "./types/connection/databaseOpening";
import {
  databaseAccessErrorMessage,
  isDatabaseOpenCancellation,
} from "./utils/connection/databaseOpening";
import { useDatabaseOpenNotification } from "./hooks/connection/useDatabaseOpenNotification";
import { SettingsProvider } from "./contexts/SettingsContext";
import { SessionFullscreenProvider } from "./contexts/SessionFullscreenProvider";
import { useSessionFullscreenController } from "./hooks/session/useSessionFullscreen";
import { UnlockScreen } from "./components/encryption/UnlockScreen";
import { useGlobalEncryptionGuard } from "./hooks/settings/useGlobalEncryptionGuard";
import { clearGlobalLockViews } from "./utils/security/clearGlobalLockViews";
import { SettingsStorageNotice } from "./components/encryption/SettingsStorageNotice";
import { DatabaseAccessNotice } from "./components/encryption/DatabaseAccessNotice";
import { useDatabaseAccessSuspension } from "./hooks/settings/useDatabaseAccessSuspension";
import { AutoLockController } from "./components/encryption/AutoLockController";
import { Sidebar } from "./components/connection/Sidebar";
import { SessionTabs } from "./components/session/SessionTabs";
import type { SettingsTabId } from "./components/SettingsDialog/settingsConstants";
import { TabLayoutControls } from "./components/session/TabLayoutControls";
import { ErrorBoundary } from "./components/app/ErrorBoundary";
import { PromptHost } from "./components/ui/dialogs/PromptHost";
import { SplashScreen } from "./components/app/SplashScreen";
import { CriticalErrorScreen } from "./components/app/CriticalErrorScreen";
import { MemoryWatchdogController } from "./components/app/MemoryWatchdogController";
import { TerminalBufferController } from "./components/app/TerminalBufferController";
import {
  ToolKey,
  createToolSession,
  getToolProtocol,
  findExistingToolSession,
  sessionManagerNavigation,
  selectDetachedSessionManager,
  isToolProtocol,
} from "./components/app/toolSession";
import { generateId } from "./utils/core/id";
import { activateNewToolTab } from "./utils/session/activateNewToolTab";
import { useTooltipSystem } from "./hooks/window/useTooltipSystem";
import { useWindowControls } from "./hooks/window/useWindowControls";
import { useWindowTheme } from "./hooks/window/useWindowTheme";
import { useWindowPersistence } from "./hooks/window/useWindowPersistence";
import { useDetachedSessionEvents } from "./hooks/session/useDetachedSessionEvents";
import { useCloseTabShortcut } from "./hooks/session/useCloseTabShortcut";
import { useWindowManager } from "./hooks/window/useWindowManager";
import { useBehaviorWindowLifecycle } from "./hooks/window/useBehaviorWindowLifecycle";
import { AppToolbar } from "./components/app/AppToolbar";
import { AppBottomBars } from "./components/app/AppBottomBars";
import { WorkspaceMcpRequest } from "./components/app/WorkspaceMcpRequest";
import { AUTOMATION_INDICATOR_COLORS } from "./types/settings/automationActivity";
import { announceMcpAction } from "./hooks/app/useAutomationActivity";
import { useResizeHandlers } from "./hooks/window/useResizeHandlers";
import { useSessionDetach } from "./hooks/session/useSessionDetach";
import { useNativeDisplayedSessionIds } from "./utils/session/nativeBrowserDisplay";
import { useRuntimeConnectionLaunch } from "./hooks/session/useRuntimeConnectionLaunch";
import { useUpdaterAutoCheck } from "./hooks/updater/useUpdaterAutoCheck";
import { useStartupFailureAlerts } from "./hooks/app/useStartupFailureAlerts";
import { useOriginBrowserPrewarm } from "./hooks/protocol/useOriginBrowserPrewarm";
import { useOriginBrowserRecovery } from "./hooks/protocol/useOriginBrowserRecovery";
import { useSettingsWriteFailureAlerts } from "./hooks/app/useSettingsWriteFailureAlerts";
import { resolveStartupWindowAction } from "./utils/window/trayPolicy";
import {
  applyStartupWindowAction,
  handleCloseToTrayRequest,
} from "./utils/window/trayRuntime";
// t5-e4: global reachability-check modal — listens for `bulk-check-connections` CustomEvent.
import { CheckConnectionsModalMount } from "./components/connection/CheckConnectionsModal";

const AppDialogs = dynamic(
  () =>
    import("./components/app/AppDialogs").then((module) => module.AppDialogs),
  { ssr: false },
);

// Code-split, not needed for first paint. useStartupPrefetch warms these
// chunks through the idle preload scheduler once the app is ready.
const SessionViewer = dynamic(
  () =>
    import("./components/session/SessionViewer").then(
      (module) => module.SessionViewer,
    ),
  { ssr: false },
);
const TabLayoutManager = dynamic(
  () =>
    import("./components/session/TabLayoutManager").then(
      (module) => module.TabLayoutManager,
    ),
  { ssr: false },
);
const ScriptTrustReconciler = dynamic(
  () =>
    import("./components/recording/scriptTrust/ScriptTrustReconciler").then(
      (module) => module.ScriptTrustReconciler,
    ),
  { ssr: false },
);
const DebugPanel = dynamic(
  () =>
    import("./components/debug/DebugPanel").then((module) => module.DebugPanel),
  { ssr: false },
);

// Dev-only perf counters overlay (renders only with ?perf=1 / localStorage.sorngPerf=1).
// NODE_ENV is inlined at build time, so production bundles drop the import.
const PerfOverlay =
  process.env.NODE_ENV !== "production"
    ? dynamic(() => import("./components/debug/PerfOverlay"), { ssr: false })
    : null;

function initialLayout(settings: GlobalSettings): TabLayout {
  const saved = settings.tabLayoutState;
  return buildTabLayout(
    saved?.mode ?? settings.defaultTabLayout ?? "tabs",
    [],
    {
      customCols: saved?.customCols,
      customRows: saved?.customRows,
    },
  );
}

function layoutKey(layout: TabLayout): string {
  return JSON.stringify([layout.mode, layout.customCols, layout.customRows]);
}

const TRAY_QUIT_REQUESTED_EVENT = "tray-quit-requested";

/**
 * Core application component responsible for rendering the main layout and
 * managing global application state.
 */
const AppContent: React.FC = () => {
  const { toast } = useToastContext();
  useAppFormPrivacy();
  const { begin: beginDatabaseOpening } = useDatabaseOpenNotification();
  const { t } = useTranslation();
  const {
    state,
    dispatch,
    loadData,
    saveData,
    flushPendingSave,
    recycleBin,
    credentialVault,
    automationLibrary,
    documents,
    databaseAvailability,
  } = useConnections();
  const sessionFullscreen = useSessionFullscreenController();
  const isSessionFullscreen = sessionFullscreen?.activeSessionId != null;
  const settingsManager = SettingsManager.getInstance();
  const [showQuickConnect, setShowQuickConnect] = useState(false); // quick connect dialog visibility
  const [showDatabasePanel, setShowDatabasePanel] = useState(false); // collection selector visibility
  const [showSettings, setShowSettings] = useState(false); // settings dialog visibility
  // Deep-link target for the settings tab/dialog. `nonce` distinguishes two
  // requests for the same tab so re-clicking an "open settings" affordance
  // returns to that tab even when the settings tab is already mounted.
  const [settingsTabRequest, setSettingsTabRequest] = useState<{
    tab?: SettingsTabId;
    nonce: number;
  }>({ nonce: 0 });
  const [databasePanelInitialTab, setDatabasePanelInitialTab] = useState<
    "collections" | undefined
  >(undefined);
  const [rdpPanelWidth, setRdpPanelWidth] = useState(380);
  // isRdpPanelResizing is in useResizeHandlers hook
  const [showErrorLog, setShowErrorLog] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showDebugPanel, setShowDebugPanel] = useState(false);
  const [diagnosticsConnection, setDiagnosticsConnection] =
    useState<Connection | null>(null);
  const [pendingLaunchConnectionId, setPendingLaunchConnectionId] = useState<
    string | null
  >(null);
  const [tabLayout, setTabLayout] = useState<TabLayout>(() =>
    initialLayout(settingsManager.getSettings()),
  );
  const lastPersistedTabLayoutRef = useRef<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(320); // sidebar width in pixels
  // isResizing state is in useResizeHandlers hook
  const [sidebarPosition, setSidebarPosition] = useState<"left" | "right">(
    "left",
  ); // sidebar position
  const [dialogState, setDialogState] = useState<{
    isOpen: boolean;
    message: string;
    title?: string;
    confirmText?: string;
    cancelText?: string;
    variant?: "default" | "danger" | "warning";
    onConfirm: () => void;
    onCancel?: () => void;
    // P9: optional middle button — used by the folder-delete dialog
    // to offer "Keep connections, reparent to <folder>" as an
    // alternative to the cascade delete.
    secondaryAction?: {
      label: string;
      onClick: () => void;
      variant?: "default" | "warning";
    };
  }>({
    isOpen: false,
    message: "",
    onConfirm: () => {},
  }); // confirm dialog state
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const [appSettings, setAppSettings] = useState(() =>
    settingsManager.getSettings(),
  );
  const [appSettingsLoaded, setAppSettingsLoaded] = useState(false);
  // windowSaveTimeout and sidebarSaveTimeout are in useWindowPersistence hook
  const lastWorkAtRef = useRef<number>(Date.now());
  const hasUnsavedWorkRef = useRef(false);
  const [showSplash, setShowSplash] = useState(true);
  const handleSplashComplete = useCallback(() => {
    perfMark("startup:splash-dismissed");
    setShowSplash(false);
  }, []);
  const closingMainRef = useRef(false);
  const pendingCloseRef = useRef<(() => void) | null>(null);
  const awaitingCloseConfirmRef = useRef(false);
  const trayQuitRequestedRef = useRef(false);
  const startupWindowAppliedRef = useRef(false);
  const trayVisibilitySyncRef = useRef<Promise<void>>(Promise.resolve());

  const statusChecker = StatusChecker.getInstance();
  const databaseManager = DatabaseManager.getInstance();

  const syncTrayVisibility = useCallback((visible: boolean): Promise<void> => {
    const operation = trayVisibilitySyncRef.current.then(() =>
      invoke<void>("set_tray_icon_visible", { visible }),
    );
    // Keep later changes moving after a failed native update while returning
    // the original operation so callers can choose a reachability-safe fallback.
    trayVisibilitySyncRef.current = operation.catch(() => undefined);
    return operation;
  }, []);

  const {
    activeSessionId,
    setActiveSessionId,
    handleConnect,
    handleQuickConnect,
    handleSessionClose,
    handleSessionsClose,
    retrySessionClose,
    forceSessionClose,
    sessionCloseStates,
    restoreSession,
    handleIntegrationSessionState,
    confirmDialog,
    emitWindowSignal,
  } = useSessionManager();
  // Claim live backend sessions with the host so only truly orphaned ones are
  // reaped after the grace period; flags tabs whose session vanished.
  useSessionHostHeartbeat();
  useRuntimeConnectionLaunch(handleConnect);

  const {
    requestClose: requestMainWindowClose,
    cancelClose: cancelMainWindowClose,
    confirmClose: confirmMainWindowClose,
  } = useBehaviorWindowLifecycle({
    windowId: "main",
    kind: "main",
    activeSessionId,
    receiveDetachedSignals: true,
    onSignal: async (signal) => {
      await emitWindowSignal(signal);
    },
  });

  const { isInitialized, initProgress, initStatus, criticalError } =
    useAppLifecycle({
      handleConnect,
      restoreSession,
      setShowDatabasePanel: useCallback((visible: boolean) => {
        if (visible) {
          setDatabasePanelInitialTab("collections");
          toolShowSetters.current.database(true);
        }
        setShowDatabasePanel(visible);
      }, []),
    });

  const appReady = isInitialized;

  // Extracted hooks
  const {
    isAlwaysOnTop,
    isWindowPermissionError,
    handleMinimize,
    handleToggleTransparency,
    handleToggleAlwaysOnTop,
    handleRepatriateWindow,
    handleMaximize,
    handleOpenDevtools,
    handleClose,
    handleSnapWindow,
    handleToggleFullscreen,
    handleReloadFrontend,
  } = useWindowControls(appSettings, settingsManager);
  useTooltipSystem();
  useWindowTheme(appSettings, isWindowPermissionError);
  useWindowPersistence(
    appSettings,
    settingsManager,
    isInitialized,
    isWindowPermissionError,
    sidebarWidth,
    setSidebarWidth,
    sidebarPosition,
    setSidebarPosition,
    state.sidebarCollapsed,
    dispatch,
  );
  useDetachedSessionEvents(
    handleSessionClose,
    state.sessions,
    dispatch,
    setActiveSessionId,
  );
  useCloseTabShortcut(state.sessions, activeSessionId, handleSessionClose);
  const openTrustCenter = useTrustCenterSession(setActiveSessionId);
  const openCredentialVault = useSecurityToolSession(
    "credentialVault",
    setActiveSessionId,
  );
  const openHardwareKeys = useSecurityToolSession(
    "hardwareKeys",
    setActiveSessionId,
  );
  const openIconExplorer = useIconExplorerSession(setActiveSessionId);
  const openDocuments = useDocumentSession(setActiveSessionId);
  useTabPreloaders(appReady);
  useCacheScope();
  useStartupPrefetch(appReady);
  useUpdaterAutoCheck({ enabled: appReady, startDelayMs: 10_000 });
  useStartupFailureAlerts();
  useSettingsWriteFailureAlerts();
  useSecureClipboardConfig(appSettings.secureClipboardMaxMiB);
  const {
    registry: wmRegistry,
    registerWindow: wmRegisterWindow,
    detachRef: wmDetachRef,
    reattachSession: wmReattachSession,
  } = useWindowManager({
    sessions: state.sessions,
    connections: state.connections,
    tabGroups: state.tabGroups,
    dispatch,
    setActiveSessionId,
    handleSessionClose,
  });
  const { handleMouseDown, handleRdpPanelMouseDown } = useResizeHandlers(
    sidebarPosition,
    setSidebarWidth,
    setRdpPanelWidth,
    layoutRef,
  );

  // ─── Tool Tab Mode ──────────────────────────────────────────────
  // All tools open as session tabs. Use a ref for the latest sessions
  // so the callback never needs to be re-created.
  const sessionsRef = useRef(state.sessions);
  useEffect(() => {
    sessionsRef.current = state.sessions;
  }, [state.sessions]);

  /** Focus a detached Tauri window by its label. */
  const focusDetachedWindow = useCallback((windowId: string) => {
    getAllWindows()
      .then((windows) => {
        const win = windows.find((w) => w.label === windowId);
        if (win) {
          win.setFocus().catch(() => undefined);
          win.unminimize().catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }, []);

  /**
   * Creates a setter that opens/focuses a tool as a session tab.
   * Passing `true` opens or focuses the tab; any other value is a no-op.
   */
  const makeToolSetter = useCallback(
    (toolKey: ToolKey): React.Dispatch<React.SetStateAction<boolean>> => {
      return ((v: boolean | ((prev: boolean) => boolean)) => {
        if (v !== true) return;
        const existing = findExistingToolSession(sessionsRef.current, toolKey);
        if (existing) {
          const navigation = sessionManagerNavigation(toolKey);
          const selectedDetachedManager = selectDetachedSessionManager(
            wmRegistry.current,
            existing,
          );
          if (navigation || selectedDetachedManager) {
            const update = {
              id: existing.id,
              name: navigation ? "Session Manager" : existing.name,
              ...(navigation ? { sessionManagerView: navigation } : {}),
            };
            sessionsRef.current = sessionsRef.current.map((session) =>
              session.id === existing.id ? { ...session, ...update } : session,
            );
            dispatch({ type: "UPDATE_SESSION", payload: update });
          }
          if (existing.layout?.isDetached && existing.layout.windowId) {
            focusDetachedWindow(existing.layout.windowId);
            return;
          }
          setActiveSessionId(existing.id);
        } else {
          const session = createToolSession(toolKey);
          // Claim immediately so repeated shortcut clicks before React commits
          // still focus the same new tab.
          sessionsRef.current = [...sessionsRef.current, session];
          dispatch({ type: "ADD_SESSION", payload: session });
          activateNewToolTab(session, setActiveSessionId);
        }
      }) as React.Dispatch<React.SetStateAction<boolean>>;
    },
    [dispatch, setActiveSessionId, focusDetachedWindow, wmRegistry],
  );

  // Build wrapped setters once — they're stable because makeToolSetter
  // only depends on stable refs and dispatch.
  const toolShowSetters = useRef<
    Record<ToolKey, React.Dispatch<React.SetStateAction<boolean>>>
  >(null!);
  if (toolShowSetters.current === null) {
    const keys: ToolKey[] = [
      "performanceMonitor",
      "shortcutManager",
      "proxyChain",
      "internalProxy",
      "wol",
      "networkScanner",
      "networkToolkit",
      "bulkSsh",
      "serverStats",
      "mcpServer",
      "importExport",
      "scriptManager",
      "macroManager",
      "recordingManager",
      "windowsBackup",
      "diagnostics",
      "settings",
      "rdpSessions",
      "tagManager",
      "tabGroupManager",
      "connectionEditor",
      "bulkEditor",
      "database",
    ];
    const result = {} as Record<
      ToolKey,
      React.Dispatch<React.SetStateAction<boolean>>
    >;
    for (const key of keys) result[key] = makeToolSetter(key);
    toolShowSetters.current = result;
  }

  useOriginBrowserRecovery({
    activateSession: setActiveSessionId,
    openDatabases: () => toolShowSetters.current.database(true),
    openQuickConnect: () => setShowQuickConnect(true),
  });

  // Restore frontend tabs for backend RDP sessions that survived a reload.
  // Runs once on startup — checks list_rdp_sessions for connected sessions
  // that don't have a matching frontend tab, and creates them.
  const rdpRestoredRef = useRef(false);
  useEffect(() => {
    if (!appReady || rdpRestoredRef.current) return;
    rdpRestoredRef.current = true;

    (async () => {
      try {
        const backendSessions = await invoke<
          Array<{
            id: string;
            connectionId?: string;
            host: string;
            port: number;
            connected: boolean;
            desktopWidth: number;
            desktopHeight: number;
          }>
        >("list_rdp_sessions");

        const connectedSessions = backendSessions.filter((s) => s.connected);
        if (connectedSessions.length === 0) return;

        for (const bs of connectedSessions) {
          // Skip if a frontend session already exists for this backend session
          const existing = state.sessions.find(
            (s) =>
              s.protocol === "rdp" &&
              (s.connectionId === bs.connectionId ||
                s.backendSessionId === bs.id),
          );
          if (existing) continue;

          const connection = bs.connectionId
            ? state.connections.find((c) => c.id === bs.connectionId)
            : state.connections.find(
                (c) =>
                  c.hostname === bs.host &&
                  (c.port || 3389) === bs.port &&
                  c.protocol === "rdp",
              );

          const newSession: ConnectionSession = {
            id: generateId(),
            connectionId: connection?.id || bs.connectionId || bs.id,
            name: connection?.name || `${bs.host}:${bs.port}`,
            status: "connected",
            startTime: new Date(),
            protocol: "rdp",
            hostname: bs.host,
            reconnectAttempts: 0,
            maxReconnectAttempts: 3,
          };

          dispatch({ type: "ADD_SESSION", payload: newSession });
          // RDPClient will mount and auto-detect the existing backend session
          // via list_rdp_sessions → attach_rdp_session, receiving the full
          // framebuffer immediately.
        }
      } catch {
        // Backend may not be ready yet — not an error
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- appReady is the one meaningful trigger
  }, [appReady]);

  const handleQuickConnectWithHistory = useCallback(
    (payload: {
      hostname: string;
      protocol: string;
      username?: string;
      password?: string;
      domain?: string;
      authType?: "password" | "key";
      privateKey?: string;
      passphrase?: string;
      basicAuthUsername?: string;
      basicAuthPassword?: string;
      httpVerifySsl?: boolean;
    }) => {
      if (appSettings.quickConnectHistoryEnabled) {
        const entry = {
          hostname: payload.hostname,
          protocol: payload.protocol,
          username: payload.username,
          authType: payload.authType,
        };
        const current = appSettings.quickConnectHistory ?? [];
        const next = [
          entry,
          ...current.filter(
            (item) =>
              item.hostname !== entry.hostname ||
              item.protocol !== entry.protocol ||
              item.username !== entry.username ||
              item.authType !== entry.authType,
          ),
        ].slice(0, 12);
        settingsManager
          .saveSettings({ quickConnectHistory: next }, { silent: true })
          .catch(console.error);
      }
      handleQuickConnect(payload);
    },
    [
      appSettings.quickConnectHistory,
      appSettings.quickConnectHistoryEnabled,
      handleQuickConnect,
      settingsManager,
    ],
  );

  const clearQuickConnectHistory = useCallback(() => {
    settingsManager
      .saveSettings({ quickConnectHistory: [] }, { silent: true })
      .catch(console.error);
  }, [settingsManager]);

  const launchArgsHandledRef = useRef(false);

  const visibleSessions = useMemo(
    () =>
      uniqueSessionsById(
        state.sessions.filter((session) => !session.layout?.isDetached),
      ),
    [state.sessions],
  );

  // Real-origin pages shown in a detached window: still owned and mounted here.
  const displayedElsewhereIds = useNativeDisplayedSessionIds();
  const revealFeedback = useSessionRevealFeedback(activeSessionId);
  const handleRevealSession = useCallback(
    (sessionId: string) => {
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session) {
        setActiveSessionId(sessionId);
        revealFeedback(sessionId);
        return;
      }
      const owner =
        wmRegistry.current.sessionOwnership.get(sessionId) ??
        session.layout?.windowId;
      if (owner && owner !== "main") {
        void emitTo(owner, SESSION_REVEAL_EVENT, { sessionId })
          .then(() => focusDetachedWindow(owner))
          .catch(console.error);
        return;
      }
      const group = state.tabGroups.find(
        (item) => item.id === session.tabGroupId,
      );
      if (group?.collapsed)
        dispatch({
          type: "UPDATE_TAB_GROUP",
          payload: { ...group, collapsed: false },
        });
      setTabLayout((layout) =>
        revealSessionInLayout(layout, sessionId, activeSessionId),
      );
      setActiveSessionId(sessionId);
      revealFeedback(sessionId);
    },
    [
      state.sessions,
      state.tabGroups,
      wmRegistry,
      focusDetachedWindow,
      activeSessionId,
      dispatch,
      setActiveSessionId,
      revealFeedback,
    ],
  );
  const displayedElsewhereSessions = useMemo(
    () =>
      state.sessions.filter(
        (session) =>
          session.layout?.isDetached && displayedElsewhereIds.has(session.id),
      ),
    [state.sessions, displayedElsewhereIds],
  );

  const { handleSessionDetach, handleReattachRdpSession } = useSessionDetach(
    state.sessions,
    state.connections,
    visibleSessions,
    activeSessionId,
    dispatch,
    setActiveSessionId,
    wmRegisterWindow,
    (sessionId) => wmReattachSession(sessionId, undefined, undefined, true),
  );
  // Wire handleSessionDetach into WindowManager (ref avoids circular dependency)
  wmDetachRef.current = handleSessionDetach;

  /** Backend RDP session IDs that have an active frontend viewer tab. */
  const activeRdpBackendIds = useMemo(
    () =>
      state.sessions
        .filter((s) => s.protocol === "rdp" && !s.layout?.isDetached)
        .map((s) => s.backendSessionId || s.connectionId)
        .filter(Boolean) as string[],
    [state.sessions],
  );

  // Keep the layout in sync with whatever sessions are visible.
  // Rebuilds preserve the user's chosen mode and custom-grid
  // dimensions — only the positions are recomputed.
  useEffect(() => {
    setTabLayout((current) => {
      const currentIds = new Set(
        current.sessions.map((item) => item.sessionId),
      );
      const visibleIds = new Set(visibleSessions.map((session) => session.id));
      const allVisibleAlreadyPositioned = visibleSessions.every((s) =>
        currentIds.has(s.id),
      );
      const noStaleEntries = current.sessions.every((item) =>
        visibleIds.has(item.sessionId),
      );
      // For capped modes (grid2/4/6, customGrid) some visible sessions
      // may not be in the layout — that's intentional, not stale.
      // Only rebuild if the *set* changed in a way that affects the
      // layout: a stale entry or a new session that should now claim
      // an empty slot.
      const hasEmptySlotAndNewSession =
        !allVisibleAlreadyPositioned &&
        hasFreeSlot(current, visibleSessions.length);
      if (noStaleEntries && !hasEmptySlotAndNewSession) {
        return current;
      }
      return buildTabLayout(current.mode, visibleSessions, {
        activeSessionId,
        customCols: current.customCols,
        customRows: current.customRows,
      });
    });
  }, [visibleSessions, activeSessionId, tabLayout.mode]);

  // Persist only user changes after preferences have arrived. On a cold
  // launch the first render still has defaults, even for a saved custom grid.
  useEffect(() => {
    if (!appSettingsLoaded || lastPersistedTabLayoutRef.current === null)
      return;
    const snapshot = layoutKey(tabLayout);
    if (snapshot === lastPersistedTabLayoutRef.current) return;
    lastPersistedTabLayoutRef.current = snapshot;
    settingsManager
      .saveSettings(
        {
          tabLayoutState: {
            mode: tabLayout.mode,
            customCols:
              tabLayout.customCols != null
                ? clampGridDim(tabLayout.customCols)
                : undefined,
            customRows:
              tabLayout.customRows != null
                ? clampGridDim(tabLayout.customRows)
                : undefined,
          },
        },
        { silent: true },
      )
      .catch(console.error);
  }, [appSettingsLoaded, tabLayout, settingsManager]);

  // SessionTabs' "Split Right" / "Split Down" context menu items
  // dispatch `split-session` CustomEvents — wire them here so the
  // layout actually changes when the user picks one.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<{ sessionId: string; direction: "right" | "down" }>
      ).detail;
      if (!detail || !detail.sessionId) return;
      const mode: TabLayoutMode =
        detail.direction === "down" ? "splitHorizontal" : "splitVertical";
      setActiveSessionId(detail.sessionId);
      setTabLayout((current) =>
        buildTabLayout(mode, visibleSessions, {
          activeSessionId: detail.sessionId,
          customCols: current.customCols,
          customRows: current.customRows,
        }),
      );
    };
    window.addEventListener("split-session", handler as EventListener);
    return () =>
      window.removeEventListener("split-session", handler as EventListener);
  }, [visibleSessions, setActiveSessionId]);

  useEffect(() => {
    if (
      activeSessionId &&
      !visibleSessions.some((session) => session.id === activeSessionId)
    ) {
      setActiveSessionId(visibleSessions[0]?.id);
    }
  }, [activeSessionId, visibleSessions, setActiveSessionId]);

  const showAlert = useCallback((message: string) => {
    setDialogState({
      isOpen: true,
      message,
      onConfirm: () => setDialogState((prev) => ({ ...prev, isOpen: false })),
    });
  }, []);

  /**
   * Select a collection and load its data, handling common errors.
   *
   * @param collectionId - ID of the collection to select.
   * @param password - Optional password for encrypted collections.
   */
  const handleDatabaseSelect = useCallback(
    async (
      collectionId: string,
      password?: string,
      onProgress?: DatabaseOpenObserver,
    ): Promise<void> => {
      const report =
        onProgress ??
        beginDatabaseOpening(
          { id: collectionId, name: "selected database" },
          "loading",
        );
      report("loading");
      try {
        // A collection hand-off is fail-closed: the outgoing rendered rows
        // must be durable before DatabaseManager advances its current target.
        await flushPendingSave();
        await databaseManager.selectDatabase(collectionId, password);
        const loaded = await loadData(collectionId);
        if (!loaded) {
          report("cancelled");
          return;
        }
        report("success");
        setShowDatabasePanel(false);
        toolShowSetters.current.database(false);
        settingsManager.logAction(
          "info",
          "Collection selected",
          undefined,
          `Collection: ${databaseManager.getCurrentDatabase()?.name}`,
        );

        // The main-window startup tracker persists successful opens as a narrow
        // ID-only patch; do not overwrite it with a stale full settings snapshot.
      } catch (error) {
        const cancelled = isDatabaseOpenCancellation(error);
        report(cancelled ? "cancelled" : "failed");
        if (cancelled) return;
        console.error("Failed to select collection:", error);
        if (error instanceof DatabaseNotFoundError) {
          showAlert(
            t("databaseCenter.errors.notFound", "Collection not found"),
          );
        } else if (error instanceof InvalidPasswordError) {
          showAlert(
            t(
              "databaseCenter.errors.invalidPassword",
              "Invalid or missing password",
            ),
          );
        } else {
          showAlert(
            databaseAccessErrorMessage(
              error,
              t(
                "databaseCenter.errors.openFailed",
                "Failed to access collection.",
              ),
            ),
          );
        }
      }
    },
    [
      databaseManager,
      flushPendingSave,
      loadData,
      setShowDatabasePanel,
      settingsManager,
      showAlert,
      t,
      beginDatabaseOpening,
    ],
  );

  /**
   * Inverse of `handleDatabaseSelect`. Wired into the per-row close
   * button: when the user closes the currently-open database, also
   * clear the connection panel, drop the auto-open-last pointer (so
   * the next boot starts on the picker rather than silently
   * reopening), and surface the empty-library state.
   */
  const handleDatabaseClose = useCallback(async (): Promise<void> => {
    // Manager already closed it (per useDatabaseSelector.handleCloseCollection)
    // by the time we get called — our job here is to bring the UI
    // back in line with "no database open".
    dispatch({ type: "SET_CONNECTIONS", payload: [] });
    dispatch({ type: "SET_TAB_GROUPS", payload: [] });
    // The startup tracker records the explicit close as []/null where needed;
    // an undefined legacy ID alone would be dropped by native JSON serialization.
  }, [dispatch]);

  const beforeCurrentDatabaseLock = useCallback(
    async (isCurrent: () => boolean = () => true) => {
      if (!isCurrent()) return;
      setShowQuickConnect(false);
      setShowDiagnostics(false);
      setDiagnosticsConnection(null);
      dispatch({ type: "CLEAR_SELECTION" });
      const sensitiveSessions = state.sessions.filter(
        (session) =>
          session.protocol !== "tool:settings" &&
          session.protocol !== "tool:database",
      );
      const results = await Promise.all(
        sensitiveSessions.map((session) =>
          handleSessionClose(session.id, session, isCurrent),
        ),
      );
      if (isCurrent() && results.some((closed) => !closed))
        throw new Error(
          "Some sessions could not be closed. Resolve their close errors before locking this database.",
        );
    },
    [state.sessions, handleSessionClose, dispatch],
  );

  const clearGloballyLockedViews = useCallback(
    async (isCurrent: () => boolean) => {
      await clearGlobalLockViews(isCurrent, {
        clearDialogs: () => {
          setShowSettings(false);
          setDialogState((previous) => ({ ...previous, isOpen: false }));
        },
        closeSessions: () => beforeCurrentDatabaseLock(isCurrent),
        clearRows: () => {
          dispatch({ type: "SET_CONNECTIONS", payload: [] });
          dispatch({ type: "SET_TAB_GROUPS", payload: [] });
        },
        closeDatabase: () => databaseManager.closeCurrentDatabase("lock"),
        clearSessions: () => dispatch({ type: "SET_SESSIONS", payload: [] }),
      });
    },
    [beforeCurrentDatabaseLock, databaseManager, dispatch],
  );
  const globallyLocked = useGlobalEncryptionGuard({
    primary: true,
    flushCurrent: flushPendingSave,
    prepareViews: beforeCurrentDatabaseLock,
    clearViews: clearGloballyLockedViews,
  });
  const databaseAccess = useDatabaseAccessSuspension();
  useOriginBrowserPrewarm({
    appReady: appReady && !showSplash,
    settingsReady: appSettingsLoaded,
    locked: globallyLocked || databaseAccess.blocked,
    closing: closingMainRef,
    connections: state.connections,
    settings: appSettings,
  });

  /** Open the connection editor to create a new connection. */
  const handleNewConnection = (parentId?: string): void => {
    if (
      parentId !== undefined &&
      !state.connections.some(
        (item) => item.id === parentId && item.isGroup === true,
      )
    )
      return;
    const session = createToolSession("connectionEditor", {
      name: "New Connection",
      initialParentId: parentId,
    });
    dispatch({ type: "ADD_SESSION", payload: session });
    activateNewToolTab(session, setActiveSessionId);
  };

  const handleEditConnection = (connection: Connection) => {
    // Check if an editor tab for this connection already exists
    const protocol = getToolProtocol("connectionEditor");
    const existing = state.sessions.find(
      (s) =>
        s.protocol === protocol &&
        s.connectionId === connection.id &&
        !s.layout?.isDetached,
    );
    if (existing) {
      setActiveSessionId(existing.id);
      return;
    }
    const session = createToolSession("connectionEditor", {
      connectionId: connection.id,
      name: `Edit: ${connection.name}`,
    });
    dispatch({ type: "ADD_SESSION", payload: session });
    activateNewToolTab(session, setActiveSessionId);
  };

  const handleDeleteConnection = (connection: Connection) => {
    const settings = settingsManager.getSettings();
    const shouldConfirmDelete = resolveConnectionDeleteConfirmation(
      settings.confirmDeleteConnection,
    );
    const isFolder = connection.isGroup === true;
    const noun = isFolder ? "Folder" : "Connection";
    const archiveScope = recycleBin?.snapshot?.scope;

    const collectDescendantIds = (rootId: string): string[] =>
      [...collectConnectionSubtreeIds(state.connections, [rootId])].filter(
        (id) => id !== rootId,
      );

    const performDelete = async (
      ids: string[],
      summaryNoun: string,
      keepChildren = false,
    ): Promise<boolean> => {
      let archived = 0;
      let warnings: string[] = [];
      try {
        if (!recycleBin || !archiveScope)
          throw new Error(
            "Open and unlock the database before deleting connections.",
          );
        // One owning-database operation, including the keep-children alternative.
        const result = await recycleBin.archive([connection.id], {
          keepChildren,
          expectedScope: archiveScope,
        });
        archived = result.archived;
        warnings = result.warnings;
      } catch (error) {
        console.error(
          `Failed to persist ${summaryNoun.toLowerCase()} deletion:`,
          error,
        );
        settingsManager.logAction(
          "error",
          `${summaryNoun} deletion not persisted`,
          connection.id,
          error instanceof Error ? error.message : String(error),
          undefined,
          connection.name,
        );
        showAlert(
          t(
            "dialogs.recyclePersistenceFailed",
            '"{{name}}" could not be moved to the recycle bin. Check storage availability and retry.',
            { name: connection.name },
          ) as string,
        );
        return false;
      }
      // A notification failure cannot change the completed durable result.
      try {
        for (const id of ids) statusChecker.stopChecking(id);
        settingsManager.logAction(
          "info",
          `${summaryNoun} moved to recycle bin`,
          connection.id,
          `${summaryNoun} "${connection.name}" — ${archived} item(s) moved to this database’s recycle bin`,
          undefined,
          connection.name,
        );
        if (warnings.length) showAlert(warnings.join("\n"));
      } catch (error) {
        console.warn(
          "Recycle-bin changes were saved, but post-save notification failed:",
          error,
        );
      }
      return true;
    };

    // ── Folder with descendants — the 3-button cascade dialog. ──
    if (isFolder) {
      const descendants = collectDescendantIds(connection.id);
      if (descendants.length > 0) {
        if (!shouldConfirmDelete) {
          void performDelete([connection.id, ...descendants], noun);
          return;
        }
        const parentName = connection.parentId
          ? state.connections.find((c) => c.id === connection.parentId)?.name
          : null;
        const reparentTarget =
          parentName ?? (t("dialogs.rootFolder", "the root") as string);

        const cascadeMessage = t(
          "dialogs.confirmRecycleFolderCascade",
          'The folder "{{name}}" contains {{count}} item(s). Move them to this database’s recycle bin, where they can be restored until retention expires, or keep the child items?',
          { name: connection.name, count: descendants.length },
        ) as string;

        showConfirm(
          cascadeMessage,
          // Primary (danger) — cascade delete folder + everything inside.
          () => {
            void performDelete([connection.id, ...descendants], noun);
          },
          // Cancel — no-op.
          undefined,
          {
            title: t(
              "dialogs.recycleFolderTitle",
              "Move folder to recycle bin",
            ) as string,
            confirmText: t(
              "dialogs.recycleFolderAndChildren",
              "Recycle folder + {{count}} item(s)",
              { count: descendants.length },
            ) as string,
            cancelText: t("dialogs.cancel", "Cancel") as string,
            variant: "danger",
            // Secondary — reparent children to the folder's parent
            // (or root) then delete just the folder.
            secondaryAction: {
              label: t(
                "dialogs.keepAndReparent",
                "Keep items, move to {{target}}",
                { target: reparentTarget },
              ) as string,
              variant: "default",
              onClick: () => {
                // Reparent every IMMEDIATE child of the folder to the
                // folder's own parentId (or undefined → root). Deeper
                // descendants keep their parentId untouched — only the
                // direct children need re-homing because the only link
                // that's about to disappear is the folder itself.
                const directChildren = state.connections.filter(
                  (c) => c.parentId === connection.id,
                );
                void performDelete([connection.id], noun, true).then(
                  (persisted) => {
                    if (!persisted) return;
                    settingsManager.logAction(
                      "info",
                      "Folder reparented",
                      connection.id,
                      `Moved ${directChildren.length} child item(s) from "${connection.name}" to ${reparentTarget}, then deleted the folder`,
                      undefined,
                      connection.name,
                    );
                  },
                );
              },
            },
          },
        );
        return;
      }
    }

    const confirmMessage = shouldConfirmDelete
      ? t(
          "dialogs.confirmRecycleConnection",
          'Move "{{name}}" to this database’s recycle bin? It can be restored until the configured retention expires.',
          { name: connection.name },
        )
      : null;

    if (!confirmMessage) {
      void performDelete([connection.id], noun);
    } else {
      showConfirm(confirmMessage, () => {
        void performDelete([connection.id], noun);
      });
    }
  };

  const handleOpenSettings = useCallback(
    (tab?: SettingsTabId) => {
      // Record the requested tab before the tab is focused/created so the
      // settings UI lands on it. A bumped nonce re-applies the same tab.
      setSettingsTabRequest((prev) => ({ tab, nonce: prev.nonce + 1 }));
      // Check if a settings tab already exists — reuse it
      const existing = state.sessions.find(
        (s) => s.protocol === "tool:settings",
      );
      if (existing) {
        // If detached, focus the external window instead of the tab
        if (existing.layout?.isDetached && existing.layout?.windowId) {
          focusDetachedWindow(existing.layout.windowId);
          return;
        }
        setActiveSessionId(existing.id);
        return;
      }
      const settingsSession: ConnectionSession = {
        id: generateId(),
        connectionId: "tool-settings",
        name: "Settings",
        status: "connected",
        startTime: new Date(),
        protocol: "tool:settings",
        hostname: "",
      };
      dispatch({ type: "ADD_SESSION", payload: settingsSession });
      activateNewToolTab(settingsSession, setActiveSessionId);
    },
    [dispatch, setActiveSessionId, state.sessions, focusDetachedWindow],
  );

  const handleDiagnostics = useCallback(
    (connection: Connection) => {
      // Open diagnostics as a dedicated tab instead of a popup dialog
      const diagSession: ConnectionSession = {
        id: generateId(),
        connectionId: connection.id,
        name: `Diagnostics — ${connection.name}`,
        status: "connected",
        startTime: new Date(),
        protocol: "tool:diagnostics",
        hostname: connection.hostname,
      };
      dispatch({ type: "ADD_SESSION", payload: diagSession });
      activateNewToolTab(diagSession, setActiveSessionId);
    },
    [dispatch, setActiveSessionId],
  );

  const handleDisconnectConnection = useCallback(
    async (connection: Connection) => {
      const session = state.sessions.find(
        (item) => item.connectionId === connection.id,
      );
      if (!session) {
        return;
      }
      await handleSessionClose(session.id);
    },
    [handleSessionClose, state.sessions],
  );

  // Tab context-menu "Reconnect": close the old tab through the shared
  // user-close path (confirmation, running-script guards, real disconnect),
  // then open a fresh session for the same saved connection.
  const handleSessionReconnect = useCallback(
    async (sessionId: string) => {
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session) return;
      const connection = state.connections.find(
        (item) => item.id === session.connectionId,
      );
      if (!connection) return;
      // A mounted SSH terminal reconnects in place (keeps the tab, buffer and
      // replay cursor), including from a dead/failed transport state.
      if (session.protocol === "ssh" && requestInPlaceSshReconnect(sessionId)) {
        return;
      }
      const closed = await handleSessionClose(sessionId);
      if (!closed) return;
      await handleConnect(connection);
    },
    [handleConnect, handleSessionClose, state.connections, state.sessions],
  );

  const handleSessionDuplicate = useCallback(
    async (sessionId: string) => {
      const session = state.sessions.find((item) => item.id === sessionId);
      const connection = state.connections.find(
        (item) => item.id === session?.connectionId,
      );
      if (
        !session ||
        !connection ||
        databaseAvailability?.status !== "ready" ||
        session.ownerDatabaseId !== databaseAvailability.databaseId
      )
        return;
      await handleConnect(connection, captureSessionDatabaseAccess(session));
    },
    [handleConnect, state.connections, state.sessions, databaseAvailability],
  );

  // handleSessionDetach and handleReattachRdpSession are in useSessionDetach hook

  const showConfirm = (
    message: string,
    onConfirm: () => void,
    onCancel?: () => void,
    opts?: {
      title?: string;
      confirmText?: string;
      cancelText?: string;
      variant?: "default" | "danger" | "warning";
      secondaryAction?: {
        label: string;
        onClick: () => void;
        variant?: "default" | "warning";
      };
    },
  ) => {
    setDialogState({
      isOpen: true,
      message,
      onConfirm,
      onCancel,
      title: opts?.title,
      confirmText: opts?.confirmText,
      cancelText: opts?.cancelText,
      variant: opts?.variant,
      secondaryAction: opts?.secondaryAction,
    });
  };

  // isWindowPermissionError is in useWindowControls hook

  const closeConfirmDialog = () => {
    setDialogState((prev) => ({ ...prev, isOpen: false }));
  };

  const toggleSidebarPosition = () => {
    setSidebarPosition((prev) => (prev === "left" ? "right" : "left"));
  };

  // Sidebar + RDP panel resize handlers are in useResizeHandlers hook

  useEffect(() => {
    let isMounted = true;
    const applySettings = (settings: GlobalSettings) => {
      if (lastPersistedTabLayoutRef.current === null) {
        const layout = initialLayout(settings);
        const key = layoutKey(layout);
        lastPersistedTabLayoutRef.current = key;
        setTabLayout((previous) =>
          layoutKey(previous) === key ? previous : layout,
        );
      }
      setAppSettings(settings);
    };
    settingsManager
      .loadSettings()
      .then((settings) => {
        if (isMounted) {
          applySettings(settings);
        }
      })
      .catch(console.error)
      .finally(() => {
        if (isMounted) setAppSettingsLoaded(true);
      });

    const handleSettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<GlobalSettings>).detail;
      if (detail) {
        applySettings(detail);
        // Keep the document text direction in sync with the RTL setting.
        if (typeof document !== "undefined") {
          document.documentElement.dir = detail.rtlLayout ? "rtl" : "ltr";
        }
      }
    };

    window.addEventListener("settings-updated", handleSettingsUpdated);
    return () => {
      isMounted = false;
      window.removeEventListener("settings-updated", handleSettingsUpdated);
    };
  }, [settingsManager]);

  const performCloudSync = useCallback(
    async (provider?: CloudSyncProvider) => {
      const currentConfig =
        settingsManager.getSettings().cloudSync ?? defaultCloudSyncConfig;
      const enabledProviders = providersFromCloudSyncConfig(currentConfig);

      if (!currentConfig.enabled || enabledProviders.length === 0) {
        return;
      }

      const targetsToRun = syncTargetsFromCloudSyncConfig(
        currentConfig,
        provider,
      );

      if (targetsToRun.length === 0) {
        return;
      }

      await flushPendingSave();
      const results = await syncCloudTargets(targetsToRun, currentConfig);
      const latestConfig =
        settingsManager.getSettings().cloudSync ?? defaultCloudSyncConfig;
      const updatedCloudSync: GlobalSettings["cloudSync"] = {
        ...latestConfig,
        ...cloudSyncStatusUpdate(latestConfig, results),
      };

      setAppSettings((prev) => ({ ...prev, cloudSync: updatedCloudSync }));
      await settingsManager.saveSettings(
        { cloudSync: updatedCloudSync },
        { silent: true },
      );
      if (
        updatedCloudSync.lastSyncStatus === "conflict" &&
        currentConfig.notifyOnConflict
      ) {
        showCloudSyncReviewToast(
          toast,
          handleOpenSettings,
          "Cloud sync needs conflict review. Open Cloud Sync settings for target actions.",
          "warning",
        );
      } else if (updatedCloudSync.lastSyncStatus === "success") {
        if (currentConfig.notifyOnSyncSuccess === true)
          toast.success("Cloud sync completed.");
      } else if (currentConfig.notifyOnSync) {
        showCloudSyncReviewToast(
          toast,
          handleOpenSettings,
          "Cloud sync did not complete for every target. Review Cloud Sync statuses.",
          "error",
          currentConfig.failureNotificationIntervalMinutes,
        );
      }
    },
    [flushPendingSave, settingsManager, toast, handleOpenSettings],
  );

  useCloudSyncScheduler(
    appSettings.cloudSync ?? defaultCloudSyncConfig,
    appSettingsLoaded && !state.isLoading,
    performCloudSync,
  );

  useEffect(() => {
    hasUnsavedWorkRef.current = true;
    lastWorkAtRef.current = Date.now();
  }, [state.connections, state.sessions]);

  useEffect(() => {
    if (!appSettings.autoSaveEnabled) return;
    const intervalMs =
      Math.max(1, appSettings.autoSaveIntervalMinutes || 1) * 60 * 1000;

    const interval = setInterval(() => {
      if (!hasUnsavedWorkRef.current) return;
      const elapsed = Date.now() - lastWorkAtRef.current;
      if (elapsed < intervalMs) return;
      if (!databaseManager.getCurrentDatabase()) return;

      saveData()
        .then(() => {
          hasUnsavedWorkRef.current = false;
        })
        .catch(console.error);
    }, 10000);

    return () => clearInterval(interval);
  }, [
    appSettings.autoSaveEnabled,
    appSettings.autoSaveIntervalMinutes,
    databaseManager,
    saveData,
  ]);

  useEffect(() => {
    if (!appSettings) return;
    const root = document.documentElement;

    // Determine glow color: either from color scheme or custom setting
    let glowColor = appSettings.backgroundGlowColor || "#2563eb";
    if (appSettings.backgroundGlowFollowsColorScheme) {
      // Read --color-primary from <body> where ThemeManager sets it
      const computedPrimary = getComputedStyle(document.body)
        .getPropertyValue("--color-primary")
        .trim();
      if (computedPrimary) {
        glowColor = computedPrimary;
      }
    }

    root.style.setProperty("--app-glow-color", glowColor);
    root.style.setProperty(
      "--app-glow-opacity",
      `${appSettings.backgroundGlowOpacity ?? 0}`,
    );
    root.style.setProperty(
      "--app-glow-radius",
      `${appSettings.backgroundGlowRadius ?? 520}px`,
    );
    root.style.setProperty(
      "--app-glow-blur",
      `${appSettings.backgroundGlowBlur ?? 140}px`,
    );
  }, [
    appSettings,
    appSettings.backgroundGlowBlur,
    appSettings.backgroundGlowColor,
    appSettings.backgroundGlowFollowsColorScheme,
    appSettings.backgroundGlowOpacity,
    appSettings.backgroundGlowRadius,
    appSettings.colorScheme,
    appSettings.primaryAccentColor,
    appSettings.useCustomAccent,
  ]);

  // Tooltip system is in useTooltipSystem hook

  // Always-on-top check is in useWindowControls hook

  useEffect(() => {
    if (!isInitialized || launchArgsHandledRef.current) return;
    const isTauri =
      typeof window !== "undefined" &&
      Boolean((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__);
    if (!isTauri) return;

    launchArgsHandledRef.current = true;
    (async () => {
      try {
        const args = await invoke<{
          collection_id?: string | null;
          connection_id?: string | null;
        }>("get_launch_args");

        if (args.collection_id) {
          await handleDatabaseSelect(args.collection_id);
        }

        if (args.connection_id) {
          setPendingLaunchConnectionId(args.connection_id);
        }
      } catch (error) {
        console.error("Failed to read launch args:", error);
      }
    })();
  }, [handleDatabaseSelect, isInitialized]);

  useEffect(() => {
    if (!pendingLaunchConnectionId) return;
    if (state.connections.length === 0) return;
    const connection = state.connections.find(
      (item) => item.id === pendingLaunchConnectionId,
    );
    if (connection) {
      handleConnect(connection);
    }
    setPendingLaunchConnectionId(null);
  }, [handleConnect, pendingLaunchConnectionId, state.connections]);

  // Detached session events are in useDetachedSessionEvents hook
  // Window theme/transparency effect is in useWindowTheme hook

  useEffect(() => {
    if (typeof window === "undefined") return;
    const isTauri = Boolean(
      (window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__,
    );
    if (!isTauri) return;
    const currentWindow = getCurrentWindow();
    let isCancelled = false;
    let unlisten: (() => void) | null = null;
    let trayQuitUnlisten: (() => void) | null = null;

    const performClose = async () => {
      if (closingMainRef.current) return;
      closingMainRef.current = true;

      try {
        await flushPendingSave();
        if (settingsManager.getSettings().cloudSync?.syncOnShutdown) {
          await performCloudSync();
          const sync = settingsManager.getSettings().cloudSync;
          if (sync?.enabled && sync.lastSyncStatus !== "success") {
            throw new Error(
              "Cloud sync did not complete. Review target statuses before closing.",
            );
          }
        }
      } catch (error) {
        toast.error(
          "Close paused: saving or cloud sync did not complete. Review Cloud Sync statuses and retry.",
          10000,
        );
        console.error(
          "Failed to persist pending connection changes before close:",
          error,
        );
        closingMainRef.current = false;
        trayQuitRequestedRef.current = false;
        await cancelMainWindowClose();
        return;
      }

      await confirmMainWindowClose();
      try {
        const windows = await getAllWindows();
        await Promise.all(
          windows
            .filter((win) => win.label !== currentWindow.label)
            .map((win) => win.close().catch(() => undefined)),
        );
      } catch (error) {
        console.error("Failed to close detached windows:", error);
      }
      currentWindow.close().catch(() => undefined);
    };

    currentWindow
      .onCloseRequested(async (event) => {
        // If we're already in the process of closing, allow it
        if (closingMainRef.current) return;

        // If we're awaiting confirmation, don't re-trigger
        if (awaitingCloseConfirmRef.current) {
          event.preventDefault();
          return;
        }

        // Saving/syncing is asynchronous; keep the window alive until completed.
        event.preventDefault();

        const settings = settingsManager.getSettings();
        const hiddenToTray = await handleCloseToTrayRequest({
          settings,
          explicitQuit: trayQuitRequestedRef.current,
          preventDefault: () => event.preventDefault(),
          ensureTray: () => syncTrayVisibility(true),
          hide: () => currentWindow.hide(),
          onError: (error) =>
            console.error("Failed to close to the system tray:", error),
        });
        if (hiddenToTray) {
          return;
        }

        await requestMainWindowClose();

        // Check if we should warn the user. Only real connections
        // count here — closing the app while only tool tabs are
        // open (Settings, Wake-on-LAN, etc.) is not lossy and
        // shouldn't trigger a prompt.
        const activeConnections = sessionsRef.current.filter(
          isRealConnectionSession,
        );

        if (
          (settings.warnOnClose || settings.warnOnExit) &&
          activeConnections.length > 0
        ) {
          // Prevent close and show confirmation dialog
          event.preventDefault();
          awaitingCloseConfirmRef.current = true;
          pendingCloseRef.current = performClose;
          setDialogState({
            isOpen: true,
            message: [
              t(
                "dialogs.confirmExit",
                "You have active sessions. Are you sure you want to close?",
              ),
              ...activeConnections.map(formatSessionCloseLabel),
            ].join("\n"),
            onConfirm: () => {
              awaitingCloseConfirmRef.current = false;
              pendingCloseRef.current?.();
              pendingCloseRef.current = null;
            },
            onCancel: () => {
              awaitingCloseConfirmRef.current = false;
              pendingCloseRef.current = null;
              trayQuitRequestedRef.current = false;
              void cancelMainWindowClose();
            },
          });
        } else {
          // No warning needed - close detached windows first, then allow close
          await performClose();
        }
      })
      .then((stop) => {
        if (isCancelled) {
          try {
            stop();
          } catch {
            /* ignore */
          }
        } else {
          unlisten = stop;
        }
      })
      .catch(console.error);

    listen(TRAY_QUIT_REQUESTED_EVENT, () => {
      if (closingMainRef.current || awaitingCloseConfirmRef.current) return;
      trayQuitRequestedRef.current = true;
      currentWindow.close().catch((error) => {
        trayQuitRequestedRef.current = false;
        console.error("Failed to process system tray Quit request:", error);
      });
    })
      .then((stop) => {
        if (isCancelled) {
          try {
            stop();
          } catch {
            /* ignore */
          }
        } else {
          trayQuitUnlisten = stop;
        }
      })
      .catch(console.error);

    return () => {
      isCancelled = true;
      try {
        unlisten?.();
      } catch {
        /* ignore */
      }
      try {
        trayQuitUnlisten?.();
      } catch {
        /* ignore */
      }
    };
  }, [
    cancelMainWindowClose,
    confirmMainWindowClose,
    flushPendingSave,
    performCloudSync,
    requestMainWindowClose,
    settingsManager,
    state.sessions.length,
    syncTrayVisibility,
    toast,
    t,
  ]);

  // Keep the native icon synchronized with persisted settings. The native
  // command restores a hidden main window before disabling the icon, so a
  // cross-window settings update cannot strand the application.
  useEffect(() => {
    // First application belongs to the launch policy below. Subsequent
    // preference changes still use the serialized tray command queue.
    if (
      !startupWindowAppliedRef.current ||
      !appSettingsLoaded ||
      typeof window === "undefined"
    )
      return;
    const isTauri = Boolean(
      (window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__,
    );
    if (!isTauri) return;

    void syncTrayVisibility(appSettings.showTrayIcon).catch((error) => {
      console.error("Failed to synchronize system tray visibility:", error);
    });
  }, [appSettings.showTrayIcon, appSettingsLoaded, syncTrayVisibility]);

  // The native main window starts hidden. Apply the persisted launch policy
  // only after settings and the application are ready, then retire the native
  // splash. A critical initialization error always wins and is shown.
  useEffect(() => {
    if (
      startupWindowAppliedRef.current ||
      !appSettingsLoaded ||
      (!appReady && !criticalError) ||
      typeof window === "undefined"
    ) {
      return;
    }
    const isTauri = Boolean(
      (window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__,
    );
    if (!isTauri) return;

    startupWindowAppliedRef.current = true;

    void (async () => {
      const currentWindow = getCurrentWindow();
      let trayAvailable = false;
      try {
        await syncTrayVisibility(appSettings.showTrayIcon);
        trayAvailable = appSettings.showTrayIcon;
      } catch (error) {
        console.error("Failed to initialize the system tray:", error);
      }

      const action = criticalError
        ? "show"
        : resolveStartupWindowAction(appSettings);

      try {
        await applyStartupWindowAction(
          action,
          trayAvailable,
          currentWindow,
          () => invoke("close_splash"),
        );
        perfMark("startup:window-applied");
      } catch (error) {
        console.error("Failed to apply startup window behavior:", error);
        // Best effort escape hatch: never leave only the splash visible.
        await invoke("close_splash").catch(() => undefined);
        await currentWindow.show().catch(() => undefined);
        await currentWindow.setFocus().catch(() => undefined);
      }
    })();
  }, [
    appReady,
    appSettings,
    appSettingsLoaded,
    criticalError,
    syncTrayVisibility,
  ]);

  // Convert native title attributes to data-tooltip for the styled tooltip
  // system. Uses a MutationObserver so dynamically-added elements (e.g. RDP
  // session toolbar buttons) are picked up automatically.
  useEffect(() => {
    const convert = (root: ParentNode) => {
      root.querySelectorAll<HTMLElement>("[title]").forEach((el) => {
        if (el.dataset.tooltip) return;
        const title = el.getAttribute("title");
        if (!title) return;
        el.setAttribute("data-tooltip", title);
        el.removeAttribute("title");
      });
    };

    // Initial pass
    convert(document);

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "title") {
          const el = m.target as HTMLElement;
          if (el.dataset.tooltip) continue;
          const title = el.getAttribute("title");
          if (!title) continue;
          el.setAttribute("data-tooltip", title);
          el.removeAttribute("title");
        }
        if (m.type === "childList") {
          for (const node of m.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              const el = node as HTMLElement;
              if (el.hasAttribute("title")) {
                const title = el.getAttribute("title")!;
                if (!el.dataset.tooltip) {
                  el.setAttribute("data-tooltip", title);
                  el.removeAttribute("title");
                }
              }
              convert(el);
            }
          }
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["title"],
    });

    return () => observer.disconnect();
  }, []);

  // Window/sidebar persistence is in useWindowPersistence hook
  // Window control handlers are in useWindowControls hook

  const renderSidebar = (position: "left" | "right") => {
    if (sidebarPosition !== position) return null;
    const resizerEdge = position === "left" ? "right-0" : "left-0";

    return (
      <div
        className="relative flex-shrink-0 z-10"
        style={{ width: state.sidebarCollapsed ? "48px" : `${sidebarWidth}px` }}
      >
        <Sidebar
          sidebarPosition={sidebarPosition}
          onToggleSidebarPosition={toggleSidebarPosition}
          onNewConnection={handleNewConnection}
          onEditConnection={handleEditConnection}
          onDeleteConnection={handleDeleteConnection}
          onConnect={handleConnect}
          onDisconnect={handleDisconnectConnection}
          onSessionReconnect={handleSessionReconnect}
          onDiagnostics={handleDiagnostics}
          onSessionDetach={handleSessionDetach}
          onActivateSession={handleRevealSession}
          onShowPasswordDialog={() => handleOpenSettings("security")}
          enableConnectionReorder={appSettings.enableConnectionReorder}
          onOpenBulkEditor={() => toolShowSetters.current.bulkEditor(true)}
          onOpenImport={() => toolShowSetters.current.importExport(true)}
          noCollection={!databaseManager.getCurrentDatabase()}
        />
        {!state.sidebarCollapsed && (
          <div
            className={`absolute top-0 ${resizerEdge} w-1 h-full cursor-col-resize hover:w-1.5 bg-[var(--color-border)]/30 hover:bg-primary/60 transition-all duration-150`}
            onMouseDown={handleMouseDown}
          />
        )}
      </div>
    );
  };

  return (
    <>
      <div
        data-testid="app-shell"
        inert={globallyLocked}
        aria-hidden={globallyLocked || undefined}
        hidden={globallyLocked}
        className={`relative flex h-full min-h-0 min-w-0 max-w-full flex-col overflow-hidden text-[var(--color-text)] app-shell ${
          appSettings.backgroundGlowEnabled ? "app-glow" : ""
        } ${
          appSettings.windowTransparencyEnabled
            ? "app-transparent bg-transparent"
            : "bg-background"
        } ${!appSettings.animationsEnabled ? "animations-disabled" : ""} ${
          appSettings.reduceMotion ? "reduce-motion" : ""
        }`}
        style={
          {
            "--animation-duration": `${appSettings.animationDuration || 200}ms`,
            display: globallyLocked ? "none" : undefined,
          } as React.CSSProperties
        }
      >
        {/* Critical Error BSOD */}
        {criticalError && (
          <CriticalErrorScreen
            title={criticalError.title}
            detail={criticalError.detail}
          />
        )}
        <MemoryWatchdogController
          settings={appSettings.memoryWatchdog}
          windowLabel="main"
        />
        <TerminalBufferController
          settings={appSettings.sshTerminal?.outputBuffer}
          windowLabel="main"
        />
        {/* Splash Screen */}
        {!criticalError && showSplash && (
          <SplashScreen
            isLoading={!isInitialized}
            progress={initProgress}
            status={initStatus}
            onLoadComplete={handleSplashComplete}
          />
        )}
        {!isSessionFullscreen && (
          <AppToolbar
            appSettings={appSettings}
            isAlwaysOnTop={isAlwaysOnTop}
            rdpPanelOpen={false}
            showErrorLog={showErrorLog}
            databaseManager={databaseManager}
            connections={state.connections}
            setShowQuickConnect={setShowQuickConnect}
            setShowDatabasePanel={(v) => {
              if (v) {
                setDatabasePanelInitialTab("collections");
                toolShowSetters.current.database(true);
              } else {
                toolShowSetters.current.database(false);
              }
              // Legacy modal flag — keep in sync for any other consumers
              // that still read it until they're migrated off.
              setShowDatabasePanel(v);
            }}
            openImportExport={() => {
              toolShowSetters.current.importExport(true);
            }}
            openSettings={handleOpenSettings}
            openTrustCenter={openTrustCenter}
            openCredentialVault={openCredentialVault}
            openHardwareKeys={openHardwareKeys}
            openIconExplorer={openIconExplorer}
            openDocuments={() => openDocuments({ allowUnavailable: true })}
            setRdpPanelOpen={toolShowSetters.current.rdpSessions}
            setShowProxyMenu={toolShowSetters.current.proxyChain}
            setShowShortcutManager={toolShowSetters.current.shortcutManager}
            setShowWol={toolShowSetters.current.wol}
            setShowNetworkScanner={toolShowSetters.current.networkScanner}
            setShowNetworkToolkit={toolShowSetters.current.networkToolkit}
            setShowBulkSSH={toolShowSetters.current.bulkSsh}
            setShowServerStats={toolShowSetters.current.serverStats}
            setShowMcpServer={toolShowSetters.current.mcpServer}
            setShowScriptManager={toolShowSetters.current.scriptManager}
            setShowMacroManager={toolShowSetters.current.macroManager}
            setShowRecordingManager={toolShowSetters.current.recordingManager}
            setShowPerformanceMonitor={
              toolShowSetters.current.performanceMonitor
            }
            setShowErrorLog={setShowErrorLog}
            handleToggleTransparency={handleToggleTransparency}
            handleToggleAlwaysOnTop={handleToggleAlwaysOnTop}
            handleRepatriateWindow={handleRepatriateWindow}
            handleMinimize={handleMinimize}
            handleMaximize={handleMaximize}
            handleClose={handleClose}
            handleOpenDevtools={handleOpenDevtools}
            handleSnapWindow={handleSnapWindow}
            handleToggleFullscreen={handleToggleFullscreen}
            handleReloadFrontend={handleReloadFrontend}
            performCloudSync={performCloudSync}
            setShowDebugPanel={setShowDebugPanel}
            setShowTagManager={toolShowSetters.current.tagManager}
            setShowTabGroupManager={toolShowSetters.current.tabGroupManager}
          />
        )}

        <DatabaseAccessNotice
          access={databaseAccess}
          globallyLocked={globallyLocked}
        />

        <div
          className="relative flex min-h-0 min-w-0 max-w-full flex-1 overflow-hidden"
          ref={layoutRef}
        >
          {!isSessionFullscreen && renderSidebar("left")}

          <div className="relative flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden">
            {!isSessionFullscreen && (
              <SessionTabs
                activeSessionId={activeSessionId}
                onSessionSelect={setActiveSessionId}
                onSessionClose={handleSessionClose}
                onSessionsClose={handleSessionsClose}
                sessionCloseStates={sessionCloseStates}
                onSessionRetryClose={retrySessionClose}
                onSessionForceClose={forceSessionClose}
                onSessionDetach={handleSessionDetach}
                onSessionReconnect={handleSessionReconnect}
                onSessionDuplicate={handleSessionDuplicate}
                enableReorder={appSettings.enableTabReorder}
                middleClickCloseTab={appSettings.middleClickCloseTab}
                tabLayout={tabLayout}
                onNewConnection={() => handleNewConnection()}
                onQuickConnect={() => setShowQuickConnect(true)}
                trailingActions={
                  <TabLayoutControls
                    sessions={visibleSessions}
                    activeSessionId={activeSessionId}
                    layout={tabLayout}
                    onLayoutChange={setTabLayout}
                    onSessionSelect={setActiveSessionId}
                  />
                }
                onAssignSessionToSlot={(sessionId, slotIndex) => {
                  setTabLayout((current) => {
                    if (slotIndex < 0 || slotIndex >= current.sessions.length)
                      return current;
                    const existingSlot = current.sessions.findIndex(
                      (s) => s.sessionId === sessionId,
                    );
                    const next = [...current.sessions];
                    const prevOccupant = next[slotIndex].sessionId;
                    next[slotIndex] = { ...next[slotIndex], sessionId };
                    if (existingSlot >= 0 && existingSlot !== slotIndex) {
                      next[existingSlot] = {
                        ...next[existingSlot],
                        sessionId: prevOccupant,
                      };
                    }
                    return { ...current, sessions: next };
                  });
                  setActiveSessionId(sessionId);
                }}
              />
            )}

            {/* Session viewer */}
            <div
              className="relative min-h-0 min-w-0 max-w-full flex-1 overflow-hidden"
              id="session-main-panel"
              role="tabpanel"
              aria-labelledby={
                activeSessionId ? `session-tab-${activeSessionId}` : undefined
              }
            >
              {visibleSessions.length > 0 ||
              displayedElsewhereSessions.length > 0 ? (
                <TabLayoutManager
                  sessions={visibleSessions}
                  activeSessionId={activeSessionId}
                  layout={tabLayout}
                  onLayoutChange={setTabLayout}
                  onSessionSelect={setActiveSessionId}
                  onSessionClose={handleSessionClose}
                  onSessionDetach={handleSessionDetach}
                  hostedSessions={displayedElsewhereSessions}
                  renderSession={(session) => (
                    <SessionViewer
                      session={session}
                      onCloseSession={handleSessionClose}
                      onActivateSession={setActiveSessionId}
                      onReattachSession={handleReattachRdpSession}
                      onDetachToWindow={handleSessionDetach}
                      onReconnect={handleConnect}
                      onEditConnection={handleEditConnection}
                      onDatabaseSelect={handleDatabaseSelect}
                      onDatabaseClose={handleDatabaseClose}
                      onBeforeCurrentLock={beforeCurrentDatabaseLock}
                      onOpenSettings={handleOpenSettings}
                      onIntegrationStateChange={handleIntegrationSessionState}
                      settingsInitialTab={settingsTabRequest.tab}
                      settingsInitialTabNonce={settingsTabRequest.nonce}
                    />
                  )}
                  middleClickCloseTab={appSettings.middleClickCloseTab}
                />
              ) : (
                <div
                  data-testid="welcome-screen"
                  className="welcome-screen h-full flex flex-col items-center justify-center text-[var(--color-textSecondary)] relative overflow-hidden"
                >
                  {/* Accent background glow */}
                  <div className="welcome-glow pointer-events-none absolute inset-0" />
                  {!appSettings.hideQuickStartMessage && (
                    <>
                      <Monitor
                        size={64}
                        className="mb-4 text-primary relative z-10"
                      />
                      <h2 className="text-xl font-medium mb-2 text-[var(--color-text)] relative z-10">
                        {appSettings.welcomeScreenTitle ||
                          t("app.welcomeTitle", "Welcome to {{appName}}", {
                            appName: t("app.title"),
                          })}
                      </h2>
                      <p className="text-center max-w-md mb-6 whitespace-pre-wrap text-[var(--color-textMuted)] relative z-10">
                        {appSettings.welcomeScreenMessage ||
                          (databaseManager.getCurrentDatabase()
                            ? t(
                                "app.welcomeWithDatabase",
                                "Manage your remote connections efficiently. Create new connections or select an existing one from the sidebar to get started.",
                              )
                            : t(
                                "app.welcomeNoDatabase",
                                "No database is open yet. Select or create a database to start adding and managing connections.",
                              ))}
                      </p>
                    </>
                  )}
                  {!appSettings.hideQuickStartButtons && (
                    <div className="flex space-x-4 relative z-10">
                      {databaseManager.getCurrentDatabase() ? (
                        <button
                          onClick={() => handleNewConnection()}
                          className="sor-btn sor-btn-primary flex items-center space-x-2"
                        >
                          <Plus size={16} />
                          <span>
                            {t("connections.newConnection", "New Connection")}
                          </span>
                        </button>
                      ) : (
                        <button
                          onClick={() => {
                            // Match the AppToolbar wrapper at line ~1215:
                            // open the database tool tab AND set the
                            // legacy modal flag so every consumer agrees
                            // the panel is visible. Calling the raw
                            // `setShowDatabasePanel(true)` here only
                            // flipped the legacy flag and never opened
                            // the tool tab — the visible no-op the user
                            // reported.
                            setDatabasePanelInitialTab("collections");
                            toolShowSetters.current.database(true);
                            setShowDatabasePanel(true);
                          }}
                          className="sor-btn sor-btn-primary flex items-center space-x-2"
                        >
                          <Database size={16} />
                          <span>
                            {t("collections.select", "Select Database")}
                          </span>
                        </button>
                      )}
                      <button
                        onClick={() => setShowQuickConnect(true)}
                        className="sor-btn sor-btn-ghost flex items-center space-x-2"
                      >
                        <Zap size={16} />
                        <span>{t("connections.quickConnect")}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {!isSessionFullscreen && renderSidebar("right")}
        </div>

        {isInitialized &&
          (appSettings.mcpServer?.allow_automation_read ||
            appSettings.mcpServer?.allow_automation_changes ||
            appSettings.mcpServer?.allow_automation_delete ||
            appSettings.mcpServer?.allow_document_read ||
            appSettings.mcpServer?.allow_document_changes ||
            appSettings.mcpServer?.allow_document_delete ||
            appSettings.mcpServer?.allow_vault_metadata ||
            appSettings.mcpServer?.allow_vault_changes ||
            appSettings.mcpServer?.allow_vault_delete ||
            appSettings.mcpServer?.allow_session_channels ||
            appSettings.mcpServer?.allow_workspace_requests ||
            appSettings.mcpServer?.allow_connection_edits ||
            !!appSettings.mcpServer?.tools_requiring_approval?.length ||
            !!appSettings.mcpServer?.prompts_requiring_approval?.length) && (
            <WorkspaceMcpRequest
              vault={credentialVault}
              automationLibrary={automationLibrary}
              documents={documents}
              configureMcp={() => handleOpenSettings("mcpServer")}
              highlightTarget={appSettings.automationActivity.mcpOutline}
              flashCommands={appSettings.automationActivity.mcpCommandFlash}
              indicatorColor={
                AUTOMATION_INDICATOR_COLORS[
                  appSettings.automationActivity.indicatorColor
                ]
              }
              visibleSeconds={appSettings.automationActivity.visibleSeconds}
              activeTabId={activeSessionId}
              revealTab={handleRevealSession}
              databaseScope={
                databaseAvailability?.status === "ready" &&
                databaseAvailability.databaseId &&
                databaseAvailability.databaseId ===
                  databaseManager.getCurrentDatabase()?.id
                  ? JSON.stringify([
                      databaseAvailability.databaseId,
                      databaseAvailability.generation,
                    ])
                  : null
              }
              connections={state.connections}
              sessions={state.sessions}
              connect={handleConnect}
              openDatabases={() => toolShowSetters.current.database(true)}
              notify={(message, review) =>
                announceMcpAction(
                  appSettings.automationActivity,
                  message,
                  () => toast.info(message),
                  review,
                )
              }
              editConnection={(connection, edit) => {
                dispatch({
                  type: "UPDATE_CONNECTION",
                  payload: {
                    ...connection,
                    ...(edit.name === undefined ? {} : { name: edit.name }),
                    ...(edit.favorite === undefined
                      ? {}
                      : { favorite: edit.favorite }),
                    updatedAt: new Date().toISOString(),
                  },
                });
              }}
              openPanel={(panel) => {
                switch (panel) {
                  case "connections":
                    toolShowSetters.current.bulkEditor(true);
                    break;
                  case "settings":
                    handleOpenSettings();
                    break;
                  case "documents":
                    openDocuments({ allowUnavailable: true });
                    break;
                  case "credential_vault":
                    openCredentialVault();
                    break;
                  case "scripts":
                    toolShowSetters.current.scriptManager(true);
                    break;
                  case "macros":
                    toolShowSetters.current.macroManager(true);
                    break;
                  case "recordings":
                    toolShowSetters.current.recordingManager(true);
                    break;
                  case "vpn":
                    handleOpenSettings("vpn");
                    break;
                  case "trust_center":
                    openTrustCenter();
                    break;
                }
              }}
            />
          )}
        <AppBottomBars
          configureMcp={() => handleOpenSettings("mcpServer")}
          activeSessionId={activeSessionId}
          automationActivity={appSettings.automationActivity}
          showStatusBar={!isSessionFullscreen}
          showErrorLog={showErrorLog || appSettings.showErrorLogBar}
          onToggleErrorLog={() => setShowErrorLog(!showErrorLog)}
          connections={state.connections}
          sessions={state.sessions}
          databaseManager={databaseManager}
          isInitialized={isInitialized}
        />

        <AppDialogs
          onOpenTrustCenter={openTrustCenter}
          onOpenCredentialVault={openCredentialVault}
          onOpenHardwareKeys={openHardwareKeys}
          appSettings={appSettings}
          showDatabasePanel={showDatabasePanel}
          showQuickConnect={showQuickConnect}
          showSettings={showSettings}
          showDiagnostics={showDiagnostics}
          setShowDatabasePanel={setShowDatabasePanel}
          setShowQuickConnect={setShowQuickConnect}
          setShowSettings={setShowSettings}
          settingsInitialTab={settingsTabRequest.tab}
          settingsInitialTabNonce={settingsTabRequest.nonce}
          setShowDiagnostics={setShowDiagnostics}
          databasePanelInitialTab={databasePanelInitialTab}
          diagnosticsConnection={diagnosticsConnection}
          setDiagnosticsConnection={setDiagnosticsConnection}
          dialogState={dialogState}
          closeConfirmDialog={closeConfirmDialog}
          confirmDialog={confirmDialog}
          handleQuickConnectWithHistory={handleQuickConnectWithHistory}
          clearQuickConnectHistory={clearQuickConnectHistory}
          handleDatabaseSelect={handleDatabaseSelect}
          handleDatabaseClose={handleDatabaseClose}
          onBeforeCurrentLock={beforeCurrentDatabaseLock}
          handleConnect={handleConnect}
          settingsManager={settingsManager}
          databaseManager={databaseManager}
        />

        {showDebugPanel && (
          <DebugPanel
            isOpen={showDebugPanel}
            onClose={() => setShowDebugPanel(false)}
            dispatch={dispatch}
            setActiveSessionId={setActiveSessionId}
            sessions={state.sessions}
            handleOpenDevtools={handleOpenDevtools}
          />
        )}

        {PerfOverlay && <PerfOverlay />}

        {/* t5-e4: global reachability-check modal (one mount site). */}
        <CheckConnectionsModalMount />
      </div>
      <SettingsStorageNotice />
      <UnlockScreen />
    </>
  );
};

const App: React.FC = () => (
  <ToastProvider>
    <SettingsProvider>
      <ConnectionProvider>
        <SessionFullscreenProvider>
          <ErrorBoundary>
            <AppContent />
            {/*
            Auto-lock policy enforcer. Watches `settings.autoLock` and
            attaches idle / blur / minimise / visibility-hidden
            listeners that call `encryption_lock` when the user's
            configured signal fires. Renders nothing; lives at the
            root so the listeners survive every nested re-render.
          */}
            <AutoLockController />
          </ErrorBoundary>
          <PromptHost />
          <ScriptTrustReconciler />
        </SessionFullscreenProvider>
      </ConnectionProvider>
    </SettingsProvider>
  </ToastProvider>
);

export default App;
