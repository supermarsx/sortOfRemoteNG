import {
  ProxyConfig,
  SSHTerminalConfig,
  SSHConnectionConfig,
  TOTPConfig,
} from "../settings/settings";
import type {
  InheritableTrustPolicy,
  TrustPolicy,
} from "../../utils/auth/trustStore";
import type { ConnectionBehaviorAutomationV1 } from "./behavior";
import type { RloginSettings } from "./rloginSettings";
import type { RawSocketSettingsV1 } from "../protocols/rawSocket";
import type { ArdSettings } from "../protocols/ard";
import type { SerialSettingsV1 } from "../protocols/serial";
import type { PowerShellRemotingSettings } from "../powershellRemoting";
import type { FtpSavedConnectionOptions } from "../ftp";
import type { PostgreSQLSavedConnectionOptions } from "../postgresql";
import type { SpiceSavedConnectionOptions } from "../protocols/spice";
import type { XdmcpSavedConnectionOptions } from "../protocols/xdmcp";
import type { X2goNativeSavedOptions } from "../protocols/x2goNative";
import type { NxNativeSavedOptions } from "../protocols/nxNative";
import type { ConnectionTypeCategory } from "../integrations/registry";
import type { VoipPhoneSettings } from "../voipPhone";
import type { HttpProxyPolicy } from "./httpProxyPolicy";
import type { HttpFormAutomation } from "./httpFormAutomation";
import type { HttpCustomLoginOptions } from "./httpCustomLogin";
import type { BrowserSessionOverrides } from "../settings/browserSession";
import type { ConnectionCredentialSource } from "../security/databaseCredentialVault";
import type { ConnectionMachineAssignment } from "./machineAssignment";

import type {
  MysqlDialectHint,
  MysqlSavedTlsOptions,
  MysqlTlsMode,
} from "../mysql";

export type { MysqlDialectHint, MysqlTlsMode };
/** Non-secret MySQL/MariaDB TLS settings persisted on the saved connection. */
export type MysqlTlsSavedOptions = MysqlSavedTlsOptions;

/** MongoDB read preference forwarded to the driver `ClientOptions`. */
export type MongoReadPreference =
  | "primary"
  | "primaryPreferred"
  | "secondary"
  | "secondaryPreferred"
  | "nearest";

/** Non-secret MongoDB TLS settings persisted on the saved connection. */
export interface MongoTlsSavedOptions {
  enabled?: boolean;
  caPath?: string;
  certKeyPath?: string;
  allowInvalid?: boolean;
}

/** A single bookmark or a folder containing bookmarks. */
export type HttpBookmarkItem =
  | { name: string; path: string; isFolder?: false }
  | { name: string; isFolder: true; children: HttpBookmarkItem[] };

/**
 * Optional CSS-selector overrides for web auto-login form detection.
 * Mirrors the Rust `HttpAutoLoginSelectors` on `BasicAuthProxyConfig`
 * (`sorng-protocols/src/http.rs`) field-for-field for serde compatibility.
 * Every field is optional; an omitted selector defers to the backend
 * auto-detection heuristic. No credential material lives here — only
 * selectors.
 */
export interface HttpAutoLoginSelectors {
  /** CSS selector for the username/login input (e.g. `#user`, `input[name=login]`). */
  usernameSelector?: string;
  /** CSS selector for the password input (e.g. `#pass`, `input[type=password]`). */
  passwordSelector?: string;
  /** CSS selector for the submit control / button to click after filling. */
  submitSelector?: string;
}

/** Non-secret website profile. Credentials remain in the existing connection fields. */
export interface HttpApplicationSettings {
  version: 1;
  id: string;
  loginMode: "manual" | "form" | "basic" | "digest";
  /** Tactical RMM's exact HTTPS API origin (port 443); non-secret, no path. */
  apiOrigin?: string;
  /** Tactical RMM's exact HTTPS MeshCentral origin; optional port, no path or secrets. */
  meshOrigin?: string;
  /** Drone CI only: the Git provider Drone signs in through (`droneScmBridge.ts`). */
  droneScmProvider?: import("../../utils/connection/droneScmBridge").DroneScmProvider;
  /** Drone CI only: exact origin of that provider; credentials are typed only
   * there (never on a redirect target), no path or secrets. */
  droneScmOrigin?: string;
  /** Drone CI only: the provider OAuth application's public client id; binds
   * the consent click to Drone's own application. */
  droneScmClientId?: string;
  /** Proxmox account realm; applied only to the volatile login username. */
  realm?: string;
  /** Joomla administrator entry pathname only; never a URL or query secret. */
  loginPath?: string;
  /** Reviewed Joomla form generation; omitted means auto-detect, never MFA consent. */
  joomlaVersion?: "auto" | "3" | "4" | "5" | "6";
  /** Optional OWA mailbox SMTP address; never the authenticating account. */
  exchangeOwaMailbox?: string;
  exchangeOwaAskMailbox?: boolean;
  exchangeOwaMailboxes?: ExchangeMailbox[];
  exchangeEcpAskMailbox?: boolean;
  exchangeEcpMailboxes?: ExchangeMailbox[];
  exchangeRememberMailbox?: boolean;
  exchangeMailboxOrder?: ExchangeMailboxOrder;
  /** Amazon Shopping: auto (default) or a reviewed uppercase marketplace code. */
  amazonMarketplace?: string;
  /** Custom application only: frame, password-only, pre-step and submit
   * options for its own selectors. Decides where a credential is typed. */
  customLogin?: HttpCustomLoginOptions;
  /** Preserves fail-closed status when imported profile metadata is malformed. */
  invalid?: true;
}

export interface ExchangeMailbox {
  name: string;
  address: string;
}

export type ExchangeMailboxOrder = "saved" | "name" | "address";

/** Explicit first-party OTP opt-in; references an existing authenticator only. */
export interface HttpAutoMfaSettings {
  version: 1;
  enabled: boolean;
  totpConfigId?: string;
  challengeId?: string;
  /** Canonical HTTPS upstream origin approved when enabling; never proxy origin. */
  origin?: string;
}

export const INTEGRATION_PROTOCOL_PREFIX = "integration:" as const;

export type BuiltInConnectionProtocol =
  | "rdp"
  | "ssh"
  | "ard"
  | "serial"
  | "vnc"
  | "anydesk"
  | "http"
  | "https"
  | "telnet"
  | "raw"
  | "rlogin"
  | "mysql"
  | "postgresql"
  | "mongodb"
  | "spice"
  | "xdmcp"
  | "x2go"
  | "nx"
  | "ftp"
  | "sftp"
  | "scp"
  | "winrm"
  | "rustdesk"
  | "smb"
  | "gcp"
  | "azure"
  | "ibm-csp"
  | "digital-ocean"
  | "heroku"
  | "scaleway"
  | "linode"
  | "ovhcloud"
  | "idrac"
  | "ilo"
  | "lenovo"
  | "supermicro"
  | "voip-phone"
  | "synology";

export type IntegrationConnectionProtocol =
  `${typeof INTEGRATION_PROTOCOL_PREFIX}${string}`;

export type ConnectionProtocol =
  BuiltInConnectionProtocol | IntegrationConnectionProtocol;

export const isIntegrationConnectionProtocol = (
  protocol: string | undefined,
): protocol is IntegrationConnectionProtocol =>
  !!protocol && protocol.startsWith(INTEGRATION_PROTOCOL_PREFIX);

export type IntegrationProviderFieldValue = string | number | boolean | null;
export type IntegrationProviderFields = Record<
  string,
  IntegrationProviderFieldValue
>;

export interface IntegrationConnectionSettings {
  descriptorKey: string;
  descriptorLabel?: string;
  /**
   * Denormalized display-only category for this integration connection.
   * Autocompletes to the 14 real {@link ConnectionTypeCategory} values, but the
   * `& {}` half keeps it read-permissive for legacy persisted JSON that still
   * holds the retired category strings (`"infra"`, `"app-service"`, `"web"`,
   * `"mail"`, …). Per the "clean rename, no migration" decision, old saved
   * connections on disk must still parse — do NOT tighten this to a strict
   * union. Nothing routes on this value; the live category is always
   * re-resolved from the descriptor via `findDescriptor(descriptorKey)`.
   */
  category?: ConnectionTypeCategory | (string & {});
  instanceId?: string;
  instanceName?: string;
  credentialRefId?: string;
  /** Named OS-vault references for integrations with multiple credentials. */
  credentialRefIds?: Record<string, string>;
  host?: string;
  baseUrl?: string;
  username?: string;
  tlsVerify?: boolean;
  timeout?: number;
  /** Integration-specific non-secret metadata, such as Exchange tenant/server fields. */
  providerFields?: IntegrationProviderFields;
}

