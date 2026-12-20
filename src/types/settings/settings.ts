// Re-export all types from split files so existing imports continue to work
export * from "./backupSettings";
export * from "./cloudSyncSettings";
export * from "./vpnSettings";
export * from "../ssh/sshSettings";

// Imports needed for GlobalSettings interface
import type { BackupConfig } from "./backupSettings";
import type { DefaultConnectionProtocol } from "../../utils/connection/defaultConnectionProtocol";
import type { PasswordPolicy } from "../security/passwordPolicy";
import type { NasFileViewerSettings } from "./nasFileViewers";
import type { CloudSyncConfig } from "./cloudSyncSettings";
import type { OpenVPNConfig } from "./vpnSettings";
import type { LoadingElementSettings } from "../../components/ui/display/loadingElement/types";
import type {
  SSHTerminalConfig,
  SSHConnectionConfig,
} from "../ssh/sshSettings";
import type {
  RDPRecordingConfig,
  WebRecordingConfig,
} from "../recording/macroTypes";
import type {
  ClipboardDirection,
  RdpPrinterOutputMode,
} from "../connection/connection";
import type {
  InheritableTrustPolicy,
  TrustPolicy,
} from "../../utils/auth/trustStore";
import type { McpServerConfig } from "../mcp/mcpServer";
import type { AutomationActivitySettings } from "./automationActivity";
import type { IconLibraryData } from "../../utils/icons/iconLibrary";

export const Themes = [
  "dark",
  "light",
  "auto",
  "darkest",
  "oled",
  "semilight",
] as const;
// Allow custom theme names beyond the predefined list
export type Theme = (typeof Themes)[number] | string;

export const ColorSchemes = [
  // Reds
  "red",
  "rose",
  "pink",
  // Oranges
  "orange",
  "amber",
  // Yellows
  "yellow",
  "lime",
  // Greens
  "green",
  "emerald",
  "teal",
  // Blues
  "cyan",
  "sky",
  "blue",
  "indigo",
  // Purples
  "violet",
  "purple",
  "fuchsia",
  // Neutrals
  "slate",
  "grey",
] as const;
// Allow custom color scheme names beyond the predefined list
export type ColorScheme = (typeof ColorSchemes)[number] | string;

export const StatusCheckMethods = ["ping", "socket", "http"] as const;
export type StatusCheckMethod = (typeof StatusCheckMethods)[number];

export interface QuickConnectHistoryEntry {
  hostname: string;
  protocol: string;
  username?: string;
  authType?: "password" | "key";
}

export type ExportFormat =
  "json" | "xml" | "csv" | "txt" | "markdown" | "html" | "excel" | "mremoteng";

export type ExportPasswordScore = 0 | 1 | 2 | 3 | 4;

export interface ExportSecuritySettings {
  defaultFormat: ExportFormat;
  includeConnectionsByDefault: boolean;
  includePasswordsByDefault: boolean;
  includeSettingsByDefault: boolean;
  includeFolderItemsByDefault: boolean;
  includeEmptyFoldersByDefault: boolean;
  encryptByDefault: boolean;
  keyDerivationIterations: number;
  includeVpnDataByDefault: boolean;
  includeTunnelChainsByDefault: boolean;
  includeTabGroupsByDefault: boolean;
  includeColorTagsByDefault: boolean;
  includeExportMetadataByDefault: boolean;
  includeDatabaseMetadataByDefault: boolean;
  showPasswordStrength: boolean;
  showEntropyBits: boolean;
  minimumPasswordScore: ExportPasswordScore;
  enforceMinimumPasswordScore: boolean;
  detectCommonPasswords: boolean;
  detectRepeatedCharacters: boolean;
  detectSequentialPatterns: boolean;
  rewardUncommonSymbols: boolean;
  customCommonPasswords: string;
}

export const defaultExportSecuritySettings: ExportSecuritySettings = {
  defaultFormat: "json",
  includeConnectionsByDefault: true,
  includePasswordsByDefault: false,
  includeSettingsByDefault: true,
  includeFolderItemsByDefault: true,
  includeEmptyFoldersByDefault: true,
  encryptByDefault: false,
  keyDerivationIterations: 310000,
  includeVpnDataByDefault: true,
  includeTunnelChainsByDefault: true,
  includeTabGroupsByDefault: true,
  includeColorTagsByDefault: true,
  includeExportMetadataByDefault: true,
  includeDatabaseMetadataByDefault: true,
  showPasswordStrength: true,
  showEntropyBits: true,
  minimumPasswordScore: 2,
  enforceMinimumPasswordScore: false,
  detectCommonPasswords: true,
  detectRepeatedCharacters: true,
  detectSequentialPatterns: true,
  rewardUncommonSymbols: true,
  customCommonPasswords: "",
};

export interface GlobalSettings {
  credentialVaultView?: import("../../utils/settings/credentialVaultView").CredentialVaultView;
  /** Validated custom vectors and personal catalog metadata; stored with global settings. */
  iconLibrary?: IconLibraryData;
  // General Settings
  language: string;
  /** When true, the runtime language follows the OS/browser locale instead
   *  of the explicit `language` pick (which is preserved). */
  autoDetectOsLanguage?: boolean;
  /** Regional/country code for locale-aware formatting (e.g. "US", "GB").
   *  "auto" or empty follows the system region. */
  region?: string;
  /** Clock format for displayed timestamps. "auto" follows the locale. */
  timeFormat?: "auto" | "12h" | "24h";
  /** Date display style for timestamps. "auto" follows the locale. */
  dateFormat?: "auto" | "short" | "medium" | "long";
  /** IANA time zone for displayed timestamps. "auto" uses the system zone. */
  timeZone?: string;
  /** Unicode calendar system (e.g. "gregory", "islamic"). "auto" = locale. */
  calendarSystem?: string;
  /** Unicode numbering system (e.g. "latn", "arab"). "auto" = locale. */
  numberingSystem?: string;
  /** Render the UI right-to-left (sets document dir = "rtl"). */
  rtlLayout?: boolean;
  theme: Theme;
  colorScheme: ColorScheme;
  primaryAccentColor?: string;
  useCustomAccent?: boolean;
  folderIconColorMode?: "default" | "accent" | "custom";
  folderIconCustomColor?: string;
  customCss?: string;
  autoSaveEnabled: boolean;
  autoSaveIntervalMinutes: number;
  singleWindowMode: boolean;
  singleConnectionMode: boolean;
  reconnectOnReload: boolean;
  /**
   * Seconds the backend keeps a session alive after no window claims it any
   * more (frontend crash/reload grace). 0 disables the orphan reaper; the
   * backend clamps other values to 30..86400. Default 300.
   */
  sessionGraceSeconds: number;
  /** @deprecated Ignored legacy import field; browser form history is disabled. */
  enableAutocomplete: boolean;
  warnOnClose: boolean;
  warnOnExit: boolean;
  warnOnDetachClose: boolean;
  quickConnectHistoryEnabled: boolean;
  /** Initial type for blank connection drafts and Quick Connect, not saved records. */
  defaultConnectionProtocol?: DefaultConnectionProtocol;
  quickConnectHistory: QuickConnectHistoryEntry[];
  detectUnexpectedClose: boolean;
  confirmMainAppClose: boolean;
  hideQuickStartMessage: boolean;
  hideQuickStartButtons: boolean;
  welcomeScreenTitle?: string;
  welcomeScreenMessage?: string;

