/* eslint-disable react-refresh/only-export-components, react/only-export-components */
import { DEFAULT_RDP_SESSION_CLOSE_POLICY } from "../utils/session/sessionClose";
import { DEFAULT_TAB_COLORS } from "../utils/session/tabColors";
import { normalizeCredentialVaultView } from "../utils/settings/credentialVaultView";
import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  useLayoutEffect,
} from "react";
import {
  GlobalSettings,
  defaultSSHTerminalConfig,
  defaultSSHConnectionConfig,
  defaultBackupConfig,
  defaultCloudSyncConfig,
  defaultDiagnosticsConfig,
  defaultMemoryWatchdogSettings,
  defaultExportSecuritySettings,
} from "../types/settings/settings";
import { SettingsManager } from "../utils/settings/settingsManager";
import { DEFAULT_CONNECTION_PROTOCOL } from "../utils/connection/defaultConnectionProtocol";
import { normalizeWebsiteDarkModeSettings } from "../utils/connection/websiteDarkMode";
import {
  normalizeWebBrowserSettings,
  normalizeInternalProxySettings,
} from "../utils/settings/webBrowserSettings";
import { DEFAULT_PASSWORD_POLICY } from "../types/security/passwordPolicy";
import { DEFAULT_NAS_FILE_VIEWERS } from "../types/settings/nasFileViewers";
import { DEFAULT_LOADING_ELEMENT_SETTINGS } from "../components/ui/display/loadingElement/defaults";
import { DEFAULT_MCP_CONFIG } from "../types/mcp/mcpServer";
import { DEFAULT_AUTOMATION_ACTIVITY } from "../types/settings/automationActivity";
import {
  ENCRYPTION_EVENT_LOCKED,
  ENCRYPTION_EVENT_UNLOCKED,
} from "../types/encryption/encryption";
import { getInvoke } from "../utils/tauri/invoke";
import { createValueStore, type ValueStore } from "./valueStore";
import { SettingsStoreContext } from "./settingsStoreContext";
import {
  useProxyRequestLogSync,
  type ProxyRequestLogSyncState,
} from "../hooks/settings/useProxyRequestLogSync";

export interface SettingsContextType {
  settings: GlobalSettings;
  updateSettings: (updates: Partial<GlobalSettings>) => Promise<void>;
  reloadSettings: () => Promise<void>;
  settingsReady?: boolean;
  settingsLoadError?: string | null;
  proxyRequestLogSync?: ProxyRequestLogSyncState;
}