/**
 * Ephemeral values carried only from the editor to a newly mounted integration
 * panel. Persistence serializers must always reduce this to
 * {@link IntegrationConnectionSettings}; plaintext members never go to disk.
 */
export interface IntegrationConnectionLaunchSettings extends IntegrationConnectionSettings {
  authToken?: string;
  apiKey?: string;
  password?: string;
  providerSecrets?: Record<string, string>;
}

export interface Connection
  extends
    FtpSavedConnectionOptions,
    PostgreSQLSavedConnectionOptions,
    SpiceSavedConnectionOptions,
    XdmcpSavedConnectionOptions,
    X2goNativeSavedOptions,
    NxNativeSavedOptions {
  id: string;
  name: string;
  protocol: ConnectionProtocol;
  hostname: string;
  port: number;
  /** Resolves only in the connection's captured owning database, never globally. */
  credentialSource?: ConnectionCredentialSource;
  /** Additional accounts associated with this connection, never automatic fallback logins. */
  credentialAccounts?: import("../security/databaseCredentialVault").ConnectionCredentialAccount[];
  username?: string;
  password?: string;
  domain?: string;
  description?: string;
  /** Optional saved-machine link in notes. Does not change connection behavior. */
  machineAssignment?: ConnectionMachineAssignment;
  parentId?: string;
  isGroup: boolean;
  expanded?: boolean;
  lastConnected?: string;
  connectionCount?: number;
  icon?: string;
  tags?: string[];
  colorTag?: string; // Color classification
  /** Tab tint color — applies a subtle color overlay to the session tab */
  tabColor?: string;
  favorite?: boolean;
  order?: number;
  /** Ordering for this folder's direct children; absent uses the tree default. */
  childSort?: {
    by: NonNullable<ConnectionFilter["sortBy"]>;
    direction: NonNullable<ConnectionFilter["sortDirection"]>;
  };
  createdAt: string;
  updatedAt: string;

  /** Target OS — determines available management tools and feature sets */
  osType?: "windows" | "linux" | "macos" | "other";

  // ─── Focus Behavior ──────────────────────────────────────────────
  /** Focus tab on connect: true = focus, false = background, undefined = use global */
  focusOnConnect?: boolean;
  /** Focus tab when opening a Windows management tool: true = focus, false = background, undefined = use global */
  focusOnWinmgmtTool?: boolean;
  /** Enable Windows Remote Management tools for this connection (undefined = use global) */
  enableWinrmTools?: boolean;
  /** Versioned per-connection event/action rules. Missing means no automation. */
  behaviorAutomation?: ConnectionBehaviorAutomationV1;

  // Advanced Connection Settings
  timeout?: number;
  retryAttempts?: number;
  retryDelay?: number;
  warnOnClose?: boolean;
  hostnameOverride?: boolean;

  // Authentication
  authType?: "password" | "key" | "totp" | "basic" | "digest" | "header";
  privateKey?: string;
  passphrase?: string;
  totpSecret?: string;
  totpConfigs?: TOTPConfig[]; // Multiple TOTP configs per connection

  // Security Questions & Recovery Info
  securityQuestions?: SecurityQuestion[];
  recoveryInfo?: RecoveryInfo;

  ignoreSshSecurityErrors?: boolean;
  sshConnectTimeout?: number;
  sshKeepAliveInterval?: number;
  sshKnownHostsPath?: string;
  httpHeaders?: Record<string, string>;
  basicAuthRealm?: string;
  basicAuthUsername?: string;
  basicAuthPassword?: string;
  httpVerifySsl?: boolean;
  /** Explicit reviewed handoffs only; browser sessions and hardware keys are never copied. */
  httpRedirectAuthentication?: import("../../utils/protocol/httpRedirectAuthentication").HttpRedirectAuthentication;
  httpTrustedRedirectDestinations?: import("./httpTrustedRedirectDestinations").HttpTrustedRedirectDestinations;
  httpBookmarks?: HttpBookmarkItem[];
  /** Sparse browser defaults; never relaxes database/connection/attempt isolation. */
  browserSession?: BrowserSessionOverrides;

  /**
   * Web auto-login: when enabled, opening this saved web (http/https)
   * connection auto-submits the credentials already configured on this
   * connection (its `basicAuthUsername`/`basicAuthPassword`, falling back to
   * `username`/`password`) into the device/appliance login form, the way
   * mRemoteNG + cdp-auth / Royal TS / Devolutions RDM do.
   *
   * Off by default (`undefined`/`false` = disabled). No per-login
   * confirmation when enabled — "auto" means auto. The credential is the one
   * the admin saved for *this* connection and is delivered only to the
   * connection's own bound proxy origin; there is intentionally NO separate
   * plaintext credential field here — auto-login reuses the existing saved
   * secret path.
   */
  httpAutoLogin?: boolean;

  /**
   * Optional per-connection CSS-selector overrides for the auto-login form
   * heuristic (the cdp-auth `field_id` / `field_name` analogue), for device
   * UIs whose login form the conservative auto-detector misses. All fields
   * are optional; when omitted the backend falls back to its heuristic
   * (first visible `input[type=password]`, the labelled/`autocomplete=username`
   * field, and the form's own submit control).
   */
  httpAutoLoginSelectors?: HttpAutoLoginSelectors;
  httpApplication?: HttpApplicationSettings;
  /** Typed native proxy restrictions. Parameter values may contain secrets. */
  httpProxyPolicy?: HttpProxyPolicy;
  /** Exact-origin request overrides for the native real-origin browser. */
  websiteDomainPermissions?: import("../settings/websiteDomainPermissions").WebsiteDomainPermissionsSettings;
  /** Explicit form controls and timing. Extra field values may contain secrets. */
  httpFormAutomation?: HttpFormAutomation;
  httpAutoMfa?: HttpAutoMfaSettings;
  /** Exact plain-HTTP origins (scheme, host, port) where typing a credential is
   * allowed besides the saved source, added only by an explicit user action.
   * HTTPS needs no entry. Native reads this when the browser is created. */
  httpTypingOrigins?: string[];
  /** Explicit manual typing on any HTTP(S) origin; no automatic login grant. */
  httpTypingAnyOrigin?: boolean;
  httpAutomation?: import("./sessionQuickActions").HttpAutomationConfig;
  sshQuickActions?: import("./sessionQuickActions").SshQuickActionsConfig;

  // Database specific
  database?: string;

  // File transfer specific
  localPath?: string;
  remotePath?: string;

  // Wake on LAN
  macAddress?: string;
  wolPort?: number;

  // VNC safety policy. All risky modes are opt-in and false when absent.
  vncAllowUnencryptedTransport?: boolean;
  vncAllowWeakAuthentication?: boolean;
  vncAllowUnauthenticated?: boolean;

  // RustDesk specific
  rustdeskId?: string;
  rustdeskPassword?: string;

  // SMB specific
  shareName?: string;
  workgroup?: string;

  /**
   * @deprecated Legacy cloud editor payload. New writes use the provider-
   * specific non-secret settings below and keep credentials exclusively in
   * `password`. Retained read-only for saved-record migration.
   */
  cloudProvider?: {
    provider:
      | "gcp"
      | "azure"
      | "ibm-csp"
      | "digital-ocean"
      | "heroku"
      | "scaleway"
      | "linode"
      | "ovhcloud";
    projectId?: string; // GCP, Azure resource group
    subscriptionId?: string; // Azure
    region?: string;
    zone?: string; // GCP
    resourceGroup?: string; // Azure
    instanceId?: string;
    instanceName?: string;
    apiKey?: string;
    accessToken?: string;
    clientId?: string; // Azure
    clientSecret?: string; // Azure
    tenantId?: string; // Azure
    serviceAccountKey?: string; // GCP
    vpcId?: string; // AWS, but can be used for others
    subnetId?: string;
    securityGroup?: string;
    appName?: string; // Heroku
    dynoName?: string; // Heroku
    organizationId?: string; // Scaleway
    projectName?: string; // Scaleway, OVH
    serviceId?: string; // OVH
    appSecret?: string; // OVH legacy migration only
    consumerKey?: string; // OVH legacy migration only
  };

  // Integration-backed connection settings. Protocol is `integration:<descriptorKey>`.
  integration?: IntegrationConnectionSettings;

  // Status Checking
  statusCheck?: {
    enabled: boolean;
    method: "ping" | "socket" | "http";
    interval: number;
    timeout: number;
  };

  // Performance Monitoring
  performanceMonitoring?: {
    enabled: boolean;
    pingInterval: number;
    trackLatency: boolean;
    trackThroughput: boolean;
    alertThresholds: {
      latency: number;
      packetLoss: number;
    };
  };

  // Security Settings
  security?: {
    encryptionAlgorithm?: string;
    blockCipherMode?: string;
    keyDerivationIterations?: number;
    // Legacy single proxy (deprecated, use tunnelChain instead)
    proxy?: ProxyConfig;
    // Legacy single OpenVPN (deprecated, use tunnelChain instead)
    openvpn?: {
      enabled: boolean;
      configId?: string;
      chainPosition?: number;
    };
    // Legacy single SSH tunnel (deprecated, use tunnelChain instead)
    sshTunnel?: {
      enabled: boolean;
      connectionId: string;
      localPort: number;
      remoteHost: string;
      remotePort: number;
    };
    // Chained tunnels/proxies - executed in order (first = outermost)
    tunnelChain?: TunnelChainLayer[];
  };

  // Custom Scripts
  scripts?: {
    onConnect?: string[];
    onDisconnect?: string[];
  };

  synologySettings?: import("../protocols/synology").SynologySettings;

  // Proxy/VPN chaining
  proxyChainId?: string;
  proxyProfileId?: string; // Direct SavedProxyProfile reference; replaces proxyChainId
  connectionChainId?: string;
  tunnelChainId?: string; // Reference to SavedTunnelChain (resolved at connect time)
  tunnelProfileId?: string; // Direct SavedTunnelProfile reference; replaces chain/inline tunnels

  // SSH Terminal Config Override (inherits from global settings)
  sshTerminalConfigOverride?: Partial<SSHTerminalConfig>;

  // Recording Config Override (per-connection)
  recordingConfigOverride?: Partial<
    import("../settings/settings").RecordingConfig
  >;

  /** Disable SSH terminal recording for this connection */
  disableSshRecording?: boolean;
  /** Disable RDP screen recording for this connection */
  disableRdpRecording?: boolean;
  /** Disable web HAR/video recording for this connection */
  disableWebRecording?: boolean;

  // SSH Connection Config Override (protocol-level settings)
  sshConnectionConfigOverride?: Partial<SSHConnectionConfig>;

  // Trust & Verification (per-connection override — falls back to global)
  /** HTTPS certificate trust policy override; missing or `inherit` defers to global settings. */
  httpsTrustPolicy?: InheritableTrustPolicy;
  /** General certificate trust policy override; missing or `inherit` defers to global settings. */
  certificateTrustPolicy?: InheritableTrustPolicy;
  /** @deprecated Use `httpsTrustPolicy` for HTTPS certificates; retained for persisted compatibility. */
  tlsTrustPolicy?: TrustPolicy;
  /** SSH host key trust policy override; missing or `inherit` defers to global settings. */
  sshTrustPolicy?: InheritableTrustPolicy;
  /** RDP server certificate trust policy override; missing or `inherit` defers to global settings. */
  rdpTrustPolicy?: InheritableTrustPolicy;

  // RDP Connection Settings
  rdpSettings?: RDPConnectionSettings;

  // WinRM Connection Settings
  winrmSettings?: WinrmConnectionSettings;

  // Dell iDRAC saved-management settings
  idracSettings?: {
    /** Accept the self-signed certificate commonly shipped by BMC appliances. */
    insecure?: boolean;
    /** Force a management transport; missing means auto-detect. */
    forceProtocol?: "redfish" | "wsman" | "ipmi";
    /** Connection timeout passed to the native iDRAC service. */
    timeoutSecs?: number;
  };

  /** HPE iLO command settings. Credentials remain on the parent connection. */
  iloSettings?: {
    authMethod?: "basic" | "session";
    protocol?: "redfish" | "ribcl" | "ipmi";
    insecure?: boolean;
    timeoutSecs?: number;
    ipmiPort?: number;
    generation?: "ilo1" | "ilo2" | "ilo3" | "ilo4" | "ilo5" | "ilo6" | "ilo7";
  };

  /** Lenovo XClarity settings accepted by the registered Rust command. */
  lenovoSettings?: {
    protocol?: "redfish" | "legacyRest" | "ipmi";
    insecure?: boolean;
    timeoutSecs?: number;
    ipmiPort?: number;
    generation?: "xcc2" | "xcc" | "imm2" | "imm";
  };

  /** Supermicro BMC command settings. */
  supermicroSettings?: {
    useSsl?: boolean;
    verifyCert?: boolean;
    platform?: "x13" | "h13" | "x12" | "h12" | "x11" | "x10" | "x9" | "unknown";
    authMethod?: "basic" | "session";
    timeoutSecs?: number;
  };

  /**
   * VoIP desk-phone web-admin settings (vendor driver, `yealink` first).
   * Credentials remain on the parent connection; nothing secret lives here.
   */
  voipPhoneSettings?: VoipPhoneSettings;

  /** MySQL/MariaDB dialect hint (`auto` = detect from the server version). */
  mysqlDialectHint?: MysqlDialectHint;
  /** MySQL/MariaDB TLS mode and certificate paths (non-secret). */
  mysqlTls?: MysqlTlsSavedOptions;
  /** MySQL/MariaDB connect timeout override (seconds). */
  mysqlConnectionTimeoutSecs?: number;

  /** MongoDB authentication database (`authSource`); defaults to `admin`. */
  mongoAuthDatabase?: string;
  /** MongoDB replica-set name (`replicaSet`). */
  mongoReplicaSet?: string;
  /**
   * Full MongoDB connection URI overriding host/port when set. It may embed
   * credentials, so it is a SECRET: never indexed, diffed, logged, or exported
   * in clear text.
   */
  mongoConnectionString?: string;
  /** MongoDB TLS settings (non-secret). */
  mongoTls?: MongoTlsSavedOptions;
  /** Connect to the named host only, skipping replica-set discovery. */
  mongoDirectConnection?: boolean;
  /** MongoDB read preference. */
  mongoReadPreference?: MongoReadPreference;

  /** Non-secret GCP settings. The service-account JSON uses `password`. */
  gcpSettings?: {
    projectId: string;
    region?: string;
    zone?: string;
    scopes?: string[];
    endpointOverride?: string;
  };

  /** Non-secret Azure service-principal settings. The secret uses `password`. */
  azureSettings?: {
    tenantId: string;
    clientId: string;
    subscriptionId: string;
    defaultResourceGroup?: string;
    defaultRegion?: string;
  };

  /** Non-secret DigitalOcean settings. The API token uses `password`. */
  digitalOceanSettings?: {
    region?: string;
  };

  /** Non-secret IBM Cloud settings. The API key uses `password`. */
  ibmCloudSettings?: {
    region?: string;
    resourceGroup?: string;
  };

  /** Non-secret Heroku settings. The API key uses `password`. */
  herokuSettings?: {
    appName?: string;
    region?: string;
  };

  /** Non-secret Scaleway settings. The API key uses `password`. */
  scalewaySettings?: {
    organizationId?: string;
    projectName?: string;
    region?: string;
  };

  /** Non-secret Linode settings. The API key uses `password`. */
  linodeSettings?: {
    region?: string;
  };

  /**
   * Non-secret OVHcloud settings. `password` is a JSON credential bundle with
   * `apiKey`, `appSecret`, and `consumerKey`.
   */
  ovhCloudSettings?: {
    serviceId?: string;
    projectName?: string;
    region?: string;
  };

  /** Versioned netcat-style TCP/UDP application-payload settings. */
  rawSocketSettings?: RawSocketSettingsV1;

  /** Versioned Apple Remote Desktop / macOS Screen Sharing settings. */
  ardSettings?: ArdSettings;

  /** Versioned local Serial / RS-232 device and line settings. */
  serialSettings?: SerialSettingsV1;

  /** Versioned RFC 1282 RLogin settings. No password is stored here. */
  rloginSettings?: RloginSettings;

  /**
   * Versioned PowerShell Remoting settings. The persisted protocol key stays
   * `winrm` for database and session compatibility.
   */
  powerShellRemoting?: PowerShellRemotingSettings;

  /** Default for new sessions; folders pass it to descendants unless overridden. */
  defaultTabGroupId?: string;
}