  // Startup Settings
  startMinimized: boolean;
  startMaximized: boolean;
  startWithSystem: boolean;
  reconnectPreviousSessions: boolean;
  autoOpenLastCollection: boolean;
  lastOpenedCollectionId?: string;
  /** Local startup intent only; never contains unlock material or database data. */
  databaseOpenSet?: {
    version: 1;
    databaseIds: string[];
    activeDatabaseId: string | null;
  };

  // Tray Settings
  minimizeToTray: boolean;
  closeToTray: boolean;
  showTrayIcon: boolean;

  // Click Action Settings
  singleClickConnect: boolean;
  singleClickDisconnect: boolean;
  doubleClickRename: boolean;
  doubleClickConnect: boolean;
  middleClickCloseTab: boolean;
  /**
   * When true, clicking anywhere on a folder row in the connection
   * tree toggles its expanded state — not just the small chevron.
   * Defaults to true so the natural file-browser gesture works out
   * of the box; users who prefer click-to-select-only can disable it.
   */
  folderSingleClickToggle: boolean;
  /**
   * When true, double-clicking a folder row in the connection tree toggles
   * its expanded state. Useful when single-click folder toggling is disabled.
   */
  folderDoubleClickToggle: boolean;

  // ─── Tab Behavior ───────────────────────────────────────────
  /** Open new connections in a background tab (don't auto-switch) */
  openConnectionInBackground: boolean;
  /** Open connection configuration/editor tabs without switching to them. */
  openConnectionEditorInBackground: boolean;
  /** Open other tool tabs without switching to them (Windows tools have their own setting). */
  openToolInBackground: boolean;
  /** Open Windows management tools in a background tab */
  openWinmgmtToolInBackground: boolean;
  /** Switch to a tab when it receives new output/activity */
  switchTabOnActivity: boolean;
  /** Close the tab automatically when the session disconnects */
  closeTabOnDisconnect: boolean;
  /** Confirm before closing a tab with an active session */
  confirmCloseActiveTab: boolean;
  /** Show a "recently closed" list to reopen tabs */
  enableRecentlyClosedTabs: boolean;
  /** Max items in the recently-closed tab list */
  recentlyClosedTabsMax: number;

  // ─── Focus & Navigation ─────────────────────────────────────
  /** Auto-focus the terminal/canvas when switching to a connection tab */
  focusTerminalOnTabSwitch: boolean;
  /** Scroll the sidebar tree to reveal the active connection */
  scrollTreeToActiveConnection: boolean;
  /** Restore the last active tab on startup */
  restoreLastActiveTab: boolean;
  /** Cycle tabs with Ctrl+Tab in most-recently-used order */
  tabCycleMru: boolean;

  // ─── Clipboard Behavior ─────────────────────────────────────
  /** Copy terminal selection to clipboard automatically */
  copyOnSelect: boolean;
  /** Secure clipboard payload size in MiB, from 0.0625 to 512. */
  secureClipboardMaxMiB: number;
  /** Paste clipboard on right-click in terminal */
  pasteOnRightClick: boolean;
  /** Clear clipboard N seconds after a terminal paste (0 = off) */
  clearClipboardAfterSeconds: number;
  /** Trim whitespace from pasted text */
  trimPastedWhitespace: boolean;
  /** Warn before pasting multi-line text into terminal */
  warnOnMultiLinePaste: boolean;
  /** Maximum paste size in characters before prompting (0 = no limit) */
  maxPasteLengthChars: number;

  // ─── Idle & Timeout ─────────────────────────────────────────
  /** Disconnect sessions after N minutes of idle (0 = never) */
  idleDisconnectMinutes: number;
  /** Send keepalive packets to prevent idle disconnect */
  sendKeepaliveOnIdle: boolean;
  /** Keepalive interval in seconds */
  keepaliveIntervalSeconds: number;
  /** Dim inactive/unfocused tabs to indicate they're not focused */
  dimInactiveTabs: boolean;
  /** Show idle duration badge on tabs */
  showIdleDuration: boolean;

  // ─── Reconnection Behavior ──────────────────────────────────
  /** Auto-reconnect when a session is unexpectedly disconnected */
  autoReconnectOnDisconnect: boolean;
  /** Max auto-reconnect attempts (0 = unlimited) */
  autoReconnectMaxAttempts: number;
  /** Base delay between reconnect attempts in seconds */
  autoReconnectDelaySecs: number;
  /** Delay strategy used after an established session drops */
  autoReconnectBackoff: "fixed" | "exponential";
  /** Upper bound for an individual reconnect delay in seconds */
  autoReconnectMaxDelaySecs: number;
  /** Show a notification when a session reconnects */
  notifyOnReconnect: boolean;

  // ─── Notification Behavior ──────────────────────────────────
  /** Show OS notification on connect */
  notifyOnConnect: boolean;
  /** Show OS notification on disconnect */
  notifyOnDisconnect: boolean;
  /** Show OS notification on error */
  notifyOnError: boolean;
  /** Play sound with notifications */
  notificationSound: boolean;
  /** Flash taskbar on background activity */
  flashTaskbarOnActivity: boolean;

  // ─── Confirmation Dialogs ───────────────────────────────────
  /** Confirm before disconnecting a session */
  confirmDisconnect: boolean;
  /** Confirm before deleting a connection */
  confirmDeleteConnection: boolean;
  /** Confirm deletion of saved recordings, including Recording Manager Clear All. */
  confirmDeleteRecording: boolean;
  /** Ask before deleting a tab group (which also closes its tabs) */
  confirmDeleteTabGroup: boolean;
  /** Animate add/remove/filter transitions in the Tab Group Manager */
  enableTabGroupAnimations: boolean;
  /** Confirm before bulk operations (multi-select actions) */
  confirmBulkOperations: boolean;
  /** Confirm before importing connections */
  confirmImport: boolean;

  // ─── Drag & Drop ────────────────────────────────────────────
  /** Enable drag-and-drop file transfer to terminals */
  enableFileDragDropToTerminal: boolean;
  /** Enable drag-and-drop file transfer to RDP sessions */
  enableFileDragDropToRdp: boolean;
  /** Drag start sensitivity in pixels */
  dragSensitivityPx: number;
  /** Show drop preview overlay when dragging connections */
  showDropPreview: boolean;

  // ─── Scroll & Input ─────────────────────────────────────────
  /** Scroll speed multiplier for terminal (1.0 = default) */
  terminalScrollSpeed: number;
  /** Enable smooth scrolling in terminal */
  terminalSmoothScroll: boolean;
  /** Right-click action in connection tree: 'contextMenu' or 'quickConnect' */
  treeRightClickAction: "contextMenu" | "quickConnect";
  /** Mouse-back button action: 'none', 'previousTab', 'disconnect' */
  mouseBackAction: "none" | "previousTab" | "disconnect";
  /** Mouse-forward button action: 'none', 'nextTab', 'reconnect' */
  mouseForwardAction: "none" | "nextTab" | "reconnect";