export const defaultSettings: GlobalSettings = {
  credentialVaultView: normalizeCredentialVaultView(undefined),
  webBrowser: normalizeWebBrowserSettings(undefined),
  browserSettingsReconnect: "ask",
  internalProxy: normalizeInternalProxySettings(undefined),
  nasFileViewers: DEFAULT_NAS_FILE_VIEWERS,
  passwordPolicy: DEFAULT_PASSWORD_POLICY,
  iconLibrary: undefined,
  language: "en-US",
  autoDetectOsLanguage: true,
  region: "auto",
  timeFormat: "auto",
  dateFormat: "auto",
  timeZone: "auto",
  calendarSystem: "auto",
  numberingSystem: "auto",
  rtlLayout: false,
  theme: "dark",
  colorScheme: "blue",
  primaryAccentColor: "#3b82f6",
  useCustomAccent: false,
  folderIconColorMode: "default",
  folderIconCustomColor: "#f59e0b",
  customCss: "",
  autoSaveEnabled: false,
  autoSaveIntervalMinutes: 5,
  singleWindowMode: false,
  singleConnectionMode: false,
  reconnectOnReload: true,
  sessionGraceSeconds: 300,
  warnOnClose: true,
  warnOnExit: true,
  warnOnDetachClose: true,
  quickConnectHistoryEnabled: true,
  defaultConnectionProtocol: DEFAULT_CONNECTION_PROTOCOL,
  quickConnectHistory: [],
  detectUnexpectedClose: true,
  confirmMainAppClose: false,
  hideQuickStartMessage: false,
  hideQuickStartButtons: false,
  welcomeScreenTitle: undefined,
  welcomeScreenMessage: undefined,
  startMinimized: false,
  startMaximized: false,
  startWithSystem: false,
  reconnectPreviousSessions: false,
  autoOpenLastCollection: true,
  lastOpenedCollectionId: undefined,
  databaseOpenSet: undefined,
  minimizeToTray: false,
  closeToTray: false,
  showTrayIcon: true,
  singleClickConnect: false,
  singleClickDisconnect: false,
  doubleClickRename: false,
  doubleClickConnect: true,
  middleClickCloseTab: true,
  folderSingleClickToggle: true,
  folderDoubleClickToggle: true,

  // Tab Behavior
  openConnectionInBackground: false,
  openConnectionEditorInBackground: false,
  openToolInBackground: false,
  openWinmgmtToolInBackground: false,
  switchTabOnActivity: false,
  closeTabOnDisconnect: false,
  confirmCloseActiveTab: true,
  enableRecentlyClosedTabs: true,
  recentlyClosedTabsMax: 10,

  // Focus & Navigation
  focusTerminalOnTabSwitch: true,
  scrollTreeToActiveConnection: true,
  restoreLastActiveTab: true,
  tabCycleMru: false,

  // Clipboard Behavior
  copyOnSelect: false,
  secureClipboardMaxMiB: 150,
  pasteOnRightClick: true,
  clearClipboardAfterSeconds: 0,
  trimPastedWhitespace: false,
  warnOnMultiLinePaste: true,
  maxPasteLengthChars: 0,

  // Idle & Timeout
  idleDisconnectMinutes: 0,
  sendKeepaliveOnIdle: true,
  keepaliveIntervalSeconds: 60,
  dimInactiveTabs: false,
  showIdleDuration: false,

  // Reconnection Behavior
  autoReconnectOnDisconnect: true,
  autoReconnectMaxAttempts: 20,
  autoReconnectDelaySecs: 2,
  autoReconnectBackoff: "exponential",
  autoReconnectMaxDelaySecs: 30,
  notifyOnReconnect: true,

  // Notification Behavior
  notifyOnConnect: false,
  notifyOnDisconnect: false,
  notifyOnError: true,
  notificationSound: false,
  flashTaskbarOnActivity: false,

  // Confirmation Dialogs
  confirmDisconnect: false,
  confirmDeleteConnection: true,
  confirmDeleteRecording: true,
  confirmDeleteTabGroup: true,
  enableTabGroupAnimations: true,
  confirmBulkOperations: true,
  confirmImport: true,

  // Drag & Drop
  enableFileDragDropToTerminal: true,
  enableFileDragDropToRdp: true,
  dragSensitivityPx: 5,
  showDropPreview: true,

  // Scroll & Input
  terminalScrollSpeed: 1.0,
  terminalSmoothScroll: true,
  treeRightClickAction: "contextMenu" as const,
  mouseBackAction: "previousTab" as const,
  mouseForwardAction: "nextTab" as const,
  animationsEnabled: true,
  animationDuration: 550,
  reduceMotion: false,
  backgroundGlowEnabled: true,
  backgroundGlowFollowsColorScheme: true,
  backgroundGlowColor: "#2563eb",
  backgroundGlowOpacity: 0.25,
  backgroundGlowRadius: 520,
  backgroundGlowBlur: 140,
  windowTransparencyEnabled: false,
  windowTransparencyOpacity: 0.94,
  showTransparencyToggle: false,
  loadingElement: DEFAULT_LOADING_ELEMENT_SETTINGS,
  showQuickConnectIcon: true,
  showCollectionSwitcherIcon: true,
  showImportExportIcon: true,
  showSettingsIcon: true,
  showTrustCenterIcon: true,
  showCredentialVaultIcon: true,
  showHardwareKeysIcon: true,
  showIconExplorerIcon: true,
  showPerformanceMonitorIcon: true,
  showDevtoolsIcon: false,
  showDebugPanelIcon: false,
  showSecurityIcon: true,
  showProxyMenuIcon: true,
  showInternalProxyIcon: false,
  showShortcutManagerIcon: true,
  showWolIcon: true,
  showNetworkScannerIcon: true,
  showNetworkToolkitIcon: true,
  showErrorLogBar: false,
  showRdpSessionsIcon: true,
  recording: {
    enabled: true,
    autoRecordSessions: false,
    recordInput: false,
    maxRecordingDurationMinutes: 0,
    maxStoredRecordings: 50,
    defaultExportFormat: "asciicast" as const,
  },
  rdpRecording: {
    enabled: true,
    autoRecordRdpSessions: false,
    defaultVideoFormat: "webm" as const,
    recordingFps: 30,
    videoBitrateMbps: 5,
    maxRdpRecordingDurationMinutes: 0,
    maxStoredRdpRecordings: 20,
    autoSaveToLibrary: false,
  },
  mcpServer: DEFAULT_MCP_CONFIG,
  automationActivity: DEFAULT_AUTOMATION_ACTIVITY,
  webRecording: {
    enabled: true,
    autoRecordWebSessions: false,
    recordHeaders: false,
    maxWebRecordingDurationMinutes: 0,
    maxStoredWebRecordings: 50,
    defaultExportFormat: "har" as const,
  },
  showRecordingManagerIcon: true,
  websiteDarkMode: normalizeWebsiteDarkModeSettings(undefined),
  sessionQuickActions: {
    sshEnabled: true,
    serialEnabled: true,
    httpEnabled: true,
    allowWebMacros: true,
    allowWebScriptInjection: true,
    allowWebForceDark: true,
    confirmBeforeScriptRun: true,
  },
  macros: {
    defaultStepDelayMs: 200,
    confirmBeforeReplay: true,
    maxMacroSteps: 100,
  },
  settingsDialog: {
    showSaveButton: false,
    confirmBeforeReset: true,
    autoSave: true,
  },
  autoLock: {
    enabled: false,
    timeoutMinutes: 15,
    lockOnIdle: true,
    lockOnSuspend: true,
    requirePassword: true,
  },
  maxConcurrentConnections: 10,
  connectionAdmissionMode: "automatic",
  connectionTimeout: 30,
  retryAttempts: 3,
  retryDelay: 5000,
  enablePerformanceTracking: true,
  performancePollIntervalMs: 20000,
  performanceLatencyTarget: "1.1.1.1",
  encryptionAlgorithm: "AES-256-GCM",
  blockCipherMode: "GCM",
  keyDerivationIterations: 100000,
  autoBenchmarkIterations: false,
  benchmarkTimeSeconds: 1,
  totpEnabled: false,
  totpIssuer: "sortOfRemoteNG",
  totpDigits: 6,
  totpPeriod: 30,
  totpAlgorithm: "sha1",
  globalProxy: {
    type: "http",
    host: "",
    port: 8080,
    enabled: false,
  },
  globalProxyPresets: [],
  openvpn: undefined,
  vpnSettings: {
    openvpnBinaryPath: "",
    wireguardBinaryPath: "",
    autoConnectOnStartup: [],
    statusPollingIntervalMs: 5000,
    defaultVpnType: "openvpn",
    dnsHandling: "vpn-dns",
  },
  proxyKeepaliveEnabled: false,
  proxyKeepaliveIntervalSeconds: 30,
  proxyAutoRestart: false,
  proxyMaxAutoRestarts: 3,
  proxyRequestLogLimit: 10000,
  confirmDeleteAllBookmarks: true,
  tabGrouping: "none",
  hostnameOverride: false,
  defaultTabLayout: "tabs",
  tabLayoutState: undefined,
  enableTabDetachment: true,
  enableTabResize: true,
  enableZoom: true,
  enableTabReorder: true,
  enableConnectionReorder: true,
  colorTags: {},
  defaultTabColor: undefined,
  tabColorPresets: DEFAULT_TAB_COLORS.map(({ value }) => value),
  enableStatusChecking: true,
  statusCheckInterval: 60000,
  statusCheckMethod: "ping",
  persistWindowSize: true,
  persistWindowPosition: true,
  persistSidebarWidth: true,
  persistSidebarPosition: true,
  persistSidebarCollapsed: true,
  showDocumentsInConnectionTree: false,
  searchDocumentContents: false,
  windowSize: { width: 1280, height: 720 },
  windowPosition: { x: 120, y: 80 },
  sidebarWidth: 320,
  sidebarPosition: "left",
  sidebarCollapsed: false,
  networkDiscovery: {
    enabled: true,
    ipRange: "192.168.1.0/24",
    portRanges: ["22", "80", "443", "3389", "5900"],
    protocols: ["ssh", "http", "https", "rdp", "vnc"],
    timeout: 1000,
    maxConcurrent: 50,
    maxPortConcurrent: 10,
    customPorts: {},
    probeStrategies: {},
    cacheTTL: 300000,
    hostnameTtl: 600000,
    macTtl: 3600000,
  },
  restApi: {
    enabled: false,
    port: 8081,
    useRandomPort: false,
    authentication: false,
    corsEnabled: true,
    rateLimiting: true,
    startOnLaunch: false,
    allowRemoteConnections: false,
    sslEnabled: false,
    sslMode: "manual" as const,
    sslCertPath: "",
    sslKeyPath: "",
    maxRequestsPerMinute: 60,
    maxThreads: 4,
    requestTimeout: 30,
  },
  // Wake on LAN
  wolEnabled: true,
  wolPort: 9,
  wolBroadcastAddress: "255.255.255.255",
  // Logging
  enableActionLog: true,
  logLevel: "info",
  maxLogEntries: 1000,
  // Export Settings
  exportEncryption: false,
  exportPassword: undefined,
  exportSecurity: defaultExportSecuritySettings,
  // SSH Terminal Settings
  sshTerminal: defaultSSHTerminalConfig,
  sshConnection: defaultSSHConnectionConfig,
  // Backup Settings
  backup: defaultBackupConfig,
  // Cloud Sync Settings
  cloudSync: defaultCloudSyncConfig,
  showBulkSSHIcon: true,
  showScriptManagerIcon: true,
  showMacroManagerIcon: true,
  showDocumentsIcon: true,
  showServerStatsIcon: true,
  showMcpServerIcon: true,
  showSyncBackupStatusIcon: false, // Legacy combined - disabled by default
  showBackupStatusIcon: true, // Separate backup icon
  showCloudSyncStatusIcon: true, // Separate cloud sync icon
  autoRepatriateWindow: true,
  // Trust & Verification
  enableAutocomplete: false,
  trustPolicy: "tofu",
  httpsTrustPolicy: "inherit",
  httpsCaTrustMode: "system",
  certificateTrustPolicy: "inherit",
  tlsTrustPolicy: "tofu",
  sshTrustPolicy: "always-ask",
  rdpTrustPolicy: "inherit",
  showTrustIdentityInfo: true,
  certExpiryWarningDays: 5,
  // Windows Remote Management Tools
  enableWinrmTools: true,
  // CredSSP Remediation Defaults
  credsspDefaults: {
    oracleRemediation: "mitigated",
    allowHybridEx: false,
    nlaFallbackToTls: true,
    tlsMinVersion: "1.2",
    ntlmEnabled: true,
    kerberosEnabled: false,
    pku2uEnabled: false,
    restrictedAdmin: false,
    remoteCredentialGuard: false,
    enforceServerPublicKeyValidation: true,
    credsspVersion: 6,
    sspiPackageList: "",
    nlaMode: "required",
    serverCertValidation: "validate",
  },
  // Password Reveal
  allowSshExternalLinks: false,
  passwordReveal: {
    enabled: true,
    mode: "toggle",
    autoHideSeconds: 0,
    showByDefault: false,
    maskIcon: false,
    maskCharacter: "",
    lockSavedPasswords: false,
  },
  // WinRM Global Defaults
  winrmDefaults: {
    httpPort: 5985,
    httpsPort: 5986,
    preferSsl: true,
    authMethod: "basic" as const,
    skipCaCheck: false,
    skipCnCheck: false,
    autoFallback: true,
    namespace: "root\\cimv2",
    timeoutSec: 30,
  },
  // RDP Global Defaults
  rdpDefaults: {
    useCredSsp: true,
    enableTls: true,
    enableNla: true,
    autoLogon: false,
    credsspOracleRemediation: "mitigated",
    allowHybridEx: false,
    nlaFallbackToTls: true,
    tlsMinVersion: "1.2",
    ntlmEnabled: true,
    kerberosEnabled: false,
    pku2uEnabled: false,
    restrictedAdmin: false,
    remoteCredentialGuard: false,
    enforceServerPublicKeyValidation: true,
    credsspVersion: 6,
    serverCertValidation: "warn",
    enableServerPointer: true,
    pointerSoftwareRendering: true,
    sspiPackageList: "",
    gatewayEnabled: false,
    gatewayHostname: "",
    gatewayPort: 443,
    gatewayAuthMethod: "ntlm",
    gatewayTransportMode: "auto",
    gatewayBypassLocal: true,
    enhancedSessionMode: false,
    autoDetect: false,
    negotiationStrategy: "nla-first",
    maxRetries: 3,
    retryDelayMs: 1000,
    defaultWidth: 1920,
    defaultHeight: 1080,
    defaultColorDepth: 32,
    smartSizing: false,
    tcpConnectTimeoutSecs: 10,
    tcpNodelay: true,
    tcpKeepAlive: true,
    tcpKeepAliveIntervalSecs: 60,
    tcpRecvBufferSize: 262144,
    tcpSendBufferSize: 262144,
    // Display extras
    resizeToWindow: true,
    desktopScaleFactor: 100,
    lossyCompression: true,
    // Audio
    audioPlaybackMode: "local" as const,
    audioRecordingMode: "disabled" as const,
    audioQuality: "dynamic" as const,
    // Input
    mouseMode: "absolute" as const,
    enableUnicodeInput: true,
    autoDetectKeyboardLayout: true,
    inputPriority: "realtime" as const,
    batchIntervalMs: 16,
    keyboardLayout: 0x0409,
    keyboardType: "ibm-enhanced",
    keyboardFunctionKeys: 12,
    // Scroll / Mouse Wheel
    scrollSpeed: 1.0,
    smoothScroll: true,
    // Cursor
    localCursor: "local" as const,
    // Device redirection
    clipboardRedirection: true,
    clipboardDirection: "bidirectional",
    printerRedirection: false,
    printerOutputMode: "spool-file",
    portRedirection: false,
    smartCardRedirection: false,
    webAuthnRedirection: false,
    videoCaptureRedirection: false,
    usbRedirection: false,
    audioInputRedirection: false,
    driveRedirection: false,
    driveRedirections: [],
    // Performance visual
    connectionSpeed: "broadband-high" as const,
    disableWallpaper: true,
    disableFullWindowDrag: true,
    disableMenuAnimations: true,
    disableTheming: false,
    disableCursorShadow: true,
    disableCursorSettings: false,
    enableFontSmoothing: true,
    enableDesktopComposition: false,
    persistentBitmapCaching: false,
    // Performance / Frame Delivery
    frameRateLimitEnabled: false,
    targetFps: 0,
    frameBatching: true,
    frameBatchIntervalMs: 33,
    fullFrameSyncInterval: 300,
    readTimeoutMs: 16,
    // Advanced
    sessionClosePolicy: DEFAULT_RDP_SESSION_CLOSE_POLICY,
    clientName: "",
    clientBuild: 0,
    maxConsecutiveErrors: 50,
    statsIntervalSecs: 1,
    // Bitmap Codecs
    codecsEnabled: true,
    remoteFxEnabled: true,
    remoteFxEntropy: "rlgr3" as const,
    gfxEnabled: false,
    h264Decoder: "auto" as const,
    nalPassthrough: false,
    // Render Backend
    renderBackend: "webview" as const,
    frontendRenderer: "auto" as const,
    frameScheduling: "adaptive" as const,
    tripleBuffering: true,
    reconnectBaseDelaySecs: 3,
    reconnectMaxDelaySecs: 30,
    reconnectOnNetworkLoss: true,
  },
  // RDP Session Panel Settings
  rdpSessionDisplayMode: "popup" as const,
  rdpSessionThumbnailsEnabled: true,
  rdpSessionThumbnailPolicy: "realtime" as const,
  rdpSessionThumbnailInterval: 5,
  rdpSessionClosePolicy: DEFAULT_RDP_SESSION_CLOSE_POLICY,
  rdpSessionHistoryMax: 1000,
  toolDisplayModes: {
    recordingManager: "tab" as const,
    importExport: "tab" as const,
    macroManager: "tab" as const,
    scriptManager: "tab" as const,
    performanceMonitor: "tab" as const,
    actionLog: "tab" as const,
    shortcutManager: "tab" as const,
    bulkSsh: "tab" as const,
    serverStats: "tab" as const,
    mcpServer: "tab" as const,
    internalProxy: "tab" as const,
    proxyChain: "tab" as const,
    wol: "tab" as const,
    networkScanner: "tab" as const,
    networkToolkit: "tab" as const,
    windowsBackup: "tab" as const,
    diagnostics: "tab" as const,
    settings: "tab" as const,
    rdpSessions: "tab" as const,
    tagManager: "tab" as const,
    tabGroupManager: "tab" as const,
    connectionEditor: "tab" as const,
    bulkEditor: "tab" as const,
    proxyProfileEditor: "tab" as const,
    proxyChainEditor: "tab" as const,
    sshTunnelEditor: "tab" as const,
    vpnEditor: "tab" as const,
    shortcutCreator: "tab" as const,
    tunnelChainEditor: "tab" as const,
    tunnelProfileEditor: "tab" as const,
    database: "tab" as const,
  },
  diagnostics: defaultDiagnosticsConfig,
  memoryWatchdog: defaultMemoryWatchdogSettings,
  backendConfig: {
    logLevel: "info" as const,
    maxConcurrentRdpSessions: 10,
    rdpServerRenderer: "auto" as const,
    rdpCodecPreference: "auto" as const,
    tcpDefaultBufferSize: 65536,
    tcpKeepAliveSeconds: 30,
    connectionTimeoutSeconds: 15,
    tempFileCleanupEnabled: true,
    tempFileCleanupIntervalMinutes: 60,
    cacheSizeMb: 256,
    allowedCipherSuites: [],
  },
};