/**
 * Per-connection WinRM/WMI settings.  Falls back to global
 * `winrmDefaults` in GlobalSettings when not set.
 *
 * WinRM uses TWO standard ports — HTTP (5985) and HTTPS (5986) —
 * which are independent of the connection's primary protocol port
 * (e.g. RDP 3389, SSH 22).  Both are configurable here.
 */
export interface WinrmConnectionSettings {
  // ─── Ports ────────────────────────────────────────────────────
  /** WinRM HTTP port (default 5985) */
  httpPort?: number;
  /** WinRM HTTPS port (default 5986) */
  httpsPort?: number;

  // ─── Protocol & Security ──────────────────────────────────────
  /** Preferred protocol: try this first */
  preferSsl?: boolean;
  /** Authentication method */
  authMethod?: "basic" | "negotiate" | "ntlm" | "kerberos" | "credssp";
  /** Skip CA certificate validation (for self-signed certs) */
  skipCaCheck?: boolean;
  /** Skip CN / hostname verification */
  skipCnCheck?: boolean;

  // ─── Fallback Behavior ────────────────────────────────────────
  /** Try the other protocol (HTTP↔HTTPS) if the preferred one fails */
  autoFallback?: boolean;

  // ─── WMI ──────────────────────────────────────────────────────
  /** WMI namespace (default root\cimv2) */
  namespace?: string;
  /** Operation timeout in seconds */
  timeoutSec?: number;
}