  // Animation Settings
  animationsEnabled: boolean;
  animationDuration: number; // milliseconds
  reduceMotion: boolean;

  // Theme Effects
  backgroundGlowEnabled: boolean;
  backgroundGlowFollowsColorScheme: boolean;
  backgroundGlowColor: string;
  backgroundGlowOpacity: number;
  backgroundGlowRadius: number;
  backgroundGlowBlur: number;

  // Window Effects
  windowTransparencyEnabled: boolean;
  windowTransparencyOpacity: number;
  showTransparencyToggle: boolean;

  // Loading Element — see src/components/ui/display/loadingElement/types.ts
  loadingElement: LoadingElementSettings;

  // Secondary Bar Toggles
  showQuickConnectIcon: boolean;
  showCollectionSwitcherIcon: boolean;
  showImportExportIcon: boolean;
  showSettingsIcon: boolean;
  showTrustCenterIcon: boolean;
  showCredentialVaultIcon: boolean;
  showHardwareKeysIcon: boolean;
  showIconExplorerIcon: boolean;
  showPerformanceMonitorIcon: boolean;
  showDevtoolsIcon: boolean;
  showDebugPanelIcon: boolean;
  showSecurityIcon: boolean;
  showProxyMenuIcon: boolean;
  showInternalProxyIcon: boolean;
  showShortcutManagerIcon: boolean;
  showWolIcon: boolean;
  showNetworkScannerIcon: boolean;
  showNetworkToolkitIcon: boolean;
  showBulkSSHIcon: boolean;
  showServerStatsIcon: boolean;
  showMcpServerIcon: boolean;
  showScriptManagerIcon: boolean;
  showMacroManagerIcon: boolean;
  showDocumentsIcon: boolean;
  showSyncBackupStatusIcon: boolean; // Legacy combined icon
  showBackupStatusIcon: boolean; // Separate backup icon
  showCloudSyncStatusIcon: boolean; // Separate cloud sync icon
  showErrorLogBar: boolean;
  showRdpSessionsIcon: boolean;

  // Recording & Macros
  recording: RecordingConfig;
  rdpRecording: RDPRecordingConfig;
  webRecording: WebRecordingConfig;
  macros: MacroConfig;
  sessionQuickActions: import("../connection/sessionQuickActions").SessionQuickActionsSettings;
  websiteDarkMode?: import("../connection/websiteDarkMode").WebsiteDarkModeSettings;
  /** Show Recording Manager icon in secondary bar */
  showRecordingManagerIcon: boolean;

  // Auto Lock
  autoLock: AutoLockConfig;

  // Performance Settings
  maxConcurrentConnections: number;
  connectionAdmissionMode?: "automatic" | "fixed";
  connectionTimeout: number;
  retryAttempts: number;
  retryDelay: number;
  enablePerformanceTracking: boolean;
  performancePollIntervalMs: number;
  performanceLatencyTarget: string;

  // Security Settings
  encryptionAlgorithm:
    | "AES-256-GCM"
    | "AES-256-CBC"
    | "ChaCha20-Poly1305"
    | "AES-256-GCM-SIV"
    | "Salsa20"
    | "XSalsa20-Poly1305"
    | "Threefish-256"
    | "Threefish-512"
    | "Threefish-1024"
    | "Serpent-256-GCM"
    | "Serpent-256-CBC"
    | "Twofish-256-GCM"
    | "Twofish-256-CBC";
  blockCipherMode: "GCM" | "CBC" | "CTR" | "OFB" | "CFB" | "GCM-SIV" | "SIV";
  keyDerivationIterations: number;
  autoBenchmarkIterations: boolean;
  benchmarkTimeSeconds: number;

  // TOTP Settings
  totpEnabled: boolean;
  totpIssuer: string;
  totpDigits: number;
  totpPeriod: number;
  totpAlgorithm: "sha1" | "sha256" | "sha512";

  // Proxy Settings
  globalProxy?: ProxyConfig;

  /**
   * Saved global-proxy configurations the user can apply on demand.
   * Defaults to an empty list; the UI seeds entries via the
   * Proxy → Presets subsection.
   */
  globalProxyPresets?: ProxyPreset[];

  // OpenVPN Settings
  openvpn?: OpenVPNConfig;

  // VPN Settings
  vpnSettings?: {
    openvpnBinaryPath?: string;
    wireguardBinaryPath?: string;
    autoConnectOnStartup?: string[];
    statusPollingIntervalMs?: number;
    defaultVpnType?: "openvpn" | "wireguard" | "tailscale" | "zerotier";
    dnsHandling?: "vpn-dns" | "system-dns" | "both";
  };

  // Tab Settings
  tabGrouping: "none" | "protocol" | "status" | "hostname" | "colorTag";
  hostnameOverride: boolean;
  defaultTabLayout:
    | "tabs"
    | "sideBySide"
    | "mosaic"
    | "miniMosaic"
    | "splitVertical"
    | "splitHorizontal"
    | "grid2"
    | "grid4"
    | "grid6"
    | "customGrid";
  /** Persisted tiling state — restored at app start. The positions
   *  are *derived* from sessions × mode at runtime, so we only keep
   *  the mode + custom-grid dimensions. */
  tabLayoutState?: {
    mode:
      | "tabs"
      | "sideBySide"
      | "mosaic"
      | "miniMosaic"
      | "splitVertical"
      | "splitHorizontal"
      | "grid2"
      | "grid4"
      | "grid6"
      | "customGrid";
    customCols?: number;
    customRows?: number;
  };
  enableTabDetachment: boolean;
  enableTabResize: boolean;
  enableZoom: boolean;
  enableTabReorder: boolean;
  enableConnectionReorder: boolean;

  // Color Tags
  colorTags: {
    [key: string]: {
      name: string;
      color: string;
      global: boolean;
    };
  };

  // Tab Tint Colors
  /** Default tab tint color applied to all tabs unless overridden per-connection/folder */
  defaultTabColor?: string;
  /** Preset palette for quick tab color assignment */
  tabColorPresets: string[];

  // Status Checking
  enableStatusChecking: boolean;
  statusCheckInterval: number;
  statusCheckMethod: StatusCheckMethod;

  // Layout Persistence
  persistWindowSize: boolean;
  persistWindowPosition: boolean;
  persistSidebarWidth: boolean;
  persistSidebarPosition: boolean;
  persistSidebarCollapsed: boolean;
  /** Include current-database document metadata in the connection tree. */
  showDocumentsInConnectionTree: boolean;
  /** Search ordinary document text; structured secrets and private fields are excluded. */
  searchDocumentContents: boolean;
  windowSize?: { width: number; height: number };
  windowPosition?: { x: number; y: number };
  sidebarWidth?: number;
  sidebarPosition?: "left" | "right";
  sidebarCollapsed?: boolean;

  // Window Repatriation (bring window back to visible screen area)
  autoRepatriateWindow: boolean;