const SettingsContext = createContext<SettingsContextType | undefined>(
  undefined,
);

export const SettingsProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [settings, setSettings] = useState<GlobalSettings>(defaultSettings);
  const [settingsReady, setSettingsReady] = useState(false);
  const proxyRequestLogSync = useProxyRequestLogSync(
    settings.proxyRequestLogLimit,
    settingsReady,
  );
  const [settingsLoadError, setSettingsLoadError] = useState<string | null>(
    null,
  );
  const loadEpoch = useRef(0);
  const nativeLocked = useRef(false);
  const settingsManager = SettingsManager.getInstance();

  // Use a ref so updateSettings has a stable identity
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Tracks the initial load so updateSettings never computes a merged
  // object on top of the default settings during the startup window.
  const loadedRef = useRef(false);
  const loadPromiseRef = useRef<Promise<GlobalSettings> | null>(null);

  const reloadSettings = useCallback(async () => {
    const epoch = ++loadEpoch.current;
    loadedRef.current = false;
    setSettingsReady(false);
    setSettingsLoadError(null);
    const promise = settingsManager.loadSettings();
    loadPromiseRef.current = promise;
    let loadedSettings: GlobalSettings;
    try {
      loadedSettings = await promise;
    } catch (error) {
      if (epoch === loadEpoch.current)
        setSettingsLoadError(
          error instanceof Error ? error.message : String(error),
        );
      throw error;
    }
    if (epoch !== loadEpoch.current || nativeLocked.current)
      throw new Error("Global settings changed lock state while loading.");
    loadedRef.current = true;
    setSettingsReady(true);
    settingsRef.current = loadedSettings;
    setSettings(loadedSettings);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("settings-updated", { detail: loadedSettings }),
      );
    }
  }, [settingsManager]);

  const updateSettings = useCallback(
    async (updates: Partial<GlobalSettings>) => {
      // Before the initial load completes, settingsRef.current is still the
      // defaults. Merging onto it would persist a full defaults-based object
      // and wipe the user's stored settings. Wait for the load first.
      if (nativeLocked.current) throw new Error("Global settings are locked.");
      if (!loadedRef.current) {
        if (!loadPromiseRef.current) await reloadSettings();
        else {
          const loaded = await loadPromiseRef.current;
          if (nativeLocked.current)
            throw new Error("Global settings are locked.");
          settingsRef.current = loaded;
        }
      }
      // Commit only the changed keys. Never advertise a failed policy save
      // as active, and never publish an old completion after a native lock.
      const epoch = loadEpoch.current;
      await settingsManager.saveSettings(updates);
      if (nativeLocked.current || epoch !== loadEpoch.current)
        throw new Error(
          "Global settings changed lock state while saving. Reload before retrying.",
        );
      const merged = {
        ...settingsRef.current,
        ...updates,
        connectionAdmissionMode:
          settingsManager.getSettings().connectionAdmissionMode,
        maxConcurrentConnections:
          settingsManager.getSettings().maxConcurrentConnections,
        showDocumentsInConnectionTree:
          settingsManager.getSettings().showDocumentsInConnectionTree === true,
        searchDocumentContents:
          settingsManager.getSettings().searchDocumentContents === true,
        iconLibrary: settingsManager.getSettings().iconLibrary,
      };
      settingsRef.current = merged;
      setSettings(merged);

      // Log each changed setting
      const changedKeys = Object.keys(updates) as (keyof GlobalSettings)[];
      if (changedKeys.length > 0) {
        const settingDetails = `Changed keys: ${changedKeys.join(", ")}`;

        settingsManager.logAction(
          "info",
          "Settings changed",
          undefined,
          settingDetails,
        );
      }
    },
    [settingsManager, reloadSettings],
  );

  useEffect(() => {
    void reloadSettings().catch(() => {
      /* State exposes the actionable load error. */
    });
  }, [reloadSettings]);

  useEffect(() => {
    let disposed = false;
    const unlisten: (() => void)[] = [];
    void (async () => {
      if (!(await getInvoke())) return;
      const { listen } = await import("@tauri-apps/api/event");
      for (const event of [
        ENCRYPTION_EVENT_LOCKED,
        ENCRYPTION_EVENT_UNLOCKED,
      ]) {
        const off = await listen(event, () => {
          if (disposed) return;
          nativeLocked.current = event === ENCRYPTION_EVENT_LOCKED;
          loadEpoch.current++;
          loadedRef.current = false;
          loadPromiseRef.current = null;
          setSettingsReady(false);
          settingsManager.invalidateLoadedSettings(nativeLocked.current);
          settingsRef.current = defaultSettings;
          setSettings(defaultSettings);
          if (!nativeLocked.current) void reloadSettings().catch(() => {});
        });
        if (disposed) off();
        else unlisten.push(off);
      }
    })().catch(() => {
      /* No event bridge outside desktop. */
    });
    return () => {
      disposed = true;
      unlisten.forEach((off) => off());
    };
  }, [settingsManager, reloadSettings]);

  // Every Tauri window consumes the same validated settings channel. The
  // manager rejects self/stale/malformed envelopes and applies accepted
  // snapshots in memory only, so this bridge never persists or re-emits.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let mounted = true;

    settingsManager
      .listenForSettingsSync((incoming) => {
        if (mounted && !nativeLocked.current) {
          let changed = true;
          try {
            changed =
              JSON.stringify(settingsRef.current) !== JSON.stringify(incoming);
          } catch {
            changed = true;
          }
          loadedRef.current = true;
          settingsRef.current = incoming;
          if (changed) {
            setSettings(incoming);
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("settings-updated", { detail: incoming }),
              );
            }
          }
        }
      })
      .then((unlistenFn) => {
        if (mounted) unlisten = unlistenFn;
        else unlistenFn();
      })
      .catch(() => {
        // Browser/single-window runtime: the DOM fallback below remains active.
      });

    return () => {
      mounted = false;
      try {
        unlisten?.();
      } catch {
        // Listener cleanup must never destabilize provider teardown.
      }
    };
  }, [settingsManager]);

  // Listen for same-window `settings-updated` DOM events. SettingsManager.
  // saveSettings() dispatches this with the full merged settings blob whenever
  // settings are persisted — including from the Settings dialog, which writes
  // straight to the manager and never calls this context's updateSettings().
  // Without this, the context value would stay frozen at mount and every
  // useSettings() consumer (connection-tree click/folder behavior, etc.) would
  // need an app restart to pick up changes. We ONLY push the incoming blob into
  // setSettings here — never re-persist — so this cannot loop back into
  // saveSettings. (Cross-window propagation stays on the separate
  // `settings-sync` Tauri event above.)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = (event: Event) => {
      if (nativeLocked.current) return;
      const detail = (event as CustomEvent<GlobalSettings>).detail;
      // reloadSettings and local commits already installed this exact object.
      // Avoid normalizing the entire settings tree and serializing it twice.
      if (
        detail === settingsRef.current &&
        detail === settingsManager.getSettings()
      )
        return;
      const incoming = settingsManager.applySettingsSnapshot(detail);
      if (!incoming) return;
      // Skip redundant renders when nothing actually changed (e.g. the
      // context's own updateSettings already applied this blob before saving).
      let changed = true;
      try {
        changed =
          JSON.stringify(settingsRef.current) !== JSON.stringify(incoming);
      } catch {
        changed = true;
      }
      if (!changed) return;
      loadedRef.current = true;
      settingsRef.current = incoming;
      setSettings(incoming);
    };
    window.addEventListener("settings-updated", onUpdated);
    return () => window.removeEventListener("settings-updated", onUpdated);
  }, [settingsManager]);

  const contextValue = useMemo(
    () => ({
      settings,
      updateSettings,
      reloadSettings,
      settingsReady,
      settingsLoadError,
      proxyRequestLogSync,
    }),
    [
      settings,
      updateSettings,
      reloadSettings,
      settingsReady,
      settingsLoadError,
      proxyRequestLogSync,
    ],
  );

  // Mirror the value into a selector store so slice consumers
  // (`useSettingsSelector`) skip renders for unrelated settings changes.
  const storeRef = useRef<ValueStore<SettingsContextType> | null>(null);
  if (!storeRef.current) storeRef.current = createValueStore(contextValue);
  const settingsStore = storeRef.current;
  useLayoutEffect(() => {
    settingsStore.set(contextValue);
  }, [settingsStore, contextValue]);

  return (
    <SettingsStoreContext.Provider value={settingsStore}>
      <SettingsContext.Provider value={contextValue}>
        {children}
      </SettingsContext.Provider>
    </SettingsStoreContext.Provider>
  );
};

export const useSettings = (): SettingsContextType => {
  const context = useContext(SettingsContext);
  if (!context) {
    throw new Error("useSettings must be used within a SettingsProvider");
  }
  return context;
};

export default SettingsContext;