/**
 * Comprehensive RDP connection settings covering display, audio, input,
 * device redirection, performance, and security/fingerprint options.
 */
export interface RDPConnectionSettings {
  // ─── Display ──────────────────────────────────────────────────────
  display?: RdpDisplaySettings;
  // ─── Audio ────────────────────────────────────────────────────────
  audio?: RdpAudioSettings;
  // ─── Input ────────────────────────────────────────────────────────
  input?: RdpInputSettings;
  // ─── Local Device Redirection ─────────────────────────────────────
  deviceRedirection?: RdpDeviceRedirection;
  // ─── Performance ──────────────────────────────────────────────────
  performance?: RdpPerformanceSettings;
  // ─── Security ─────────────────────────────────────────────────────
  security?: RdpSecuritySettings;
  // ─── Gateway ──────────────────────────────────────────────────────
  gateway?: RdpGatewaySettings;
  // ─── Hyper-V / Enhanced Session ───────────────────────────────────
  hyperv?: RdpHyperVSettings;
  // ─── Connection Negotiation ───────────────────────────────────────
  negotiation?: RdpNegotiationSettings;
  // ─── Advanced / Internals ─────────────────────────────────────────
  advanced?: RdpAdvancedSettings;
  // ─── TCP / Socket ─────────────────────────────────────────────────
  tcp?: RdpTcpSettings;
}

export interface RdpDisplaySettings {
  /** Initial resolution width (0 = match window) */
  width?: number;
  /** Initial resolution height (0 = match window) */
  height?: number;
  /** Dynamically resize to match the window dimensions */
  resizeToWindow?: boolean;
  /** Color depth: 16, 24, or 32 */
  colorDepth?: 16 | 24 | 32;
  /** Desktop scale factor (100-500) */
  desktopScaleFactor?: number;
  /** Enable lossy bitmap compression (reduces bandwidth) */
  lossyCompression?: boolean;
  /** Enable magnifier glass overlay tool */
  magnifierEnabled?: boolean;
  /** Magnifier zoom level (2-8x) */
  magnifierZoom?: number;
  /** Smart sizing: scale the remote desktop to fit the client window */
  smartSizing?: boolean;
  /**
   * Auto-rotate the RDP display when the session connects.
   * `0` (the default) shows the desktop in its native orientation.
   * `90`/`180`/`270` apply a CSS rotation to the canvas at connect time.
   * The user can still override interactively via the toolbar's rotate
   * button; this setting only seeds the initial value.
   */
  autoRotate?: 0 | 90 | 180 | 270;
}

export type RdpAudioPlaybackMode = "local" | "remote" | "disabled";
export type RdpAudioRecordingMode = "enabled" | "disabled";
export type RdpAudioQuality = "dynamic" | "medium" | "high";

export interface RdpAudioSettings {
  /** Where to play remote audio: on the local machine, remote, or disable */
  playbackMode?: RdpAudioPlaybackMode;
  /** Audio recording / microphone redirection */
  recordingMode?: RdpAudioRecordingMode;
  /** Audio quality hint */
  audioQuality?: RdpAudioQuality;
}

export type RdpMouseMode = "relative" | "absolute";
export type RdpKeyboardLayout = number; // LCID e.g. 0x0409 for US English

export interface RdpInputSettings {
  /** Enable mouse input forwarding to the remote session */
  mouseEnabled?: boolean;
  /** Enable keyboard input forwarding to the remote session */
  keyboardEnabled?: boolean;
  /** Mouse input mode: relative (virtual) or absolute (real) */
  mouseMode?: RdpMouseMode;
  /** Keyboard layout LCID (e.g., 0x0409 = US, 0x0407 = German) */
  keyboardLayout?: RdpKeyboardLayout;
  /** Keyboard type */
  keyboardType?:
    | "ibm-pc-xt"
    | "olivetti"
    | "ibm-pc-at"
    | "ibm-enhanced"
    | "nokia1050"
    | "nokia9140"
    | "japanese";
  /** Number of function keys (typically 12) */
  keyboardFunctionKeys?: number;
  /** IME filename for Asian input methods */
  imeFileName?: string;
  /** Enable Unicode keyboard events (for characters without scancodes) */
  enableUnicodeInput?: boolean;
  /** Auto-detect keyboard layout from the OS at connection time */
  autoDetectLayout?: boolean;
  /** Input event priority: 'realtime' sends immediately, 'batched' groups events */
  inputPriority?: "realtime" | "batched";
  /** Batch interval in ms when inputPriority is 'batched' */
  batchIntervalMs?: number;

  // ─── Scroll / Mouse Wheel ──────────────────────────────────────
  /**
   * Scroll speed multiplier (0.1 – 5.0, default 1.0).
   * Values < 1 slow down scrolling, > 1 speed it up.
   */
  scrollSpeed?: number;
  /**
   * Enable smooth scrolling — accumulates fractional wheel deltas
   * (from trackpads / high-resolution mice) and sends them gradually
   * instead of snapping to ±120 units per event.
   */
  smoothScroll?: boolean;

  // ─── Cursor ─────────────────────────────────────────────────────
  /**
   * Show the local OS cursor over the RDP canvas at all times.
   *
   * When enabled, the native cursor provides instant visual feedback
   * while the remote-rendered cursor catches up over the network.
   * This eliminates perceived mouse stuttering on high-latency links.
   *
   * - 'local':  Always show the local cursor (recommended for WAN)
   * - 'remote': Hide local cursor when server takes control (default,
   *             traditional RDP behavior)
   * - 'dot':    Show a small dot as local cursor for minimal distraction
   */
  localCursor?: "local" | "remote" | "dot";

  // ─── Magnifier ──────────────────────────────────────────────────
  /** Default magnifier PiP corner */
  magnifierDefaultCorner?:
    "bottom-right" | "bottom-left" | "top-right" | "top-left";
  /** Auto-reposition behavior when cursor approaches PiP */
  magnifierAutoReposition?: boolean;
  /** Default PiP window size in pixels (150-500) */
  magnifierDefaultSize?: number;
  /** Default magnifier zoom level (2-8) */
  magnifierDefaultZoom?: number;
}

export const ClipboardDirections = [
  "bidirectional",
  "client-to-server",
  "server-to-client",
  "disabled",
] as const;
export type ClipboardDirection = (typeof ClipboardDirections)[number];

export const RdpPrinterOutputModes = ["spool-file", "native-print"] as const;
export type RdpPrinterOutputMode = (typeof RdpPrinterOutputModes)[number];

export interface RdpDeviceRedirection {
  /** Clipboard redirection */
  clipboard?: boolean;
  /** Clipboard transfer direction policy */
  clipboardDirection?: ClipboardDirection;
  /** Printer delivery mode for redirected jobs */
  printerOutputMode?: RdpPrinterOutputMode;
  /** Enable drive/folder redirection */
  driveRedirection?: boolean;
  /** Drive/folder redirection (list of local paths to share) */
  drives?: RdpDriveRedirection[];
  /** Whether to inherit global drive mappings (undefined = true) */
  inheritGlobalDrives?: boolean;
  /** Global drive mapping keys excluded from this connection (name:path) */
  excludedGlobalDrives?: string[];
  /** Printer redirection */
  printers?: boolean;
  /** Serial/COM port redirection */
  ports?: boolean;
  /** Smart card redirection */
  smartCards?: boolean;
  /** WebAuthn / FIDO device redirection */
  webAuthn?: boolean;
  /** Video capture device (camera) redirection */
  videoCapture?: boolean;
  /** USB device redirection */
  usbDevices?: boolean;
  /** Audio input (microphone) device redirection */
  audioInput?: boolean;
  /** Enable drag-and-drop file transfer to this RDP session (undefined = inherit from global) */
  fileDragDrop?: boolean;
}

export interface RdpDriveRedirection {
  name: string;
  path: string;
  readOnly?: boolean;
  enabled?: boolean;
  /** Preferred drive letter on remote server (A-Z), or undefined for auto-assign */
  preferredLetter?: string;
}