  // Network Discovery
  networkDiscovery: NetworkDiscoveryConfig;

  // REST API / Internal Server
  restApi: {
    enabled: boolean;
    port: number;
    useRandomPort: boolean;
    authentication: boolean;
    corsEnabled: boolean;
    rateLimiting: boolean;
    startOnLaunch: boolean;
    allowRemoteConnections: boolean;
    sslEnabled: boolean;
    sslMode: "manual" | "self-signed" | "letsencrypt";
    sslCertPath?: string;
    sslKeyPath?: string;
    sslDomain?: string;
    sslEmail?: string;
    maxRequestsPerMinute: number;
    maxThreads: number;
    requestTimeout: number;
    /**
     * Kebab-case capability IDs (see `get_api_capabilities`) that are
     * disabled — incoming requests targeting any of these capabilities
     * return `403 capability_disabled`. Empty array (or undefined) means
     * every capability is enabled, including capabilities shipped in
     * future versions. Mandatory capabilities (`health`, `auth`) cannot
     * be disabled and are silently ignored if present in this list.
     */
    disabledCapabilities?: string[];
  };

  // MCP Server / Model Context Protocol
  mcpServer: McpServerConfig;
  automationActivity: AutomationActivitySettings;

  // Wake on LAN
  wolEnabled: boolean;
  wolPort: number;
  wolBroadcastAddress: string;

  // Logging
  enableActionLog: boolean;
  logLevel: "debug" | "info" | "warn" | "error";
  maxLogEntries: number;

  // Export Settings
  exportEncryption: boolean;
  exportPassword?: string;
  exportSecurity: ExportSecuritySettings;
  passwordPolicy?: PasswordPolicy;
  nasFileViewers?: NasFileViewerSettings;

  // SSH Terminal Settings
  sshTerminal: SSHTerminalConfig;

  // SSH Connection Settings (protocol-level)
  sshConnection: SSHConnectionConfig;

  // Backup Settings
  backup: BackupConfig;

  // Cloud Sync Settings
  cloudSync: CloudSyncConfig;

  // Trust & Verification
  /** Root trust policy inherited by category policies when they are set to `inherit`. */
  trustPolicy: TrustPolicy;
  /** Default HTTPS certificate trust policy; `inherit` defers to `trustPolicy`. */
  httpsTrustPolicy: InheritableTrustPolicy;
  /** HTTPS-only trusted-CA preference; explicit restrictive trust policies still win. */
  httpsCaTrustMode: "system" | "review";
  /** Default non-HTTPS/RDP certificate trust policy; `inherit` defers to `trustPolicy`. */
  certificateTrustPolicy: InheritableTrustPolicy;
  /** @deprecated Use `httpsTrustPolicy` for HTTPS certificates; retained for persisted compatibility. */
  tlsTrustPolicy: TrustPolicy;
  /** Default SSH host key trust policy; `inherit` defers to `trustPolicy`. */
  sshTrustPolicy: InheritableTrustPolicy;
  /**
   * Default RDP server certificate trust policy.
   * RDP servers are commonly self-signed (lab/intranet hosts), so this is
   * separated from `httpsTrustPolicy` (which targets HTTPS servers
   * with public CAs) to let users pick a more permissive default for RDP
   * without weakening their browser-style TLS trust.
   * `inherit` defers to `trustPolicy`.
   */
  rdpTrustPolicy: InheritableTrustPolicy;
  /** Show certificate / host-key info in the URL bar / terminal toolbar */
  showTrustIdentityInfo: boolean;
  /** Warn on TLS certificate expiry within N days (0 = disabled) */
  certExpiryWarningDays: number;

  // ─── Settings Dialog Behavior ────────────────────────────────────
  settingsDialog: SettingsDialogConfig;

  // ── Web Browser / HTTP proxy settings ──
  webBrowser?: import("./webBrowser").WebBrowserSettingsConfig;
  browserSettingsReconnect?: "ask" | "automatic" | "manual";
  internalProxy?: import("./webBrowser").InternalProxySettings;
  /** In-memory diagnostic requests retained; zero disables and clears this log only. */
  proxyRequestLogLimit: number;

  /** Enable automatic proxy keepalive health checks */
  proxyKeepaliveEnabled: boolean;
  /** Proxy health-check polling interval in seconds */
  proxyKeepaliveIntervalSeconds: number;
  /** Automatically restart a dead proxy without user intervention */
  proxyAutoRestart: boolean;
  /** Maximum consecutive auto-restart attempts before stopping (0 = unlimited) */
  proxyMaxAutoRestarts: number;

  /** Ask for confirmation before deleting all bookmarks */
  confirmDeleteAllBookmarks: boolean;

  /** Enable Windows Remote Management tools globally */
  enableWinrmTools: boolean;

  // ─── CredSSP Remediation Defaults ──────────────────────────────
  /**
   * Global default CredSSP / NLA security policy applied to new connections
   * and connections that don't override these per-connection.
   */
  credsspDefaults: CredsspDefaultsConfig;

  // ─── Password Reveal ──────────────────────────────────────────
  /**
   * Controls the show/hide password eye icon on all password fields.
   */
  passwordReveal: PasswordRevealConfig;

  /** Global-only opt-in for HTTP(S) links in SSH terminals; default false. */
  allowSshExternalLinks: boolean;

  // ─── WinRM Global Defaults ─────────────────────────────────────
  /**
   * Global default WinRM/WMI configuration applied to new connections.
   * Per-connection winrmSettings override these.
   */
  winrmDefaults: WinrmGlobalDefaultsConfig;

  // ─── RDP Global Defaults ──────────────────────────────────────
  /**
   * Global default RDP configuration applied to new connections.
   * Per-connection settings override these.
   */
  rdpDefaults: RdpGlobalDefaultsConfig;

  // ─── RDP Session Panel Settings ─────────────────────────────
  /** Display mode for the RDP session manager: 'panel' (right sidebar) or 'popup' (modal overlay) */
  rdpSessionDisplayMode: "panel" | "popup";
  /** Whether to show live thumbnails in the RDP session list */
  rdpSessionThumbnailsEnabled: boolean;
  /**
   * When to capture thumbnails:
   * - 'realtime': Periodically update while session is active (every 5s)
   * - 'on-blur': Capture when the session tab loses focus / is switched away
   * - 'on-detach': Capture only when the viewer is detached
   * - 'manual': Only capture when the user explicitly requests
   */
  rdpSessionThumbnailPolicy: "realtime" | "on-blur" | "on-detach" | "manual";
  /** Thumbnail refresh interval in seconds (only for 'realtime' policy) */
  rdpSessionThumbnailInterval: number;
  /** What happens when an RDP tab is closed: 'disconnect' fully ends the session, 'detach' keeps it running in background */
  rdpSessionClosePolicy: "disconnect" | "detach" | "ask";
  /** Maximum number of RDP session history entries to retain */
  rdpSessionHistoryMax: number;

  // ─── Tool Display Modes ─────────────────────────────────────
  /** How each tool/manager opens: 'popup' (modal overlay) or 'tab' (connection tab) */
  toolDisplayModes: ToolDisplayModes;