export interface RdpPerformanceSettings {
  // ─── Visual Experience ────────────────────────────────────────────
  /** Disable desktop wallpaper (saves bandwidth) */
  disableWallpaper?: boolean;
  /** Disable full-window drag (show contents during drag) */
  disableFullWindowDrag?: boolean;
  /** Disable menu/window animations */
  disableMenuAnimations?: boolean;
  /** Disable visual themes */
  disableTheming?: boolean;
  /** Disable cursor shadow */
  disableCursorShadow?: boolean;
  /** Disable cursor blinking/settings */
  disableCursorSettings?: boolean;
  /** Enable ClearType font smoothing */
  enableFontSmoothing?: boolean;
  /** Enable desktop composition (Aero) */
  enableDesktopComposition?: boolean;

  // ─── Bitmap Caching ───────────────────────────────────────────────
  /** Enable persistent bitmap caching (disk cache) */
  persistentBitmapCaching?: boolean;

  // ─── Network ──────────────────────────────────────────────────────
  /** Connection speed preset: determines which optimizations to enable */
  connectionSpeed?:
    | "modem"
    | "broadband-low"
    | "broadband-high"
    | "wan"
    | "lan"
    | "auto-detect";

  // ─── Frame Delivery ───────────────────────────────────────────────
  /** Explicitly enable a frame rate cap. Missing inherits the global opt-in. */
  frameRateLimitEnabled?: boolean;
  /** Optional maximum FPS; effective runtime value is 0 unless the limit is enabled. */
  targetFps?: number;
  /** Frame batching: accumulate dirty regions and emit combined updates */
  frameBatching?: boolean;
  /** Legacy saved preference, accepted for compatibility but no longer delays delivery. */
  frameBatchIntervalMs?: number;

  // ─── Bitmap Codec Negotiation ─────────────────────────────────────
  /** Codec negotiation settings */
  codecs?: RdpCodecSettings;

  // ─── Server-side Compositor (Rust backend) ────────────────────────
  /**
   * Which server-side compositor to use for frame accumulation.
   * - `webview` — no compositor, stream each dirty region directly
   * - `softbuffer` — CPU shadow buffer, batch dirty regions
   * - `wgpu` — compatibility alias for the CPU compositor
   * - `auto` — direct streaming without an additional CPU shadow buffer
   */
  renderBackend?: "inherit" | "auto" | "softbuffer" | "wgpu" | "webview";

  // ─── Client-side Renderer (JS frontend) ───────────────────────────
  /**
   * Which frontend canvas renderer to paint received frames.
   * - `auto` — best available (WebGPU → WebGL → Canvas 2D)
   * - `canvas2d` — Canvas 2D putImageData (baseline, always works)
   * - `webgl` — WebGL texSubImage2D (GPU texture upload)
   * - `webgpu` — WebGPU writeTexture (latest GPU API)
   * - `offscreen-worker` — OffscreenCanvas in a Worker (off-main-thread)
   * - `webcodecs-worker` — WebCodecs H.264 GPU decode in a Worker
   * - `webcodecs-cpu` — WebCodecs H.264 software decode in a Worker
   * - `inherit` — use the global default from settings
   */
  frontendRenderer?:
    | "inherit"
    | "auto"
    | "canvas2d"
    | "webgl"
    | "webgpu"
    | "offscreen-worker"
    | "webcodecs-worker"
    | "webcodecs-cpu";

  // ─── Frame Scheduling ──────────────────────────────────────────────
  /**
   * Controls how the frame pipeline schedules render ticks.
   * - `vsync` — requestAnimationFrame (~16ms interval, synced to display refresh)
   * - `low-latency` — MessageChannel.postMessage (~1ms interval, unbound from vsync)
   * - `adaptive` — starts with vsync, switches to low-latency when queue pressure rises
   */
  frameScheduling?: "vsync" | "low-latency" | "adaptive";

  /**
   * Enable triple buffering in the WebGL renderer.
   * Uses ping-pong textures so the GPU never stalls reading a texture
   * that is being written to.  Requires WebGL 2.
   */
  tripleBuffering?: boolean;
}

// ─── Bitmap Codec Negotiation ──────────────────────────────────────

/** Available RDP bitmap codec identifiers */
export const RdpBitmapCodecs = [
  "remotefx", // Microsoft RemoteFX (RFX) — DWT + RLGR entropy coding
  "nscodec", // NSCodec — simple wavelet compression
] as const;
export type RdpBitmapCodec = (typeof RdpBitmapCodecs)[number];

export interface RdpCodecSettings {
  /** Enable bitmap codec negotiation (when false, only raw/RLE bitmaps are used) */
  enableCodecs?: boolean;
  /** Enable RemoteFX (RFX) codec — best quality + compression ratio */
  remoteFx?: boolean;
  /** RemoteFX entropy algorithm: RLGR1 (faster) or RLGR3 (better compression) */
  remoteFxEntropy?: "rlgr1" | "rlgr3";
  /** Enable RDPGFX Dynamic Virtual Channel for H.264 hardware-accelerated decode */
  enableGfx?: boolean;
  /** H.264 decoder preference: auto tries MF hardware first, then openh264 software */
  h264Decoder?: "auto" | "media-foundation" | "openh264";
  /**
   * When true, send raw H.264 NAL units to the frontend for WebCodecs GPU decode
   * instead of decoding on the backend. Requires enableGfx + webcodecs-worker renderer.
   */
  nalPassthrough?: boolean;
}

// ─── CredSSP Oracle Remediation Policy ─────────────────────────────
/** Maps to Windows Group Policy "Encryption Oracle Remediation" */
export const CredsspOracleRemediationPolicies = [
  "force-updated",
  "mitigated",
  "vulnerable",
] as const;
export type CredsspOracleRemediationPolicy =
  (typeof CredsspOracleRemediationPolicies)[number];

/** NLA negotiation enforcement level */
export const NlaModes = ["required", "preferred", "disabled"] as const;
export type NlaMode = (typeof NlaModes)[number];

/** Minimum TLS version */
export const TlsVersions = ["1.0", "1.1", "1.2", "1.3"] as const;
export type TlsVersion = (typeof TlsVersions)[number];

/** CredSSP TSRequest version to advertise */
export const CredsspVersions = [2, 3, 6] as const;
export type CredsspVersion = (typeof CredsspVersions)[number];

export interface RdpSecuritySettings {
  /** Enable TLS security protocol (legacy graphical logon) */
  enableTls?: boolean;
  /** Enable NLA / CredSSP (recommended) */
  enableNla?: boolean;
  /** Master toggle: use CredSSP at all (when false, disables CredSSP entirely) */
  useCredSsp?: boolean;
  /** Auto logon (send credentials in INFO packet) */
  autoLogon?: boolean;
  /** Enable server-side pointer (cursor managed by server) */
  enableServerPointer?: boolean;
  /** Use software rendering for server pointers */
  pointerSoftwareRendering?: boolean;

  // ─── CredSSP Remediation Configuration ──────────────────────────

  /** Encryption Oracle Remediation policy (CVE-2018-0886).
   *  - force-updated: Requires both client and server to be patched
   *  - mitigated: Blocks connections to vulnerable servers (default)
   *  - vulnerable: Allows all connections regardless of patch status */
  credsspOracleRemediation?: CredsspOracleRemediationPolicy;

  /** Allow HYBRID_EX protocol negotiation (Early User Auth Result).
   *  When disabled, only HYBRID is requested. Some servers break with HYBRID_EX. */
  allowHybridEx?: boolean;

  /** Allow automatic fallback from NLA/CredSSP to TLS when NLA fails */
  nlaFallbackToTls?: boolean;

  /** Minimum TLS version for the connection */
  tlsMinVersion?: TlsVersion;

  /** Enable NTLM authentication in CredSSP SSPI negotiation */
  ntlmEnabled?: boolean;

  /** Enable Kerberos authentication in CredSSP SSPI negotiation */
  kerberosEnabled?: boolean;

  /** Enable PKU2U authentication in CredSSP SSPI negotiation */
  pku2uEnabled?: boolean;

  /** Enable Restricted Admin mode (credentials are not sent to the server) */
  restrictedAdmin?: boolean;

  /** Enable Remote Credential Guard (credentials proxied via Kerberos) */
  remoteCredentialGuard?: boolean;

  /** Require server public key validation during CredSSP nonce binding */
  enforceServerPublicKeyValidation?: boolean;

  /** CredSSP TSRequest version to advertise (2, 3, or 6) */
  credsspVersion?: CredsspVersion;

  /** Custom SSPI package list override (e.g. "!kerberos,!pku2u") */
  sspiPackageList?: string;