  // ─── Diagnostics ─────────────────────────────────────────────
  diagnostics: DiagnosticsConfig;

  // ─── Memory Watchdog ───────────────────────────────────────
  memoryWatchdog: MemoryWatchdogSettings;

  // ─── Backend / Tauri Runtime Settings ────────────────────────
  backendConfig: BackendConfig;
}

/** Global default CredSSP remediation configuration */
export interface CredsspDefaultsConfig {
  /** Encryption Oracle Remediation policy */
  oracleRemediation: "force-updated" | "mitigated" | "vulnerable";
  /** Allow HYBRID_EX protocol (Early User Auth Result) */
  allowHybridEx: boolean;
  /** Allow fallback from NLA to TLS when NLA negotiation fails */
  nlaFallbackToTls: boolean;
  /** Minimum TLS version for RDP connections */
  tlsMinVersion: "1.0" | "1.1" | "1.2" | "1.3";
  /** Enable NTLM authentication */
  ntlmEnabled: boolean;
  /** Enable Kerberos authentication */
  kerberosEnabled: boolean;
  /** Enable PKU2U authentication */
  pku2uEnabled: boolean;
  /** Restricted Admin mode (no credential delegation) */
  restrictedAdmin: boolean;
  /** Remote Credential Guard */
  remoteCredentialGuard: boolean;
  /** Enforce server public key validation during CredSSP */
  enforceServerPublicKeyValidation: boolean;
  /** CredSSP TSRequest version to advertise */
  credsspVersion: 2 | 3 | 6;
  /** Custom SSPI package list override (e.g. "!kerberos,!pku2u") */
  sspiPackageList: string;
  /** Default NLA mode for new connections */
  nlaMode: "required" | "preferred" | "disabled";
  /** Default server cert validation mode */
  serverCertValidation: "validate" | "warn" | "ignore";
}

/** Password reveal (show/hide eye icon) configuration */
export interface PasswordRevealConfig {
  /** Whether the eye icon is shown on password fields at all */
  enabled: boolean;
  /** Interaction mode: 'toggle' = click to toggle, 'hold' = hold to reveal */
  mode: "toggle" | "hold";
  /** Auto-hide password after this many seconds (0 = never auto-hide) */
  autoHideSeconds: number;
  /** Show passwords by default when a password field is rendered */
  showByDefault: boolean;
  /** Whether to mask the password icon itself when hidden */
  maskIcon: boolean;
  /**
   * Custom mask character when the password is hidden.
   * Empty string = use browser default (disc/bullet).
   * Examples: '*', '●', '•', '█'
   */
  maskCharacter: string;
  /**
   * Prevent revealing previously saved passwords.
   * When true, the eye icon is disabled on fields that already have a
   * stored value — the user can only replace, not view.
   */
  lockSavedPasswords: boolean;
}

/** Global default WinRM/WMI configuration applied to new connections */
export interface WinrmGlobalDefaultsConfig {
  // ─── Ports ────────────────────────────────────────────────────
  /** Default WinRM HTTP port */
  httpPort: number;
  /** Default WinRM HTTPS port */
  httpsPort: number;

  // ─── Protocol & Security ──────────────────────────────────────
  /** Prefer HTTPS over HTTP by default */
  preferSsl: boolean;
  /** Default authentication method */
  authMethod: "basic" | "negotiate" | "ntlm" | "kerberos" | "credssp";
  /** Skip CA certificate validation for HTTPS by default */
  skipCaCheck: boolean;
  /** Skip CN / hostname verification for HTTPS by default */
  skipCnCheck: boolean;

  // ─── Fallback Behavior ────────────────────────────────────────
  /** Automatically try the other protocol if the preferred one fails */
  autoFallback: boolean;

  // ─── WMI ──────────────────────────────────────────────────────
  /** Default WMI namespace */
  namespace: string;
  /** Default operation timeout in seconds */
  timeoutSec: number;
}

/** Global default RDP configuration applied to new connections */
export interface RdpGlobalDefaultsConfig {
  // ─── Security defaults ─────────────────────────────────────
  /** Master CredSSP toggle: enable/disable CredSSP globally */
  useCredSsp: boolean;
  /** Enable TLS for RDP connections */
  enableTls: boolean;
  /** Enable NLA (Network Level Authentication) */
  enableNla: boolean;
  /** Auto logon (send credentials in INFO packet) */
  autoLogon: boolean;
  /** Encryption Oracle Remediation policy */
  credsspOracleRemediation: "force-updated" | "mitigated" | "vulnerable";
  /** Allow HYBRID_EX protocol (Early User Auth Result) */
  allowHybridEx: boolean;
  /** Allow fallback from NLA to TLS when NLA negotiation fails */
  nlaFallbackToTls: boolean;
  /** Minimum TLS version for RDP connections */
  tlsMinVersion: "1.0" | "1.1" | "1.2" | "1.3";
  /** Enable NTLM authentication */
  ntlmEnabled: boolean;
  /** Enable Kerberos authentication */
  kerberosEnabled: boolean;
  /** Enable PKU2U authentication */
  pku2uEnabled: boolean;
  /** Restricted Admin mode (no credential delegation) */
  restrictedAdmin: boolean;
  /** Remote Credential Guard */
  remoteCredentialGuard: boolean;
  /** Enforce server public key validation during CredSSP */
  enforceServerPublicKeyValidation: boolean;
  /** CredSSP TSRequest version to advertise */
  credsspVersion: number;
  /** Server certificate validation mode */
  serverCertValidation: "validate" | "warn" | "ignore";
  /** Enable server-side pointer rendering */
  enableServerPointer: boolean;
  /** Use software rendering for pointer/cursor */
  pointerSoftwareRendering: boolean;
  /** Custom SSPI package list override (e.g. "!kerberos,!pku2u") */
  sspiPackageList: string;

  // ─── Gateway defaults ──────────────────────────────────────
  /** Enable RDP Gateway by default */
  gatewayEnabled: boolean;
  /** Default gateway hostname */
  gatewayHostname: string;
  /** Default gateway port */
  gatewayPort: number;
  /** Default gateway auth method */
  gatewayAuthMethod: "ntlm" | "basic" | "digest" | "negotiate" | "smartcard";
  /** Default gateway transport */
  gatewayTransportMode: "auto" | "http" | "udp";
  /** Bypass gateway for local addresses */
  gatewayBypassLocal: boolean;

  // ─── Hyper-V defaults ──────────────────────────────────────
  /** Default to Hyper-V Enhanced Session Mode */
  enhancedSessionMode: boolean;

  // ─── Negotiation defaults ──────────────────────────────────
  /** Enable auto-detect negotiation by default */
  autoDetect: boolean;
  /** Default negotiation strategy */
  negotiationStrategy:
    "auto" | "nla-first" | "tls-first" | "nla-only" | "tls-only" | "plain-only";
  /** Max auto-detect retries */
  maxRetries: number;
  /** Delay between retries in ms */
  retryDelayMs: number;

  // ─── Display defaults ──────────────────────────────────────
  /** Default resolution width */
  defaultWidth: number;
  /** Default resolution height */
  defaultHeight: number;
  /** Default color depth */
  defaultColorDepth: 16 | 24 | 32;
  /** Default smart sizing */
  smartSizing: boolean;

  // ─── TCP / Socket defaults ─────────────────────────────────
  /** TCP connect timeout in seconds */
  tcpConnectTimeoutSecs: number;
  /** Enable TCP_NODELAY (disable Nagle) */
  tcpNodelay: boolean;
  /** Enable TCP keep-alive */
  tcpKeepAlive: boolean;
  /** TCP keep-alive interval in seconds */
  tcpKeepAliveIntervalSecs: number;
  /** Socket receive buffer size in bytes */
  tcpRecvBufferSize: number;
  /** Socket send buffer size in bytes */
  tcpSendBufferSize: number;

  // ─── Display extras ──────────────────────────────────────
  /** Resize remote desktop to match the local window */
  resizeToWindow: boolean;
  /** Desktop scale factor (100-500%) */
  desktopScaleFactor: number;
  /** Enable lossy bitmap compression (reduces bandwidth) */
  lossyCompression: boolean;

  // ─── Audio defaults ──────────────────────────────────────
  /** Default audio playback mode */
  audioPlaybackMode: "local" | "remote" | "disabled";
  /** Default audio recording mode */
  audioRecordingMode: "enabled" | "disabled";
  /** Default audio quality */
  audioQuality: "dynamic" | "medium" | "high";

  // ─── Input defaults ──────────────────────────────────────
  /** Default mouse input mode */
  mouseMode: "relative" | "absolute";
  /** Enable Unicode keyboard input by default */
  enableUnicodeInput: boolean;
  /** Auto-detect keyboard layout on connect */
  autoDetectKeyboardLayout: boolean;
  /** Input priority mode: 'realtime' sends immediately, 'batched' groups inputs */
  inputPriority: "realtime" | "batched";
  /** Batch interval in ms when inputPriority is 'batched' */
  batchIntervalMs: number;
  /** Keyboard layout code (e.g. 0x0409 for US English) */
  keyboardLayout: number;
  /** Keyboard type identifier */
  keyboardType: string;
  /** Number of function keys on the keyboard */
  keyboardFunctionKeys: number;

  // ─── Scroll / Mouse Wheel defaults ────────────────────────
  /** Scroll speed multiplier (0.1 – 5.0, default 1.0) */
  scrollSpeed: number;
  /** Enable smooth scrolling (accumulate fractional deltas) */
  smoothScroll: boolean;

  // ─── Cursor defaults ─────────────────────────────────────
  /** Local cursor mode: 'local' = always show, 'remote' = hide when
   *  server takes control, 'dot' = small dot overlay */
  localCursor: "local" | "remote" | "dot";

  // ─── Device redirection defaults ─────────────────────────
  /** Enable clipboard redirection by default */
  clipboardRedirection: boolean;
  /** Default clipboard transfer direction */
  clipboardDirection: ClipboardDirection;
  /** Enable printer redirection by default */
  printerRedirection: boolean;
  /** Default redirected-printer delivery mode */
  printerOutputMode: RdpPrinterOutputMode;
  /** Enable serial/COM port redirection by default */
  portRedirection: boolean;
  /** Enable smart card redirection by default */
  smartCardRedirection: boolean;
  /** Enable WebAuthn/FIDO redirection by default */
  webAuthnRedirection: boolean;
  /** Enable video capture redirection by default */
  videoCaptureRedirection: boolean;
  /** Enable USB device redirection by default */
  usbRedirection: boolean;
  /** Enable audio input (microphone) redirection by default */
  audioInputRedirection: boolean;
  /** Enable drive/folder redirection by default */
  driveRedirection: boolean;
  /** Default drive mappings for new RDP connections */
  driveRedirections?: {
    name: string;
    path: string;
    readOnly?: boolean;
    enabled?: boolean;
  }[];

  // ─── Performance / Visual Experience defaults ─────────────
  /** Default connection speed preset */
  connectionSpeed:
    | "modem"
    | "broadband-low"
    | "broadband-high"
    | "wan"
    | "lan"
    | "auto-detect";
  /** Disable desktop wallpaper */
  disableWallpaper: boolean;
  /** Disable full-window drag */
  disableFullWindowDrag: boolean;
  /** Disable menu/window animations */
  disableMenuAnimations: boolean;
  /** Disable visual themes */
  disableTheming: boolean;
  /** Disable cursor shadow */
  disableCursorShadow: boolean;
  /** Disable cursor blinking/settings */
  disableCursorSettings: boolean;
  /** Enable ClearType font smoothing */
  enableFontSmoothing: boolean;
  /** Enable desktop composition (Aero) */
  enableDesktopComposition: boolean;
  /** Enable persistent bitmap caching */
  persistentBitmapCaching: boolean;

  // ─── Performance / Frame Delivery defaults ─────────────────
  /** Explicit opt-in; old saved numeric FPS values do not enable a cap. */
  frameRateLimitEnabled?: boolean;
  /** Optional maximum FPS; effective runtime value is 0 unless the limit is enabled. */
  targetFps: number;
  /** Frame batching: accumulate dirty regions and emit combined updates */
  frameBatching: boolean;
  /** Legacy saved preference, accepted for compatibility but no longer delays delivery. */
  frameBatchIntervalMs: number;
  /** Full-frame sync interval (emit complete framebuffer every N frames) */
  fullFrameSyncInterval: number;
  /** Read timeout in ms for the PDU read loop */
  readTimeoutMs: number;

  // ─── Advanced defaults ─────────────────────────────────────
  /** Action when closing an RDP session: disconnect, detach, ask, or use global policy */
  sessionClosePolicy: "disconnect" | "detach" | "ask" | "global";
  /** Client name advertised during RDP negotiation (empty = auto) */
  clientName: string;
  /** Client build number advertised during RDP negotiation (0 = auto) */
  clientBuild: number;
  /** Maximum consecutive PDU errors before disconnecting */
  maxConsecutiveErrors: number;
  /** Interval in seconds for connection statistics reporting */
  statsIntervalSecs: number;

  // ─── Bitmap Codec defaults ─────────────────────────────────
  /** Enable bitmap codec negotiation (when false, only raw/RLE bitmaps) */
  codecsEnabled: boolean;
  /** Enable RemoteFX (RFX) codec */
  remoteFxEnabled: boolean;
  /** RemoteFX entropy algorithm */
  remoteFxEntropy: "rlgr1" | "rlgr3";
  /** Enable RDPGFX (H.264 hardware decode) via Dynamic Virtual Channel */
  gfxEnabled: boolean;
  /** H.264 decoder preference */
  h264Decoder: "auto" | "media-foundation" | "openh264";
  /** Send raw H.264 NAL units to frontend for WebCodecs decode (skip backend decode) */
  nalPassthrough: boolean;

  // ─── Server-side Compositor default ────────────────────────
  /**
   * Default server-side compositor for RDP frame accumulation.
   * - `webview` — no compositor, direct per-region streaming
   * - `softbuffer` — CPU shadow buffer compositor
   * - `wgpu` — compatibility alias for the CPU compositor
   * - `auto` — direct streaming without an additional CPU shadow buffer
   */
  renderBackend: "auto" | "softbuffer" | "wgpu" | "webview";