  /** Server certificate validation mode for the RDP TLS handshake */
  serverCertValidation?: "validate" | "warn" | "ignore";
}

// ─── RDP Gateway ────────────────────────────────────────────────────

/** Gateway authentication methods */
export const GatewayAuthMethods = [
  "ntlm",
  "basic",
  "digest",
  "negotiate",
  "smartcard",
] as const;
export type GatewayAuthMethod = (typeof GatewayAuthMethods)[number];

/** Gateway credential sources */
export const GatewayCredentialSources = [
  "same-as-connection",
  "separate",
  "ask",
] as const;
export type GatewayCredentialSource = (typeof GatewayCredentialSources)[number];

/** Gateway transport modes */
export const GatewayTransportModes = ["auto", "http", "udp"] as const;
export type GatewayTransportMode = (typeof GatewayTransportModes)[number];

export interface RdpGatewaySettings {
  /** Enable RDP Gateway tunnelling */
  enabled?: boolean;
  /** Gateway server hostname or IP */
  hostname?: string;
  /** Gateway server port (default 443) */
  port?: number;
  /** Authentication method for the gateway */
  authMethod?: GatewayAuthMethod;
  /** Where to get credentials for the gateway */
  credentialSource?: GatewayCredentialSource;
  /** Separate gateway username (when credentialSource is 'separate') */
  username?: string;
  /** Separate gateway password (when credentialSource is 'separate') */
  password?: string;
  /** Separate gateway domain (when credentialSource is 'separate') */
  domain?: string;
  /** Bypass gateway for local addresses */
  bypassForLocal?: boolean;
  /** Transport mode: HTTP, UDP, or auto */
  transportMode?: GatewayTransportMode;
  /** Access token for token-based gateway auth (e.g. Azure AD) */
  accessToken?: string;
}

// ─── Hyper-V / Enhanced Session ─────────────────────────────────────

export interface RdpHyperVSettings {
  /** Connect to a Hyper-V VM by ID instead of hostname */
  useVmId?: boolean;
  /** The Hyper-V VM GUID (e.g. "12345678-abcd-...") */
  vmId?: string;
  /** Enable Hyper-V Enhanced Session Mode (VMBus channel) */
  enhancedSessionMode?: boolean;
  /** Hyper-V host server address (required when using VM ID) */
  hostServer?: string;
}

// ─── Connection Negotiation & Auto-detect ───────────────────────────

/** Negotiation strategies for auto-detect */
export const NegotiationStrategies = [
  "auto", // Try all combos automatically
  "nla-first", // NLA/CredSSP → TLS → plain
  "tls-first", // TLS → NLA/CredSSP → plain
  "nla-only", // Only NLA/CredSSP, fail if unavailable
  "tls-only", // Only TLS, no CredSSP
  "plain-only", // No TLS, no CredSSP (extremely insecure)
] as const;
export type NegotiationStrategy = (typeof NegotiationStrategies)[number];

export interface RdpNegotiationSettings {
  /** Enable auto-detect: automatically try different negotiation strategies */
  autoDetect?: boolean;
  /** Negotiation strategy / order of protocols to attempt */
  strategy?: NegotiationStrategy;
  /** Maximum number of retry attempts during auto-detect */
  maxRetries?: number;
  /** Delay between retry attempts in ms */
  retryDelayMs?: number;
  /** Load balancing info string (RDP routing token / cookie sent during X.224) */
  loadBalancingInfo?: string;
  /** Use routing token format for load balancing (vs. cookie format) */
  useRoutingToken?: boolean;
}

export interface RdpAdvancedSettings {
  /** What happens when the tab is closed: disconnect, detach (background), ask, or inherit global */
  sessionClosePolicy?: "disconnect" | "detach" | "ask" | "global";
  /** Client name reported to server (max 15 chars) */
  clientName?: string;
  /** Client build number */
  clientBuild?: number;
  /** Read timeout in ms for the PDU read loop (affects responsiveness vs CPU) */
  readTimeoutMs?: number;
  /** Full-frame sync interval (emit complete framebuffer every N frames) */
  fullFrameSyncInterval?: number;
  /** Maximum consecutive PDU errors before disconnecting */
  maxConsecutiveErrors?: number;
  /** Stats emission interval in seconds */
  statsIntervalSecs?: number;
}

export interface RdpTcpSettings {
  /** TCP connect timeout in seconds */
  connectTimeoutSecs?: number;
  /** Enable TCP_NODELAY (Nagle's algorithm disabled) */
  nodelay?: boolean;
  /** Enable TCP keep-alive */
  keepAlive?: boolean;
  /** TCP keep-alive interval in seconds (only when keepAlive is true) */
  keepAliveIntervalSecs?: number;
  /** Socket receive buffer size in bytes */
  recvBufferSize?: number;
  /** Socket send buffer size in bytes */
  sendBufferSize?: number;
}

/** Default RDP settings for new connections */
export const DEFAULT_RDP_SETTINGS: RDPConnectionSettings = {
  display: {
    width: 1920,
    height: 1080,
    resizeToWindow: true,
    colorDepth: 32,
    desktopScaleFactor: 100,
    lossyCompression: true,
    magnifierEnabled: false,
    magnifierZoom: 3,
    smartSizing: false,
  },
  audio: {
    playbackMode: "local",
    recordingMode: "disabled",
    audioQuality: "dynamic",
  },
  input: {
    mouseEnabled: true,
    keyboardEnabled: true,
    mouseMode: "absolute",
    keyboardLayout: 0x0409,
    keyboardType: "ibm-enhanced",
    keyboardFunctionKeys: 12,
    imeFileName: "",
    enableUnicodeInput: true,
    autoDetectLayout: true,
    inputPriority: "realtime",
    batchIntervalMs: 16,
    scrollSpeed: 1.0,
    smoothScroll: true,
    localCursor: "local",
  },
  deviceRedirection: {
    clipboard: true,
    clipboardDirection: "bidirectional",
    printerOutputMode: "spool-file",
    driveRedirection: false,
    drives: [],
    printers: false,
    ports: false,
    smartCards: false,
    webAuthn: false,
    videoCapture: false,
    usbDevices: false,
    audioInput: false,
  },
  performance: {
    disableWallpaper: true,
    disableFullWindowDrag: true,
    disableMenuAnimations: true,
    disableTheming: false,
    disableCursorShadow: true,
    disableCursorSettings: false,
    enableFontSmoothing: true,
    enableDesktopComposition: false,
    persistentBitmapCaching: false,
    connectionSpeed: "broadband-high",
    frameRateLimitEnabled: false,
    targetFps: 0,
    frameBatching: true,
    frameBatchIntervalMs: 33,
    codecs: {
      enableCodecs: true,
      remoteFx: true,
      remoteFxEntropy: "rlgr3",
      enableGfx: false,
      h264Decoder: "auto",
    },
    renderBackend: "webview",
    frontendRenderer: "auto",
    frameScheduling: "adaptive",
    tripleBuffering: true,
  },
  security: {
    enableTls: true,
    enableNla: true,
    useCredSsp: true,
    autoLogon: false,
    enableServerPointer: true,
    pointerSoftwareRendering: true,
  },
  gateway: {
    enabled: false,
    hostname: "",
    port: 443,
    authMethod: "ntlm",
    credentialSource: "same-as-connection",
    bypassForLocal: true,
    transportMode: "auto",
  },
  hyperv: {
    useVmId: false,
    vmId: "",
    enhancedSessionMode: false,
    hostServer: "",
  },
  negotiation: {
    autoDetect: false,
    strategy: "nla-first",
    maxRetries: 3,
    retryDelayMs: 1000,
    loadBalancingInfo: "",
    useRoutingToken: false,
  },
  advanced: {
    clientName: "SortOfRemoteNG",
    clientBuild: 0,
    readTimeoutMs: 16,
    fullFrameSyncInterval: 300,
    maxConsecutiveErrors: 50,
    statsIntervalSecs: 1,
  },
  tcp: {
    connectTimeoutSecs: 10,
    nodelay: true,
    keepAlive: true,
    keepAliveIntervalSecs: 60,
    recvBufferSize: 262144,
    sendBufferSize: 262144,
  },
};

/**
 * Types of tunnel/proxy layers that can be chained
 */