  // ─── Client-side Renderer default ──────────────────────────
  /**
   * Default frontend canvas renderer for painting received frames.
   * - `auto` — best available (WebGPU → WebGL → Canvas 2D)
   * - `canvas2d` — Canvas 2D putImageData (baseline)
   * - `webgl` — WebGL texSubImage2D (GPU texture upload)
   * - `webgpu` — WebGPU writeTexture (latest GPU API)
   * - `offscreen-worker` — OffscreenCanvas in a Worker
   * - `webcodecs-worker` — WebCodecs H.264 GPU decode in a Worker
   * - `webcodecs-cpu` — WebCodecs H.264 software decode in a Worker
   */
  frontendRenderer:
    | "auto"
    | "canvas2d"
    | "webgl"
    | "webgpu"
    | "offscreen-worker"
    | "webcodecs-worker"
    | "webcodecs-cpu";

  /** Frame scheduling mode: vsync (~16ms), low-latency (~1ms), or adaptive */
  frameScheduling: "vsync" | "low-latency" | "adaptive";
  /** Enable triple buffering (ping-pong textures) in WebGL renderer */
  tripleBuffering: boolean;

  // ─── Reconnection defaults ─────────────────────────────────
  /** Base delay in seconds between reconnection attempts */
  reconnectBaseDelaySecs: number;
  /** Maximum delay in seconds between reconnection attempts */
  reconnectMaxDelaySecs: number;
  /** Automatically reconnect on network loss */
  reconnectOnNetworkLoss: boolean;
}

export interface ProxyConfig {
  type:
    | "http"
    | "https"
    | "socks4"
    | "socks5"
    | "ssh"
    | "dns-tunnel"
    | "icmp-tunnel"
    | "websocket"
    | "quic"
    | "tcp-over-dns"
    | "http-connect"
    | "shadowsocks";
  host: string;
  port: number;
  username?: string;
  password?: string;
  enabled: boolean;

  // SSH-specific options
  sshConnectionId?: string;
  sshConnectionDatabaseId?: string;
  sshAuthMethod?: "password" | "key";
  sshKeyFile?: string;
  sshKeyPassphrase?: string;
  sshHostKeyVerification?: boolean;
  sshKnownHostsFile?: string;

  // Advanced tunneling options
  tunnelDomain?: string; // For DNS tunneling
  tunnelKey?: string; // Encryption key for tunneling
  tunnelMethod?: "direct" | "fragmented" | "obfuscated"; // Tunneling method
  customHeaders?: Record<string, string>; // For HTTP-based tunneling
  websocketPath?: string; // For WebSocket tunneling
  quicCertFile?: string; // For QUIC tunneling
  shadowsocksMethod?: string; // Shadowsocks encryption method
  shadowsocksPlugin?: string; // Shadowsocks plugin
}

/**
 * A reusable global-proxy configuration the user can save once and
 * apply to `globalProxy` on demand. Holds everything `ProxyConfig`
 * carries except `enabled` — switching the proxy on/off is a
 * separate concern from picking which preset is active.
 */
export interface ProxyPreset {
  /** Stable identifier referenced by the UI list and persistence. */
  id: string;
  /** Human label shown in the presets list. */
  name: string;
  /** Frozen proxy configuration. `enabled` is omitted on purpose. */
  config: Omit<ProxyConfig, "enabled">;
}

/** Mint a stable id for a new `ProxyPreset`. */
export function generateProxyPresetId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `proxy-preset-${crypto.randomUUID()}`;
  }
  return `proxy-preset-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`;
}

export interface SecurityConfig {
  encryptionAlgorithm: string;
  blockCipherMode: string;
  keyDerivationIterations: number;
  enableSSHTunneling: boolean;
  sshTunnelConnection?: string;
}

export interface PerformanceMetrics {
  connectionTime: number | null;
  dataTransferred: number | null;
  latency: number | null;
  throughput: number | null;
  cpuUsage: number | null;
  /** Used JavaScript heap as a percentage of the browser's allocated heap. */
  memoryUsage: number | null;
  source?: "browser-measured" | "connection-timing" | "legacy-unverified";
  packetLoss?: number;
  jitter?: number;
  timestamp: number;
}

export interface ActionLogEntry {
  id: string;
  timestamp: string;
  level: "debug" | "info" | "warn" | "error";
  action: string;
  connectionId?: string;
  connectionName?: string;
  details: string;
  duration?: number;
}

export interface CustomScript {
  id: string;
  name: string;
  type: "javascript" | "typescript";
  content: string;
  trigger: "onConnect" | "onDisconnect" | "manual";
  protocol?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type DiscoveryProbeMethod =
  "icmp" | "icmp4" | "icmp6" | "icmp-native" | "arp" | "tcp" | "udp";
export type DiscoveryPingMethod =
  "none" | DiscoveryProbeMethod | "adaptive" | "combined";

export interface NetworkDiscoveryConfig {
  enabled: boolean;
  /** Opt in to bounded HTTP identification on selected web ports. */
  identifyServices?: boolean;
  pingMethod?: DiscoveryPingMethod;
  /** Enable reachability probes independently of service scanning. */
  hostDiscoveryEnabled?: boolean;
  /** Probe selected service ports; false allows a host-only sweep. */
  serviceScanEnabled?: boolean;
  /** Opt in to stopping admission at utilization targets; otherwise back off and progress. */
  pauseOnHighLoad?: boolean;
  /** Selected methods for adaptive/combined discovery; defaults to ARP, ICMP, TCP. */
  pingMethods?: DiscoveryProbeMethod[];
  /** Shared host-discovery time budget in milliseconds. */
  pingTimeout?: number;
  pingPort?: number;
  pingUdpPort?: number;
  scanUnresponsiveHosts?: boolean;
  adaptiveConcurrency?: boolean;
  /** Run bounded probe batches in Rust to reduce per-port IPC overhead. */
  nativeBatchProbes?: boolean;
  /** Global hard ceiling, 1..1024; also bounded by maxPortConcurrent. */
  absoluteMaxProbes?: number;
  maxCpuPercent?: number;
  maxNetworkUtilizationPercent?: number;
  workerLaunchIntervalMs?: number;
  probeLaunchIntervalMs?: number;
  resolveHostnames?: boolean;
  ipRange: string;
  portRanges: string[];
  protocols: string[];
  timeout: number;
  /** Maximum concurrent host workers, 1..512 in native mode. */
  maxConcurrent: number;
  /** Global probe ceiling across all hosts, 1..1024 in native mode. */
  maxPortConcurrent: number;
  customPorts: Record<string, number[]>;
  probeStrategies: Record<string, ("websocket" | "http" | "rfb")[]>;
  cacheTTL: number;
  hostnameTtl: number;
  macTtl: number;
}

export interface TOTPConfig {
  /** Stable connection-local reference; assigned explicitly for legacy entries. */
  id?: string;
  secret: string;
  issuer: string;
  account: string;
  digits: number;
  period: number;
  algorithm: "sha1" | "sha256" | "sha512";
  backupCodes?: string[];
  createdAt?: string;
}

export interface BackendConfig {
  logLevel: "trace" | "debug" | "info" | "warn" | "error";
  maxConcurrentRdpSessions: number;
  rdpServerRenderer: "auto" | "softbuffer" | "wgpu" | "webview";
  rdpCodecPreference: "auto" | "remotefx" | "gfx" | "h264" | "bitmap";
  tcpDefaultBufferSize: number;
  tcpKeepAliveSeconds: number;
  connectionTimeoutSeconds: number;
  tempFileCleanupEnabled: boolean;
  tempFileCleanupIntervalMinutes: number;
  cacheSizeMb: number;
  allowedCipherSuites: string[];
}

export interface DiagnosticsConfig {
  // Network
  pingCount: number;
  pingTimeoutSecs: number;
  pingIntervalMs: number;
  tracerouteMaxHops: number;
  tracerouteTimeoutSecs: number;
  portCheckTimeoutSecs: number;

  // Advanced
  tcpTimingTimeoutSecs: number;
  mtuCheckEnabled: boolean;
  icmpBlockadeEnabled: boolean;
  serviceFingerprintEnabled: boolean;
  asymmetricRoutingEnabled: boolean;
  asymmetricRoutingSamples: number;

  // TLS
  tlsCheckEnabled: boolean;

  // Extended
  ipGeoEnabled: boolean;
  udpProbeEnabled: boolean;
  udpProbeTimeoutMs: number;
  leakageDetectionEnabled: boolean;

  // Protocol
  protocolDiagEnabled: boolean;
  protocolDiagTimeoutSecs: number;

  // Auto-run
  autoRunOnOpen: boolean;

  // Display
  showDetailedResults: boolean;
  expandFailedSteps: boolean;
}

export const defaultDiagnosticsConfig: DiagnosticsConfig = {
  // Network
  pingCount: 10,
  pingTimeoutSecs: 5,
  pingIntervalMs: 500,
  tracerouteMaxHops: 30,
  tracerouteTimeoutSecs: 3,
  portCheckTimeoutSecs: 5,

  // Advanced
  tcpTimingTimeoutSecs: 10,
  mtuCheckEnabled: true,
  icmpBlockadeEnabled: true,
  serviceFingerprintEnabled: true,
  asymmetricRoutingEnabled: true,
  asymmetricRoutingSamples: 5,

  // TLS
  tlsCheckEnabled: true,

  // Extended
  ipGeoEnabled: true,
  udpProbeEnabled: true,
  udpProbeTimeoutMs: 3000,
  leakageDetectionEnabled: true,

  // Protocol
  protocolDiagEnabled: true,
  protocolDiagTimeoutSecs: 15,

  // Auto-run
  autoRunOnOpen: true,

  // Display
  showDetailedResults: true,
  expandFailedSteps: true,
};

// ─── Memory Watchdog ──────────────────────────────────────────

export interface MemoryWatchdogSettings {
  /** Enable the memory watchdog (default: true) */
  enabled: boolean;
  /** Polling interval in milliseconds */
  intervalMs: number;
  /** JS heap warning threshold in MB — logs a console warning */
  heapWarningMb: number;
  /** JS heap critical threshold in MB for diagnostics */
  heapCriticalMb: number;
  /** JS heap threshold in MB for the highest diagnostic pressure level */
  heapKillMb: number;
  /** System RAM warning threshold as percentage (0–100) */
  systemWarningPct: number;
  /** System RAM threshold as a percentage for the highest diagnostic pressure level */
  systemKillPct: number;
  /** Override thresholds for detached windows */
  detached: {
    heapWarningMb: number;
    heapCriticalMb: number;
    heapKillMb: number;
  };
}

export const defaultMemoryWatchdogSettings: MemoryWatchdogSettings = {
  enabled: true,
  intervalMs: 5000,
  heapWarningMb: 512,
  heapCriticalMb: 1024,
  heapKillMb: 1800,
  systemWarningPct: 85,
  systemKillPct: 95,
  detached: {
    heapWarningMb: 300,
    heapCriticalMb: 600,
    heapKillMb: 1200,
  },
};

export interface ThemeConfig {
  name: string;
  colors: {
    primary: string;
    secondary: string;
    accent: string;
    background: string;
    surface: string;
    text: string;
    textSecondary: string;
    border: string;
    success: string;
    warning: string;
    error: string;
  };
}

export interface RecordingConfig {
  enabled: boolean;
  autoRecordSessions: boolean;
  recordInput: boolean;
  maxRecordingDurationMinutes: number;
  maxStoredRecordings: number;
  defaultExportFormat: "json" | "asciicast" | "script" | "gif";
}

export interface MacroConfig {
  defaultStepDelayMs: number;
  confirmBeforeReplay: boolean;
  maxMacroSteps: number;
}

/** Tools always open as tabs. This interface lists every tool that can be
 *  opened as a session tab so that ToolKey can be derived from it. */
export interface ToolDisplayModes {
  recordingManager: "tab";
  importExport: "tab";
  macroManager: "tab";
  scriptManager: "tab";
  performanceMonitor: "tab";
  actionLog: "tab";
  shortcutManager: "tab";
  bulkSsh: "tab";
  serverStats: "tab";
  mcpServer: "tab";
  internalProxy: "tab";
  proxyChain: "tab";
  wol: "tab";
  networkScanner: "tab";
  networkToolkit: "tab";
  windowsBackup: "tab";
  diagnostics: "tab";
  settings: "tab";
  rdpSessions: "tab";
  tagManager: "tab";
  tabGroupManager: "tab";
  connectionEditor: "tab";
  proxyProfileEditor: "tab";
  proxyChainEditor: "tab";
  sshTunnelEditor: "tab";
  shortcutCreator: "tab";
  vpnEditor: "tab";
  tunnelChainEditor: "tab";
  tunnelProfileEditor: "tab";
  bulkEditor: "tab";
  database: "tab";
}

export interface SettingsDialogConfig {
  /** Show the manual save button in the header (settings auto-save by default) */
  showSaveButton: boolean;
  /** Show a confirmation dialog before resetting a tab to defaults */
  confirmBeforeReset: boolean;
  /** Auto-save settings on change (debounced) */
  autoSave: boolean;
}

export interface AutoLockConfig {
  enabled: boolean;
  timeoutMinutes: number;
  lockOnIdle: boolean;
  lockOnSuspend: boolean;
  requirePassword: boolean;
  /** Lock immediately when the application window is minimised. */
  lockOnMinimize?: boolean;
  /** Lock immediately when the application window loses OS focus
   *  (e.g. user switches to another desktop / screen-share). When
   *  combined with `lockOnMinimize`, the first matching event wins. */
  lockOnBlur?: boolean;
  /** Lock when the browser's `visibilitychange` fires `hidden` —
   *  the cross-platform fallback when Tauri window events aren't
   *  available (web build, jsdom tests). */
  lockOnVisibilityHidden?: boolean;
}