export type TunnelType =
  | "proxy" // HTTP/HTTPS/SOCKS proxy
  | "ssh-tunnel" // SSH port forwarding
  | "ssh-jump" // SSH jump host (ProxyJump - modern method)
  | "ssh-proxycmd" // SSH ProxyCommand (nc/ncat/socat style)
  | "ssh-stdio" // SSH ProxyUseFdpass/stdio forwarding
  | "openvpn" // OpenVPN tunnel
  | "wireguard" // WireGuard tunnel
  | "pptp" // Windows RAS PPTP tunnel (platform capability gated)
  | "l2tp" // L2TP/IPsec tunnel (platform capability gated)
  | "ikev2" // IKEv2 tunnel
  | "ipsec" // Native IPsec tunnel
  | "sstp" // Secure Socket Tunneling Protocol
  | "softether" // Declared for import compatibility; runtime is unsupported
  | "shadowsocks" // Shadowsocks proxy
  | "tor" // Tor network
  | "i2p" // I2P network
  | "stunnel" // SSL/TLS tunnel
  | "chisel" // Chisel HTTP tunnel
  | "ngrok" // ngrok tunnel
  | "cloudflared" // Cloudflare tunnel
  | "tailscale" // Tailscale mesh
  | "zerotier"; // ZeroTier network

/**
 * SSH chaining method - how this node connects through the chain
 */
export type SSHChainingMethod =
  | "proxyjump" // Modern -J / ProxyJump (recommended)
  | "proxycommand" // Classic ProxyCommand with nc/ncat/socat
  | "nested-ssh" // Nested SSH commands (ssh -t host1 ssh host2)
  | "local-forward" // Local port forwarding (-L)
  | "dynamic-socks" // Dynamic SOCKS proxy (-D)
  | "stdio" // stdio forwarding via ProxyUseFdpass
  | "agent-forward"; // SSH agent forwarding (-A)

/**
 * Dynamic chaining strategy for the entire chain
 */
export type DynamicChainingStrategy =
  | "strict" // All hops must succeed in order
  | "dynamic" // Try hops dynamically, skip failed ones
  | "random" // Randomize hop order (for anonymity)
  | "round-robin" // Rotate through available paths
  | "failover" // Use backup path on failure
  | "load-balance"; // Distribute across multiple paths

/**
 * Configuration for dynamic/mixed chaining at the chain level
 */
export interface ChainDynamicsConfig {
  strategy: DynamicChainingStrategy;
  // For failover: alternative chains to try
  fallbackChainIds?: string[];
  // For random: seed or deterministic randomization
  randomSeed?: number;
  // For round-robin/load-balance: weights per path
  pathWeights?: Record<string, number>;
  // Timeout per hop before trying next (ms)
  hopTimeoutMs?: number;
  // Max retries per hop
  maxRetriesPerHop?: number;
  // Whether to reuse established connections
  reuseConnections?: boolean;
  // Keep-alive settings
  keepAliveIntervalMs?: number;
}

/**
 * A single layer in a tunnel chain.
 * Layers are processed in order - first layer is the outermost (connects first).
 */
export interface TunnelChainLayer {
  id: string;
  type: TunnelType;
  enabled: boolean;
  name?: string; // Descriptive name for this layer
  tunnelProfileId?: string; // Reference to a SavedTunnelProfile

  // Common settings
  localBindHost?: string; // Local address to bind (default: 127.0.0.1)
  localBindPort?: number; // Local port to bind (0 = auto-assign)

  // Per-node chaining method selection (for SSH-based layers)
  sshChainingMethod?: SSHChainingMethod;

  // Per-node chain dynamics override
  nodeChainConfig?: {
    // Skip this node if it fails (for dynamic chaining)
    skipOnFailure?: boolean;
    // Retry count for this specific node
    retryCount?: number;
    // Timeout override for this node (ms)
    timeoutMs?: number;
    // Weight for load-balancing
    weight?: number;
    // Whether this is a backup node (only used in failover)
    isBackup?: boolean;
    // Priority (lower = higher priority)
    priority?: number;
  };

  // Proxy settings (type: 'proxy' | 'shadowsocks')
  proxy?: {
    proxyType: "http" | "https" | "socks4" | "socks5" | "http-connect";
    host: string;
    port: number;
    username?: string;
    password?: string;
    // Shadowsocks-specific
    method?: string; // Encryption method
    plugin?: string; // Plugin name
    pluginOpts?: string; // Plugin options
  };

  // SSH tunnel settings (type: 'ssh-tunnel' | 'ssh-jump' | 'ssh-proxycmd' | 'ssh-stdio')
  sshTunnel?: {
    // Reference to an existing SSH connection, or inline config
    connectionId?: string;
    ownerDatabaseId?: string;
    authMethod?: "password" | "key";
    // Inline SSH config (used if connectionId not set)
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    privateKey?: string;
    passphrase?: string;
    // Forwarding config
    forwardType: "local" | "remote" | "dynamic";
    remoteHost?: string; // Target host (from SSH server's perspective)
    remotePort?: number; // Target port
    // Jump host specific (ProxyJump -J)
    jumpTargetHost?: string;
    jumpTargetPort?: number;
    // Multiple jump hosts in sequence (host1,host2,host3)
    jumpHosts?: Array<{
      host: string;
      port?: number;
      username?: string;
      connectionId?: string;
      ownerDatabaseId?: string;
    }>;
    // ProxyCommand configuration (old-school chaining)
    proxyCommand?: {
      // Full command template (%h = host, %p = port, %r = user)
      command?: string;
      // Or use built-in templates
      template?: "nc" | "ncat" | "socat" | "connect" | "corkscrew" | "custom";
      // Proxy host for templates
      proxyHost?: string;
      proxyPort?: number;
      proxyUsername?: string;
      proxyPassword?: string;
      proxyType?: "http" | "socks4" | "socks5";
    };
    // Nested SSH command (ssh -t host1 ssh host2)
    nestedSsh?: {
      intermediateHosts: Array<{
        host: string;
        port?: number;
        username?: string;
        connectionId?: string;
        // Whether to allocate TTY (-t)
        allocateTty?: boolean;
      }>;
    };
    // Agent forwarding
    agentForwarding?: boolean;
    // Compression
    compression?: boolean;
    // Keep-alive
    serverAliveInterval?: number;
    serverAliveCountMax?: number;
    // Strict host key checking
    strictHostKeyChecking?: "yes" | "no" | "ask" | "accept-new";
  };

  // Saved VPN profile reference and optional provider-specific display data.
  vpn?: {
    configId?: string; // Reference to saved VPN config
    configFile?: string; // Path to config file
    // Inline config options
    serverHost?: string;
    serverPort?: number;
    protocol?: "udp" | "tcp";
    // WireGuard-specific
    privateKey?: string;
    publicKey?: string;
    presharedKey?: string;
    allowedIPs?: string[];
    endpoint?: string;
    persistentKeepalive?: number;
  };

  // Generic tunnel settings (tor, i2p, stunnel, chisel, ngrok, cloudflared)
  tunnel?: {
    configPath?: string;
    serverUrl?: string;
    authToken?: string;
    subdomain?: string;
    region?: string;
    extraArgs?: string[];
  };

  // Mesh network settings (type: 'tailscale' | 'zerotier')
  mesh?: {
    networkId?: string;
    authKey?: string;
    targetNodeId?: string;
    targetIP?: string;
    targetPort?: number;
  };

  // Runtime state (not persisted)
  status?: "disconnected" | "connecting" | "connected" | "error";
  actualLocalPort?: number; // Actual bound port if auto-assigned
  error?: string;
}

/**
 * Helper to create a simple SSH tunnel chain layer
 */
export function createSSHTunnelLayer(
  connectionId: string,
  remoteHost: string,
  remotePort: number,
  localPort?: number,
): TunnelChainLayer {
  return {
    id: crypto.randomUUID(),
    type: "ssh-tunnel",
    enabled: true,
    localBindPort: localPort,
    sshTunnel: {
      connectionId,
      forwardType: "local",
      remoteHost,
      remotePort,
    },
  };
}

/**
 * Helper to create a proxy chain layer
 */
export function createProxyLayer(
  proxyType: "http" | "https" | "socks4" | "socks5",
  host: string,
  port: number,
  username?: string,
  password?: string,
): TunnelChainLayer {
  return {
    id: crypto.randomUUID(),
    type: "proxy",
    enabled: true,
    proxy: {
      proxyType,
      host,
      port,
      username,
      password,
    },
  };
}

/**
 * Helper to create an SSH jump host layer
 */
export function createSSHJumpLayer(
  connectionId: string,
  targetHost: string,
  targetPort: number,
): TunnelChainLayer {
  return {
    id: crypto.randomUUID(),
    type: "ssh-jump",
    enabled: true,
    sshTunnel: {
      connectionId,
      forwardType: "local",
      jumpTargetHost: targetHost,
      jumpTargetPort: targetPort,
    },
  };
}

export const MAX_SESSION_VPN_LEASE_BINDINGS = 32;

export interface SessionVpnLeaseBinding {
  /** Opaque owner passed to the native VPN lease manager. */
  ownerId: string;
  /** Exact native SSH/RDP actor whose lifetime protects this lease. */
  backendSessionId: string;
  protocol: "ssh" | "rdp";
  /**
   * `backend-closed` is durable proof that owner release may be retried without
   * closing a replacement actor. `cleanup-pending` means the actor close failed.
   */
  status: "active" | "cleanup-pending" | "backend-closed";
}

export type SessionVpnLeaseReleaseTombstone = Pick<
  SessionVpnLeaseBinding,
  "ownerId" | "backendSessionId" | "protocol"
>;

export type SessionVpnLeaseCleanupProof =
  | ({ kind: "binding" } & SessionVpnLeaseBinding)
  | ({ kind: "release-tombstone" } & SessionVpnLeaseReleaseTombstone);

/**
 * Exact cleanup evidence that could not fit the normal bounded ownership
 * arrays. Any populated quarantine is fail-closed until cleanup/manual repair.
 */
export interface SessionVpnLeaseCleanupQuarantine {
  proofs: SessionVpnLeaseCleanupProof[];
  /** Some additional proof could not be represented even in quarantine. */
  proofIncomplete: boolean;
}

export interface ConnectionSession {
  id: string;
  /** Per-tab tint override. Absent tabs inherit their configured color. */
  tabColor?: string;
  /** Explicit opening intent (e.g. Ctrl/middle-click); only consulted for a new tab. */
  openInBackground?: boolean;
  connectionId: string;
  name: string;
  status:
    "connecting" | "connected" | "disconnected" | "error" | "reconnecting";
  startTime: Date;
  lastActivity?: Date;
  protocol: string;
  hostname: string;

  /** UI-only tool targets: logical IDs, never native handles or credentials. */
  rdpInternals?: {
    sessionId: string;
    section: "diagnostics" | "settings";
  };
  recordingPlayer?: { recordingId: string };
  /** Private editor navigation only; secrets remain in the mounted editor. */
  credentialEditor?: import("../security/credentialEditor").CredentialEditorRequest;
  /** Non-secret navigation request for the consolidated Session Manager tool. */
  sessionManagerView?: {
    view: "sessions" | "action-log";
    requestId: string;
  };

  /**
   * Safe dependency snapshot for reconnect/detach. Runtime hosts, credentials,
   * and raw transport configs must never be persisted on the session.
   */
  networkPath?: {
    version: 1;
    transports: string[];
    connectionIds: string[];
  };

  // Tab Layout
  layout?: {
    x: number;
    y: number;
    width: number;
    height: number;
    zIndex: number;
    isDetached: boolean;
    windowId?: string;
  };

  // Backend session handles
  backendSessionId?: string;
  shellId?: string;
  /** Monotonic version for cross-window native actor/VPN ownership state. */
  lifecycleRevision?: number;
  /** Monotonic native actor generation; cleanup of A cannot supersede live B. */
  lifecycleActorGeneration?: number;
  /** Last lifecycle writer (main or detached window label) for tie-breaking. */
  lifecycleWriterId?: string;
  /** In-process reservation identity; never persisted or sent over window IPC. */
  lifecycleActorReservationId?: number;
  /**
   * Primary opaque backend owner token for an SSH/RDP session's machine-wide
   * VPN lease. Kept for compatibility with persisted sessions created before
   * multi-owner cleanup tracking was introduced.
   */
  vpnLeaseOwnerId?: string;
  /**
   * Every distinct VPN owner still associated with this native session. This
   * bounded snapshot keeps failed handoff cleanup retryable across view
   * unmounts and Session Manager actions.
   */
  vpnLeaseOwnerIds?: string[];
  /**
   * Durable backend-to-owner correlation for safe cleanup across reloads,
   * detached windows, failed stale attempts, and Session Manager retries.
   * The list is bounded by {@link MAX_SESSION_VPN_LEASE_BINDINGS}.
   */
  vpnLeaseBindings?: SessionVpnLeaseBinding[];
  /** Bounded exact release proofs that prevent stale windows resurrecting leases. */
  vpnLeaseReleaseTombstones?: SessionVpnLeaseReleaseTombstone[];
  /** Fail-closed overflow ledger for exact VPN cleanup/release evidence. */
  vpnLeaseCleanupQuarantine?: SessionVpnLeaseCleanupQuarantine;

  // Zoom level
  zoomLevel?: number;

  // Terminal buffer for detach/reattach preservation
  terminalBuffer?: string;

  // Performance Metrics
  metrics?: {
    connectionTime: number;
    dataTransferred?: number;
    latency?: number;
    throughput?: number;
    packetLoss?: number;
    jitter?: number;
  };

  // Tab Grouping
  group?: string;
  /** Tab group ID (sessions with same tabGroupId are visually grouped) */
  tabGroupId?: string;
  /** A Recycle Bin tool tab is pinned to one database and never switches it. */
  connectionRecycleBin?: { databaseId: string };
  /** Private document contents never enter session metadata. */
  documentsWorkspace?: {
    /** Omitted for legacy database tabs. */
    scope?: "app" | "database";
    databaseId: string;
    parentFolderId?: string;
    documentId?: string;
    create?: boolean;
    requestId: string;
  };
  /** New editor draft destination only; never a saved endpoint or inherited credentials. */
  connectionEditorInitialParentId?: string;
  /** Runtime owning database, captured at creation; never inferred on viewer remount. */
  ownerDatabaseId?: string;
  /** Explicit reattachment cannot silently create a new native connection. */
  reattachOnly?: boolean;

  // Reconnection
  reconnectAttempts?: number;
  maxReconnectAttempts?: number;

  // Error detail (shown on error screens when available)
  errorMessage?: string;

  // Integration-backed tabs can carry their source connection settings into the panel.
  integration?: IntegrationConnectionLaunchSettings;
}

export interface TabGroup {
  id: string;
  name: string;
  color: string;
  collapsed?: boolean;
}

export type TabLayoutMode =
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

export interface TabLayout {
  mode: TabLayoutMode;
  /** Custom grid dimensions, only meaningful when mode === 'customGrid'. */
  customCols?: number;
  customRows?: number;
  sessions: {
    sessionId: string;
    position: {
      x: number;
      y: number;
      width: number;
      height: number;
    };
  }[];
}

export interface ConnectionFilter {
  searchTerm: string;
  protocols: string[];
  tags: string[];
  colorTags: string[];
  showRecent: boolean;
  showFavorites: boolean;
  status?: "online" | "offline" | "unknown";
  groupBy?: "none" | "protocol" | "status" | "hostname" | "colorTag";
  sortBy?:
    | "name"
    | "protocol"
    | "hostname"
    | "createdAt"
    | "updatedAt"
    | "recentlyUsed"
    | "custom";
  sortDirection?: "asc" | "desc";
}

export interface StorageSettings {
  isEncrypted: boolean;
  hasPassword: boolean;
}

export interface ConnectionStatus {
  connectionId: string;
  status: "online" | "offline" | "checking" | "unknown" | "timeout" | "error";
  lastChecked: Date;
  responseTime?: number;
  error?: string;
}

export interface DiscoveredHost {
  ip: string;
  hostname?: string;
  openPorts: number[];
  services: DiscoveredService[];
  responseTime: number;
  macAddress?: string;
  reachability?: "responsive" | "unresponsive" | "unavailable" | "not-checked";
  discoveryProbes?: Array<{
    method: string;
    status: "responsive" | "unresponsive" | "unavailable";
    elapsedMs: number;
    error?: string;
  }>;
}

export interface DiscoveredService {
  port: number;
  protocol: string;
  service: string;
  version?: string;
  banner?: string;
  product?: string;
  detection?: "identified" | "port-hint" | "unknown";
  evidence?: string;
  identificationError?: string;
}

export interface FileTransferSession {
  id: string;
  connectionId: string;
  type: "upload" | "download";
  localPath: string;
  remotePath: string;
  progress: number;
  status: "pending" | "active" | "completed" | "error" | "cancelled";
  error?: string;
  startTime: Date;
  endTime?: Date;
  totalSize: number;
  transferredSize: number;
}

export interface SecurityQuestion {
  question: string;
  answer: string;
}

export interface RecoveryInfo {
  phone?: string;
  alternativeEmail?: string;
  alternativePhone?: string;
  alternativeEquipment?: string;
  seedPhrase?: string;
}

export interface ConnectionDatabase {
  id: string;
  name: string;
  description?: string;
  isEncrypted: boolean;
  /** Native-coordinated password generation; absent for legacy databases. */
  securityRevision?: string;
  /** Native managed inner container; never reinterpret as a legacy password envelope. */
  protectionFormat?: "sorng-db";
  createdAt: string;
  updatedAt: string;
  lastAccessed: string;
}
