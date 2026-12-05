import {
  Cloud,
  FileText,
  KeyRound,
  Settings2,
  Tag,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { RAW_SOCKET_CONNECTION_EDITOR_SEARCH_DESCRIPTOR } from "../../connectionEditor/rawSocket/searchMetadata";
import { RLOGIN_CONNECTION_EDITOR_SEARCH_DESCRIPTORS } from "../../connectionEditor/rloginOptions/searchMetadata";
import { POWERSHELL_REMOTING_CONNECTION_EDITOR_SEARCH_DESCRIPTOR } from "../../connectionEditor/powerShellRemoting/searchMetadata";
import { normalizeArdSettings } from "../../../types/protocols/ard";
import { isEndpointFreeGoogleService } from "../../../utils/connection/googleServiceAddressPolicy";
import {
  HTTP_APPLICATION_PROFILES,
  HTTP_APPLICATION_CATEGORIES,
  getFirstPartyGoogleHostedApplicationUrl,
} from "../../../utils/connection/httpApplicationProfiles";

export type ConnectionEditorTabId =
  "general" | "authentication" | "protocol" | "behavior" | "organize" | "notes";

export type ConnectionEditorExpandableSectionId = "advanced";

export type ConnectionEditorProtocolSubtabId =
  | "connection"
  | "application"
  | "favorites"
  | "authentication"
  | "two-factor"
  | "typing"
  | "security"
  | "display-input"
  | "audio-input"
  | "performance"
  | "browser"
  | "privacy"
  | "automation"
  | "management"
  | "resources"
  | "network-path"
  | "network"
  | "advanced"
  | "provider"
  | "terminal"
  | "recovery";

export interface ConnectionEditorTabDescriptor {
  id: ConnectionEditorTabId;
  label: string;
  icon: LucideIcon;
  connectionOnly?: boolean;
}

export interface ConnectionEditorSearchFieldDescriptor {
  id: string;
  label: string;
  keywords?: readonly string[];
  copy?: readonly string[];
  optionText?: readonly string[];
  valuePaths?: readonly string[];
  focusId?: string;
  connectionOnly?: boolean;
  groupOnly?: boolean;
  protocols?: readonly string[];
  protocolPrefixes?: readonly string[];
  excludedProtocols?: readonly string[];
  protocolSubtabId?: ConnectionEditorProtocolSubtabId;
  visibleWhen?: (formData: Readonly<Record<string, unknown>>) => boolean;
}

export interface ConnectionEditorSearchDescriptor {
  id: string;
  tabId: ConnectionEditorTabId;
  label: string;
  keywords: readonly string[];
  copy?: readonly string[];
  fields: readonly ConnectionEditorSearchFieldDescriptor[];
  dynamicFields?: (
    formData: Readonly<Record<string, unknown>>,
  ) => readonly ConnectionEditorSearchFieldDescriptor[];
  connectionOnly?: boolean;
  expandableSectionId?: ConnectionEditorExpandableSectionId;
}

export interface ConnectionEditorSearchNavigationHandlers {
  activateTab: (tabId: ConnectionEditorTabId) => void;
  activateProtocolSubtab?: (subtabId: ConnectionEditorProtocolSubtabId) => void;
  expandSection?: (sectionId: ConnectionEditorExpandableSectionId) => void;
  focusField?: (
    fieldId: string,
    sectionId: string,
    fieldLabel?: string,
  ) => void;
}

export const CONNECTION_EDITOR_TABS = [
  { id: "general", label: "Basics", icon: Settings2 },
  {
    id: "authentication",
    label: "Authentication",
    icon: KeyRound,
    connectionOnly: true,
  },
  { id: "protocol", label: "Protocol", icon: Cloud, connectionOnly: true },
  { id: "behavior", label: "Behavior", icon: Zap, connectionOnly: true },
  { id: "organize", label: "Organize", icon: Tag },
  { id: "notes", label: "Notes", icon: FileText },
] as const satisfies readonly ConnectionEditorTabDescriptor[];

type SearchFormData = Readonly<Record<string, unknown>>;

export const PROTOCOL_SEARCH_FIELD_SUBTABS: Readonly<
  Record<string, ConnectionEditorProtocolSubtabId>
> = {
  "network-path": "network-path",
  "ssh-username": "authentication",
  "ssh-authentication": "authentication",
  "ssh-host-key-trust": "authentication",
  "ssh-known-hosts": "authentication",
  "ssh-password": "authentication",
  "ssh-private-key": "authentication",
  "ssh-connection-timing": "connection",
  "http-authentication": "authentication",
  "http-basic-username": "authentication",
  "http-basic-password": "authentication",
  "http-realm": "authentication",
  "http-custom-headers": "authentication",
  "http-tls": "security",
  "http-trust-policy": "security",
  "http-auto-login": "authentication",
  "http-auto-login-selectors": "authentication",
  "http-bookmarks": "favorites",
  "session-favorites": "favorites",
  "rdp-target-os": "connection",
  "rdp-domain": "connection",
  "rdp-display": "display-input",
  "rdp-audio": "audio-input",
  "rdp-input": "audio-input",
  "rdp-devices": "resources",
  "rdp-performance": "performance",
  "rdp-security": "security",
  "rdp-gateway": "network",
  "rdp-tcp": "network",
  "rdp-hyper-v": "advanced",
  "rdp-negotiation": "advanced",
  "rdp-advanced": "advanced",
  "winrm-options": "network",
  "cloud-gcp": "provider",
  "cloud-azure": "provider",
  "cloud-digital-ocean": "provider",
  "two-factor": "two-factor",
  "backup-codes": "recovery",
  "security-questions": "recovery",
  "recovery-information": "recovery",
};

export function getConnectionEditorProtocolSubtabId(
  field: ConnectionEditorSearchFieldDescriptor,
  formData: SearchFormData,
): ConnectionEditorProtocolSubtabId | undefined {
  if (field.protocolSubtabId) return field.protocolSubtabId;
  if (field.id === "winrm-options" && formData.protocol === "rdp") {
    return "management";
  }
  if (field.id === "winrm-options" && formData.protocol === "winrm") {
    return "connection";
  }
  return PROTOCOL_SEARCH_FIELD_SUBTABS[field.id];
}

const getExchangeEnvironment = (formData: SearchFormData): unknown =>
  (
    (formData.integration as Record<string, unknown> | undefined)
      ?.providerFields as Record<string, unknown> | undefined
  )?.environment;

const showsExchangeOnlineFields = (formData: SearchFormData): boolean =>
  getExchangeEnvironment(formData) !== "onPremises";

const showsExchangeOnPremisesFields = (formData: SearchFormData): boolean => {
  const environment = getExchangeEnvironment(formData);
  return environment === "onPremises" || environment === "hybrid";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const getArdSettings = (formData: SearchFormData) =>
  normalizeArdSettings(formData.ardSettings);

const getArdCrossPlatformFallback = (formData: SearchFormData) =>
  getArdSettings(formData).crossPlatformFallback;

const usesAppleAccountNative = (formData: SearchFormData): boolean =>
  getArdSettings(formData).authMode === "appleAccountNative";

const usesArdCrossPlatformFallback = (formData: SearchFormData): boolean =>
  usesAppleAccountNative(formData) &&
  getArdCrossPlatformFallback(formData).enabled;

const behaviorValueField = ({
  id,
  label,
  path,
  focusId = "behavior-automation",
  copy,
  optionText,
}: {
  id: string;
  label: string;
  path?: string;
  focusId?: string;
  copy?: readonly string[];
  optionText?: readonly string[];
}): ConnectionEditorSearchFieldDescriptor => ({
  id,
  label,
  focusId,
  copy,
  optionText,
  valuePaths: path ? [path] : undefined,
});

const getBehaviorAutomationFields = (
  formData: SearchFormData,
): readonly ConnectionEditorSearchFieldDescriptor[] => {
  const automation = formData.behaviorAutomation;
  if (!isRecord(automation) || automation.version !== 1) return [];
  const rules = Array.isArray(automation.rules) ? automation.rules : [];
  const fields: ConnectionEditorSearchFieldDescriptor[] = [];

  rules.forEach((ruleValue, ruleIndex) => {
    if (!isRecord(ruleValue)) return;
    const ruleNumber = ruleIndex + 1;
    const ruleId =
      typeof ruleValue.id === "string" && ruleValue.id
        ? ruleValue.id
        : String(ruleNumber);
    const rulePath = `behaviorAutomation.rules.${ruleIndex}`;
    fields.push(
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-name`,
        focusId: `behavior-rule-${ruleId}-name`,
        label: `Rule ${ruleNumber} name`,
        path: `${rulePath}.name`,
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-event`,
        label: `Rule ${ruleNumber} event`,
        path: `${rulePath}.event`,
        optionText: [
          "Connected",
          "Disconnected",
          "Connection failed",
          "Reconnecting",
          "Reconnected",
          "Session closed",
          "Window focused",
          "Window blurred",
          "Window minimized",
          "Window restored",
          "Window close requested",
          "Window closed",
        ],
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-reasons`,
        label: "Reasons (optional — none means every reason)",
        path: `${rulePath}.when.reasons`,
        optionText: [
          "User requested",
          "Network error",
          "Authentication failed",
          "Timeout",
          "Remote closed",
          "Application shutdown",
        ],
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-window-kinds`,
        label: "Window kinds (optional — none means main and detached)",
        path: `${rulePath}.when.windowKinds`,
        optionText: ["Main window", "Detached windows"],
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-delay`,
        label: `Rule ${ruleNumber} delay (ms)`,
        copy: ["Delay before actions (ms)"],
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-cooldown`,
        label: `Rule ${ruleNumber} cooldown (ms)`,
        copy: ["Cooldown after execution (ms)"],
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-once`,
        label: `Rule ${ruleNumber} once per session`,
        copy: ["Run once per session"],
      }),
      behaviorValueField({
        id: `automation-rule-${ruleNumber}-stop-on-error`,
        label: `Rule ${ruleNumber} stop on action error`,
        copy: ["Stop remaining actions after an error"],
      }),
    );

    const actions = Array.isArray(ruleValue.actions) ? ruleValue.actions : [];
    actions.forEach((actionValue, actionIndex) => {
      if (!isRecord(actionValue)) return;
      const actionNumber = actionIndex + 1;
      const actionPath = `${rulePath}.actions.${actionIndex}`;
      const prefix = `behavior-rule-${ruleNumber}-action-${actionNumber}`;
      fields.push(
        behaviorValueField({
          id: `automation-rule-${ruleNumber}-action-${actionNumber}-type`,
          label: `Action ${actionNumber} type`,
          path: `${actionPath}.type`,
          optionText: [
            "Show notification",
            "Write log entry",
            "Reconnect",
            "Run saved script",
            "Focus session and owning window",
            "Close session tab",
            "Set owning window state",
          ],
        }),
      );

      if (actionValue.type === "notify") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-title`,
            focusId: `${prefix}-title`,
            label: `Action ${actionNumber} notification title`,
            path: `${actionPath}.title`,
          }),
          behaviorValueField({
            id: `${prefix}-level`,
            label: `Action ${actionNumber} notification level`,
            path: `${actionPath}.level`,
            optionText: ["Information", "Warning", "Error"],
          }),
          behaviorValueField({
            id: `${prefix}-message`,
            focusId: `${prefix}-message`,
            label: `Action ${actionNumber} notification message`,
            path: `${actionPath}.message`,
          }),
          behaviorValueField({
            id: `${prefix}-sound`,
            label: `Action ${actionNumber} notification sound`,
            path: `${actionPath}.sound`,
            optionText: ["Use global setting", "Sound on", "Silent"],
          }),
        );
      } else if (actionValue.type === "writeLog") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-log-message`,
            focusId: `${prefix}-log-message`,
            label: `Action ${actionNumber} log message`,
            path: `${actionPath}.message`,
          }),
          behaviorValueField({
            id: `${prefix}-log-level`,
            label: `Action ${actionNumber} log level`,
            path: `${actionPath}.level`,
            optionText: ["Information", "Warning", "Error"],
          }),
        );
      } else if (actionValue.type === "reconnect") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-reconnect-delay`,
            focusId: `${prefix}-reconnect-delay`,
            label: `Action ${actionNumber} reconnect delay (ms)`,
          }),
          behaviorValueField({
            id: `${prefix}-reconnect-attempts`,
            focusId: `${prefix}-reconnect-attempts`,
            label: `Action ${actionNumber} maximum attempts`,
            copy: ["0 prevents the action from starting a retry."],
          }),
          behaviorValueField({
            id: `${prefix}-reconnect-backoff`,
            label: `Action ${actionNumber} reconnect backoff`,
            path: `${actionPath}.backoff`,
            optionText: ["Fixed delay", "Exponential delay"],
          }),
        );
      } else if (actionValue.type === "runCustomScript") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-script`,
            label: `Action ${actionNumber} saved script`,
            path: `${actionPath}.scriptId`,
            copy: ["Saved script", "Select a saved script"],
          }),
          behaviorValueField({
            id: `${prefix}-script-timeout`,
            focusId: `${prefix}-script-timeout`,
            label: `Action ${actionNumber} script timeout (ms)`,
          }),
        );
      } else if (actionValue.type === "focusSession") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-restore-minimized`,
            label: `Action ${actionNumber} restore minimized window`,
            path: `${actionPath}.restoreIfMinimized`,
            copy: ["Restore the owning window if minimized"],
          }),
          behaviorValueField({
            id: `${prefix}-raise-window`,
            label: `Action ${actionNumber} raise owning window`,
            path: `${actionPath}.raiseWindow`,
            copy: ["Raise and focus the owning window"],
          }),
        );
      } else if (actionValue.type === "closeTab") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-close-policy`,
            label: `Action ${actionNumber} close policy`,
            copy: [
              "Uses the existing close confirmation, disconnect, and cleanup policy.",
            ],
          }),
        );
      } else if (actionValue.type === "setOwningWindowState") {
        fields.push(
          behaviorValueField({
            id: `${prefix}-window-state`,
            label: `Action ${actionNumber} owning window state`,
            path: `${actionPath}.state`,
            optionText: ["Focused", "Minimized", "Restored"],
          }),
        );
      }
    });
  });

  return fields;
};

const nativeDisplayField = (
  protocol: "spice" | "xdmcp" | "x2go" | "nx",
  id: string,
  label: string,
  protocolSubtabId: ConnectionEditorProtocolSubtabId,
  options: Omit<
    ConnectionEditorSearchFieldDescriptor,
    "id" | "label" | "protocols" | "protocolSubtabId"
  > = {},
): ConnectionEditorSearchFieldDescriptor => ({
  id,
  label,
  protocols: [protocol],
  protocolSubtabId,
  ...options,
});

const NATIVE_DISPLAY_CONNECTION_EDITOR_FIELDS = [
  nativeDisplayField(
    "spice",
    "spice-proxy-uri",
    "SPICE HTTP CONNECT proxy URI",
    "connection",
    {
      keywords: ["proxy", "http connect", "dedicated spice proxy"],
      valuePaths: ["spiceProxyUri"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-native-window",
    "Native SPICE viewer boundary",
    "connection",
    {
      keywords: [
        "remote-viewer",
        "virt-viewer",
        "external window",
        "fail closed",
      ],
      copy: [
        "Running local viewer process",
        "Remote authentication and display are not confirmed",
        "Generic proxy, VPN, SSH-hop, and tunnel-chain routes fail closed",
      ],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-ticket",
    "SPICE ticket",
    "authentication",
    {
      keywords: ["password", "credential", "stdin connection file"],
      copy: ["Never placed in process arguments or a persistent profile"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-require-tls",
    "Require TLS SPICE transport",
    "security",
    {
      keywords: ["encryption", "tls", "secure"],
      valuePaths: ["spiceRequireTls"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-tls-port-enabled",
    "Separate SPICE TLS port",
    "security",
    {
      keywords: ["tls-port", "remote-viewer"],
      valuePaths: ["spiceTlsPort"],
    },
  ),
  nativeDisplayField("spice", "spice-tls-port", "SPICE TLS port", "security", {
    valuePaths: ["spiceTlsPort"],
    visibleWhen: (formData) => formData.spiceTlsPort !== undefined,
  }),
  nativeDisplayField(
    "spice",
    "spice-ca-certificate",
    "SPICE CA certificate path",
    "security",
    {
      keywords: ["certificate", "trust", "ca"],
      valuePaths: ["spiceCaCertificatePath"],
      visibleWhen: (formData) => formData.spiceTlsPort !== undefined,
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-host-subject",
    "Expected SPICE certificate subject",
    "security",
    {
      keywords: ["host-subject", "certificate name", "hostname verification"],
      valuePaths: ["spiceTlsHostSubject"],
      visibleWhen: (formData) => formData.spiceTlsPort !== undefined,
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-verified-certificates",
    "Verified SPICE certificates",
    "security",
    {
      keywords: ["self-signed", "unverified", "certificate trust"],
      copy: [
        "Unverified SPICE certificates are intentionally unsupported",
        "Use system trust or provide the issuing CA certificate",
      ],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-fullscreen",
    "SPICE fullscreen",
    "display-input",
    {
      valuePaths: ["spiceFullscreen"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-view-only",
    "SPICE view only",
    "display-input",
    {
      keywords: ["disable input", "keyboard", "pointer"],
      valuePaths: ["spiceViewOnly"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-clipboard-boundary",
    "SPICE clipboard boundary",
    "display-input",
    {
      keywords: ["clipboard", "remote-viewer default"],
      copy: [
        "Disabling clipboard is not exposed because the native handoff cannot enforce it",
      ],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-audio",
    "SPICE audio playback",
    "resources",
    {
      valuePaths: ["spiceAudioPlayback"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-usb-redirection",
    "SPICE USB redirection",
    "resources",
    {
      keywords: ["device redirection", "usb"],
      valuePaths: ["spiceUsbRedirection"],
    },
  ),
  nativeDisplayField(
    "spice",
    "spice-native-client",
    "remote-viewer executable path",
    "advanced",
    {
      keywords: ["virt-viewer", "binary", "installed client", "PATH"],
      valuePaths: ["spiceNativeClientPath"],
    },
  ),

  nativeDisplayField(
    "xdmcp",
    "xdmcp-query-type",
    "XDMCP query type",
    "connection",
    {
      optionText: ["Direct query", "Broadcast query", "Indirect chooser query"],
      valuePaths: ["xdmcpQueryType"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-display-number",
    "XDMCP local display number",
    "connection",
    {
      keywords: ["X display", "display number"],
      valuePaths: ["xdmcpDisplayNumber"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-insecure-warning",
    "XDMCP is unauthenticated and unencrypted",
    "security",
    {
      keywords: ["plaintext", "insecure transport", "trusted isolated network"],
      copy: [
        "Hosts on the path can observe or alter the login display and session traffic",
        "Proxy, VPN, SSH-hop, and tunnel-chain settings are rejected",
      ],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-insecure-acknowledgement",
    "Accept XDMCP transport risk",
    "security",
    {
      keywords: ["required acknowledgement", "unsafe"],
      valuePaths: ["xdmcpAcknowledgeInsecureTransport"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-width",
    "XDMCP window width",
    "display-input",
    {
      valuePaths: ["xdmcpResolutionWidth"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-height",
    "XDMCP window height",
    "display-input",
    {
      valuePaths: ["xdmcpResolutionHeight"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-color-depth",
    "XDMCP color depth",
    "display-input",
    {
      keywords: ["24-bit", "native X server default"],
      copy: [
        "Alternative depth values are not exposed because they cannot be applied consistently",
      ],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-fullscreen",
    "XDMCP fullscreen",
    "display-input",
    {
      valuePaths: ["xdmcpFullscreen"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-x-server-type",
    "Local X server",
    "advanced",
    {
      optionText: ["Platform default", "VcXsrv", "Xephyr", "Xming"],
      valuePaths: ["xdmcpXServerType"],
    },
  ),
  nativeDisplayField(
    "xdmcp",
    "xdmcp-x-server-path",
    "X server executable path",
    "advanced",
    {
      keywords: ["binary", "installed X server", "PATH"],
      valuePaths: ["xdmcpXServerPath"],
    },
  ),

  nativeDisplayField(
    "x2go",
    "x2go-session-type",
    "X2Go desktop or session type",
    "connection",
    {
      optionText: [
        "XFCE",
        "KDE",
        "GNOME",
        "LXDE",
        "LXQt",
        "MATE",
        "Cinnamon",
        "Unity",
        "Trinity",
        "Shadow",
        "RDP",
        "Custom desktop command",
        "Single application",
      ],
      valuePaths: ["x2goSessionType"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-command",
    "X2Go remote command",
    "connection",
    {
      keywords: ["custom desktop", "single application"],
      valuePaths: ["x2goCommand"],
      visibleWhen: (formData) =>
        ["Custom", "Application"].includes(String(formData.x2goSessionType)),
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-username",
    "X2Go username",
    "authentication",
    {
      valuePaths: ["username"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-auth-mode",
    "X2Go SSH authentication",
    "authentication",
    {
      optionText: [
        "Native password prompt",
        "Private key or key path",
        "SSH agent",
        "GSSAPI / Kerberos",
      ],
      valuePaths: ["x2goAuthMode"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-private-key",
    "X2Go private key or local key path",
    "authentication",
    {
      keywords: ["inline key", "ssh key"],
      visibleWhen: (formData) => formData.x2goAuthMode === "privateKey",
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-fullscreen",
    "X2Go fullscreen",
    "display-input",
    {
      valuePaths: ["x2goFullscreen"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-width",
    "X2Go window width",
    "display-input",
    {
      valuePaths: ["x2goWidth"],
      visibleWhen: (formData) => formData.x2goFullscreen !== true,
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-height",
    "X2Go window height",
    "display-input",
    {
      valuePaths: ["x2goHeight"],
      visibleWhen: (formData) => formData.x2goFullscreen !== true,
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-keyboard-layout",
    "X2Go keyboard layout",
    "display-input",
    {
      valuePaths: ["x2goKeyboardLayout"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-keyboard-model",
    "X2Go keyboard model",
    "display-input",
    {
      valuePaths: ["x2goKeyboardModel"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-clipboard",
    "X2Go clipboard direction",
    "display-input",
    {
      optionText: [
        "Both directions",
        "Client to server",
        "Server to client",
        "Disabled",
      ],
      valuePaths: ["x2goClipboard"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-audio",
    "X2Go PulseAudio forwarding",
    "resources",
    {
      valuePaths: ["x2goAudioEnabled"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-printing",
    "X2Go client-side printing",
    "resources",
    {
      valuePaths: ["x2goPrintingEnabled"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-shared-folders",
    "X2Go shared local folders",
    "resources",
    {
      keywords: ["file sharing", "mount", "local path"],
      copy: ["One path per line", "Custom remote folder names are not exposed"],
      valuePaths: ["x2goSharedFolders"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-compression",
    "X2Go link profile",
    "advanced",
    {
      optionText: ["Modem", "ISDN", "ADSL", "WAN", "LAN"],
      valuePaths: ["x2goCompression"],
    },
  ),
  nativeDisplayField("x2go", "x2go-dpi", "X2Go DPI", "advanced", {
    valuePaths: ["x2goDpi"],
  }),
  nativeDisplayField(
    "x2go",
    "x2go-rootless",
    "X2Go rootless window mode",
    "advanced",
    {
      valuePaths: ["x2goRootless"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-published-applications",
    "X2Go published applications",
    "advanced",
    {
      valuePaths: ["x2goPublishedApplications"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-native-client",
    "x2goclient executable path",
    "advanced",
    {
      keywords: ["installed client", "binary", "PATH"],
      valuePaths: ["x2goNativeClientPath"],
    },
  ),
  nativeDisplayField(
    "x2go",
    "x2go-native-window",
    "Native X2Go Client boundary",
    "advanced",
    {
      copy: [
        "Running local process only",
        "Native prompt owns password, passphrase, host trust, and MFA",
        "Remote authentication, pixels, and input are not confirmed",
        "App routes fail closed",
      ],
    },
  ),

  nativeDisplayField(
    "nx",
    "nx-connection-service",
    "NoMachine transport",
    "connection",
    {
      optionText: ["NX service (port 4000)", "NoMachine over SSH (port 22)"],
      valuePaths: ["nxConnectionService"],
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-session-type",
    "NoMachine desktop or session type",
    "connection",
    {
      optionText: [
        "Default Unix desktop",
        "GNOME",
        "KDE",
        "XFCE",
        "Console session",
        "Physical desktop chooser",
        "Custom Unix command",
        "Single application",
      ],
      valuePaths: ["nxSessionType"],
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-command",
    "NoMachine remote command",
    "connection",
    {
      keywords: ["custom unix", "single application"],
      valuePaths: ["nxCustomCommand"],
      visibleWhen: (formData) =>
        ["UnixCustom", "Application"].includes(String(formData.nxSessionType)),
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-username",
    "NoMachine username",
    "authentication",
    {
      valuePaths: ["username"],
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-private-key",
    "NoMachine private key or local key path",
    "authentication",
    {
      keywords: ["native password prompt", "ssh key", "inline key"],
      copy: [
        "Native Client owns password, key-passphrase, host-trust, and MFA prompts",
      ],
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-fullscreen",
    "NoMachine fullscreen",
    "display-input",
    {
      valuePaths: ["nxFullscreen"],
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-width",
    "NoMachine window width",
    "display-input",
    {
      valuePaths: ["nxWidth"],
      visibleWhen: (formData) => formData.nxFullscreen !== true,
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-height",
    "NoMachine window height",
    "display-input",
    {
      valuePaths: ["nxHeight"],
      visibleWhen: (formData) => formData.nxFullscreen !== true,
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-native-input",
    "NoMachine native input and clipboard boundary",
    "display-input",
    {
      keywords: ["keyboard", "pointer", "clipboard"],
      copy: [
        "Clipboard remains enabled",
        "Input is owned by the native NoMachine window",
      ],
    },
  ),
  nativeDisplayField("nx", "nx-audio", "NoMachine audio", "resources", {
    valuePaths: ["nxAudioEnabled"],
  }),
  nativeDisplayField(
    "nx",
    "nx-native-client",
    "nxplayer executable path",
    "advanced",
    {
      keywords: ["NoMachine Client", "binary", "PATH"],
      valuePaths: ["nxNativeClientPath"],
    },
  ),
  nativeDisplayField(
    "nx",
    "nx-native-window",
    "Native NoMachine Client boundary",
    "advanced",
    {
      copy: [
        "Running local process only",
        "Native prompt owns authentication, host trust, and MFA",
        "Remote authentication, pixels, and input are not confirmed",
        "App routes fail closed",
      ],
    },
  ),
] satisfies readonly ConnectionEditorSearchFieldDescriptor[];

export const CONNECTION_EDITOR_SEARCH_DESCRIPTORS = [
  {
    id: "general-basics",
    tabId: "general",
    label: "Basics",
    keywords: ["identity", "folder", "group", "favorite"],
    copy: ["Choose whether this item is a connection or folder."],
    fields: [
      {
        id: "isGroup",
        label: "Folder/Group",
        keywords: ["type"],
        optionText: ["Connection", "Folder", "Group"],
      },
      {
        id: "favorite",
        label: "Favorite",
        keywords: ["star"],
        connectionOnly: true,
      },
      {
        id: "name",
        label: "Connection Name",
        keywords: ["title", "folder name"],
        copy: ["Connection Name", "Folder Name", "Production Server"],
        valuePaths: ["name"],
      },
    ],
  },
  {
    id: "general-parent",
    tabId: "general",
    label: "Parent Folder",
    keywords: ["parent", "folder", "group", "root", "organize"],
    copy: ["Choose where this item appears in the folder hierarchy."],
    fields: [
      {
        id: "parent-folder",
        label: "Parent Folder",
        copy: ["Root (No parent)", "Search folders"],
      },
    ],
  },
  {
    id: "general-connection",
    tabId: "general",
    label: "Connection",
    keywords: ["protocol", "server", "host", "credentials", "integration"],
    copy: ["Server address and sign-in settings for this connection."],
    connectionOnly: true,
    fields: [
      {
        id: "protocol",
        label: "Protocol",
        keywords: ["connection type"],
        copy: ["Search protocols, clouds, integrations"],
        valuePaths: ["protocol"],
      },
      {
        id: "hostname",
        label: "Hostname / IP",
        keywords: ["host", "server"],
        copy: ["Server address"],
        excludedProtocols: ["rustdesk", "serial"],
        visibleWhen: (formData) =>
          !isEndpointFreeGoogleService(formData.protocol) &&
          !getFirstPartyGoogleHostedApplicationUrl(
            (formData.httpApplication as { id?: unknown } | undefined)?.id,
          ) &&
          !String(formData.protocol ?? "").startsWith("integration:"),
        valuePaths: ["hostname"],
      },
      {
        id: "port",
        label: "Port",
        excludedProtocols: ["rustdesk", "serial", "integration:exchange"],
        visibleWhen: (formData) =>
          !isEndpointFreeGoogleService(formData.protocol) &&
          !getFirstPartyGoogleHostedApplicationUrl(
            (formData.httpApplication as { id?: unknown } | undefined)?.id,
          ) &&
          !String(formData.protocol ?? "").startsWith("integration:"),
      },
      {
        id: "username",
        label: "Username",
        visibleWhen: (formData) =>
          !["http", "https"].includes(String(formData.protocol)) ||
          formData.httpApplication === undefined,
        keywords: ["user", "account"],
        copy: [
          "Windows account name",
          "Account for WinRM Basic auth",
          "Username for authentication with the remote service",
        ],
        excludedProtocols: [
          "ssh",
          "raw",
          "rlogin",
          "ard",
          "sftp",
          "rustdesk",
          "serial",
          "postgresql",
          "mongodb",
          "spice",
          "xdmcp",
          "x2go",
          "nx",
          "integration:exchange",
        ],
        valuePaths: ["username", "integration.username"],
      },
      {
        id: "password",
        label: "Password",
        visibleWhen: (formData) =>
          !["http", "https"].includes(String(formData.protocol)) ||
          formData.httpApplication === undefined,
        keywords: ["credential", "sign in"],
        copy: [
          "Windows account password",
          "Password for WinRM authentication",
          "Password for authentication with the remote service",
        ],
        excludedProtocols: [
          "ssh",
          "raw",
          "rlogin",
          "ard",
          "sftp",
          "rustdesk",
          "serial",
          "postgresql",
          "mongodb",
          "spice",
          "xdmcp",
          "x2go",
          "nx",
          "integration:exchange",
        ],
      },
      {
        id: "integration-instance-id",
        label: "Instance ID",
        protocolPrefixes: ["integration:"],
        valuePaths: ["integration.instanceId"],
      },
      {
        id: "integration-instance-name",
        label: "Instance Name",
        protocolPrefixes: ["integration:"],
        valuePaths: ["integration.instanceName"],
      },
      {
        id: "integration-host",
        focusId: "hostname",
        label: "Host",
        protocolPrefixes: ["integration:"],
        excludedProtocols: ["integration:exchange"],
        visibleWhen: (formData) =>
          !isEndpointFreeGoogleService(formData.protocol),
        valuePaths: ["integration.host"],
      },
      {
        id: "integration-base-url",
        label: "Base URL",
        protocolPrefixes: ["integration:"],
        excludedProtocols: ["integration:exchange"],
        visibleWhen: (formData) =>
          !isEndpointFreeGoogleService(formData.protocol),
        valuePaths: ["integration.baseUrl"],
      },
      {
        id: "integration-auth-token",
        label: "Auth Token",
        protocolPrefixes: ["integration:"],
        excludedProtocols: ["integration:exchange"],
        keywords: ["credential"],
      },
      {
        id: "integration-api-key",
        label: "API Key",
        protocolPrefixes: ["integration:"],
        excludedProtocols: ["integration:exchange"],
        keywords: ["credential"],
      },
      {
        id: "integration-tls-verify",
        label: "TLS Verify",
        protocolPrefixes: ["integration:"],
        excludedProtocols: ["integration:exchange"],
        optionText: ["Verify TLS certificates"],
      },
      {
        id: "integration-timeout",
        label: "Timeout (s)",
        protocolPrefixes: ["integration:"],
        excludedProtocols: ["integration:exchange"],
      },
      {
        id: "exchange-environment",
        label: "Environment",
        protocols: ["integration:exchange"],
        optionText: ["Exchange Online", "Exchange Server", "Hybrid"],
        valuePaths: ["integration.providerFields.environment"],
      },
      {
        id: "exchange-timeout",
        label: "Timeout (s)",
        protocols: ["integration:exchange"],
        valuePaths: ["integration.providerFields.timeoutSecs"],
      },
      {
        id: "exchange-tenant-id",
        label: "Tenant ID",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnlineFields,
        valuePaths: ["integration.providerFields.tenantId"],
      },
      {
        id: "exchange-client-id",
        label: "Client ID",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnlineFields,
        valuePaths: ["integration.providerFields.clientId"],
      },
      {
        id: "exchange-client-secret",
        label: "Client Secret",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnlineFields,
      },
      {
        id: "exchange-online-username",
        label: "Online Username",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnlineFields,
        valuePaths: ["integration.providerFields.onlineUsername"],
      },
      {
        id: "exchange-organization",
        label: "Organization",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnlineFields,
        valuePaths: ["integration.providerFields.organization"],
      },
      {
        id: "exchange-server",
        label: "Server",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
        valuePaths: ["integration.providerFields.server"],
      },
      {
        id: "exchange-onprem-username",
        label: "On-prem Username",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
        valuePaths: ["integration.providerFields.onPremUsername"],
      },
      {
        id: "exchange-port",
        label: "Port",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
        valuePaths: ["integration.providerFields.port"],
      },
      {
        id: "exchange-password",
        label: "Password",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
      },
      {
        id: "exchange-auth-method",
        label: "Auth Method",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
        optionText: ["Basic", "Negotiate", "Kerberos"],
        valuePaths: ["integration.providerFields.authMethod"],
      },
      {
        id: "exchange-use-ssl",
        label: "Use SSL",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
      },
      {
        id: "exchange-skip-cert-check",
        label: "Skip Cert",
        protocols: ["integration:exchange"],
        visibleWhen: showsExchangeOnPremisesFields,
      },
    ],
  },
  {
    id: "protocol-options",
    tabId: "protocol",
    label: "Protocol Options",
    keywords: [
      "ssh",
      "ard",
      "apple remote desktop",
      "macos screen sharing",
      "telnet",
      "sftp",
      "mysql",
      "mariadb",
      "postgresql",
      "postgres",
      "pgsql",
      "mongodb",
      "mongo",
      "nosql",
      "spice",
      "remote-viewer",
      "virt-viewer",
      "xdmcp",
      "x server",
      "x2go",
      "nomachine",
      "nx",
      "smb",
      "samba",
      "rustdesk",
      "serial",
      "rs-232",
      "com port",
      "tty",
      "console cable",
      "bmc",
      "idrac",
      "ilo",
      "xclarity",
      "supermicro",
      "ipmi",
      "redfish",
      "voip",
      "phone",
      "yealink",
      "sip",
      "http",
      "https",
      "cloud",
      "rdp",
      "winrm",
      "totp",
      "backup codes",
      "security questions",
      "recovery",
    ],
    copy: ["Settings shown for the selected connection protocol."],
    fields: [
      {
        id: "bmc-transport",
        label: "Management transport",
        protocols: ["idrac", "ilo", "lenovo", "supermicro"],
        protocolSubtabId: "connection",
        keywords: [
          "bmc",
          "redfish",
          "ws-man",
          "ribcl",
          "ipmi",
          "http",
          "https",
        ],
        optionText: [
          "Auto-detect",
          "Redfish",
          "WS-Man",
          "RIBCL",
          "Legacy REST",
          "IPMI",
          "HTTPS",
          "HTTP",
        ],
        valuePaths: [
          "idracSettings.forceProtocol",
          "iloSettings.protocol",
          "lenovoSettings.protocol",
          "supermicroSettings.useSsl",
        ],
      },
      {
        id: "bmc-generation",
        label: "Controller generation",
        protocols: ["ilo", "lenovo"],
        protocolSubtabId: "connection",
        keywords: ["ilo generation", "xcc", "imm"],
        optionText: [
          "iLO 1",
          "iLO 2",
          "iLO 3",
          "iLO 4",
          "iLO 5",
          "iLO 6",
          "iLO 7",
          "XCC2",
          "XCC",
          "IMM2",
          "IMM",
        ],
        valuePaths: ["iloSettings.generation", "lenovoSettings.generation"],
      },
      {
        id: "bmc-platform",
        label: "Supermicro platform generation",
        protocols: ["supermicro"],
        protocolSubtabId: "connection",
        keywords: ["x13", "h13", "x12", "h12", "x11", "x10", "x9"],
        valuePaths: ["supermicroSettings.platform"],
      },
      {
        id: "bmc-ipmi-port",
        label: "IPMI port",
        protocols: ["ilo", "lenovo"],
        protocolSubtabId: "connection",
        keywords: ["ipmi", "udp", "623"],
        copy: ["623"],
        valuePaths: ["iloSettings.ipmiPort", "lenovoSettings.ipmiPort"],
      },
      {
        id: "bmc-auth-method",
        label: "BMC authentication method",
        protocols: ["ilo", "supermicro"],
        protocolSubtabId: "authentication",
        keywords: ["basic", "session", "token"],
        optionText: ["Session token", "HTTP Basic"],
        valuePaths: ["iloSettings.authMethod", "supermicroSettings.authMethod"],
      },
      {
        id: "bmc-certificate-verification",
        label: "Verify BMC server certificate",
        protocols: ["idrac", "ilo", "lenovo", "supermicro"],
        protocolSubtabId: "security",
        keywords: ["tls", "ssl", "certificate", "self-signed", "insecure"],
        valuePaths: [
          "idracSettings.insecure",
          "iloSettings.insecure",
          "lenovoSettings.insecure",
          "supermicroSettings.verifyCert",
        ],
      },
      {
        id: "bmc-timeout",
        label: "BMC connection timeout",
        protocols: ["idrac", "ilo", "lenovo", "supermicro"],
        protocolSubtabId: "advanced",
        keywords: ["timeout", "seconds"],
        copy: ["30"],
        valuePaths: [
          "idracSettings.timeoutSecs",
          "iloSettings.timeoutSecs",
          "lenovoSettings.timeoutSecs",
          "supermicroSettings.timeoutSecs",
        ],
      },
      {
        id: "voip-phone-vendor",
        label: "Phone vendor",
        protocols: ["voip-phone"],
        protocolSubtabId: "connection",
        keywords: ["voip", "phone", "vendor", "yealink", "sip", "t20p", "t21p"],
        optionText: ["Yealink"],
        valuePaths: ["voipPhoneSettings.vendor"],
      },
      {
        id: "voip-phone-auth-mode",
        label: "Web admin login mode",
        protocols: ["voip-phone"],
        protocolSubtabId: "authentication",
        keywords: ["auth", "login", "basic", "form", "servlet", "auto-detect"],
        optionText: ["Auto-detect", "HTTP Basic", "Login form"],
        valuePaths: ["voipPhoneSettings.authMode"],
      },
      {
        id: "voip-phone-tls",
        label: "Phone web admin TLS",
        protocols: ["voip-phone"],
        protocolSubtabId: "security",
        keywords: [
          "https",
          "ssl",
          "tls",
          "certificate",
          "self-signed",
          "trust",
        ],
        valuePaths: [
          "voipPhoneSettings.useSsl",
          "voipPhoneSettings.verifyCert",
        ],
      },
      {
        id: "voip-phone-action-uri",
        label: "Action URI remote control",
        protocols: ["voip-phone"],
        protocolSubtabId: "advanced",
        keywords: ["action uri", "remote control", "reboot", "timeout"],
        copy: ["Features > Remote Control", "15"],
        valuePaths: [
          "voipPhoneSettings.actionUriEnabled",
          "voipPhoneSettings.timeoutSecs",
        ],
      },
      {
        id: "telnet-plaintext",
        label: "Plaintext terminal",
        protocols: ["telnet"],
        protocolSubtabId: "connection",
        keywords: ["telnet", "unencrypted", "legacy terminal"],
        copy: ["Use only on a trusted network or separately secured path."],
      },
      {
        id: "serial-device",
        label: "Local serial device",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: [
          "serial",
          "rs-232",
          "com port",
          "tty",
          "device path",
          "first detected",
          "usb",
          "auto",
          "any device",
        ],
        copy: [
          "Scan devices",
          "COM3",
          "/dev/ttyUSB0",
          "Device selection",
          "First USB serial device",
          "Preview",
        ],
        valuePaths: [
          "serialSettings.portName",
          "serialSettings.portSelection.mode",
        ],
      },
      {
        id: "serial-device-match",
        label: "Match a serial device by USB id or name",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: ["vid", "pid", "vendor id", "product id", "filter"],
        copy: ["Vendor ID (hex)", "Product ID (hex)", "Name contains"],
        valuePaths: [
          "serialSettings.portSelection.vid",
          "serialSettings.portSelection.pid",
          "serialSettings.portSelection.match",
        ],
      },
      {
        id: "serial-baud-rate",
        label: "Baud rate",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: ["speed", "bps"],
        optionText: [
          "300",
          "1200",
          "2400",
          "4800",
          "9600",
          "19200",
          "38400",
          "57600",
          "115200",
          "230400",
          "460800",
          "921600",
        ],
        valuePaths: ["serialSettings.baudRate"],
      },
      {
        id: "serial-data-bits",
        label: "Data bits",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: ["framing", "word length", "8n1"],
        optionText: ["5", "6", "7", "8"],
        valuePaths: ["serialSettings.dataBits"],
      },
      {
        id: "serial-parity",
        label: "Parity",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: ["framing", "8n1", "odd", "even"],
        optionText: ["None", "Odd", "Even"],
        valuePaths: ["serialSettings.parity"],
      },
      {
        id: "serial-stop-bits",
        label: "Stop bits",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: ["framing", "8n1"],
        optionText: ["1", "2"],
        valuePaths: ["serialSettings.stopBits"],
      },
      {
        id: "serial-flow-control",
        label: "Flow control",
        protocols: ["serial"],
        protocolSubtabId: "connection",
        keywords: ["xon", "xoff", "rts", "cts", "hardware", "software"],
        optionText: ["None", "Software (XON/XOFF)", "Hardware (RTS/CTS)"],
        valuePaths: ["serialSettings.flowControl"],
        copy: [
          "Mark/Space parity, 1.5 stop bits, and distinct DTR/DSR flow control are not offered.",
        ],
      },
      {
        id: "serial-line-ending",
        label: "Line ending",
        protocols: ["serial"],
        protocolSubtabId: "terminal",
        keywords: ["enter", "newline", "cr", "lf", "crlf"],
        optionText: ["None", "CR", "LF", "CRLF"],
        valuePaths: ["serialSettings.lineEnding"],
      },
      {
        id: "serial-local-echo",
        label: "Local echo",
        protocols: ["serial"],
        protocolSubtabId: "terminal",
        keywords: ["terminal input", "typed characters"],
        valuePaths: ["serialSettings.localEcho"],
      },
      {
        id: "serial-control-open",
        label: "Control lines on open",
        protocols: ["serial"],
        protocolSubtabId: "advanced",
        keywords: ["dtr", "rts", "data terminal ready", "request to send"],
        valuePaths: ["serialSettings.dtrOnOpen", "serialSettings.rtsOnOpen"],
      },
      {
        id: "serial-timeouts",
        label: "Serial timeouts",
        protocols: ["serial"],
        protocolSubtabId: "advanced",
        keywords: ["read timeout", "write timeout", "milliseconds"],
        valuePaths: [
          "serialSettings.readTimeoutMs",
          "serialSettings.writeTimeoutMs",
        ],
      },
      {
        id: "serial-buffers",
        label: "Serial buffers",
        protocols: ["serial"],
        protocolSubtabId: "advanced",
        keywords: ["receive buffer", "transmit buffer", "rx", "tx"],
        valuePaths: [
          "serialSettings.rxBufferSize",
          "serialSettings.txBufferSize",
        ],
      },
      {
        id: "serial-character-delay",
        label: "Character delay",
        protocols: ["serial"],
        protocolSubtabId: "advanced",
        keywords: ["inter character", "typing delay", "milliseconds"],
        valuePaths: ["serialSettings.charDelayMs"],
      },
      {
        id: "sftp-auth-type",
        label: "SFTP authentication",
        protocols: ["sftp"],
        protocolSubtabId: "authentication",
        optionText: ["Username and password", "Username and private key"],
        valuePaths: ["authType"],
      },
      {
        id: "sftp-username",
        label: "SFTP username",
        protocols: ["sftp"],
        protocolSubtabId: "authentication",
        valuePaths: ["username"],
      },
      {
        id: "sftp-password",
        label: "SFTP password",
        protocols: ["sftp"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => formData.authType !== "key",
      },
      {
        id: "sftp-private-key",
        label: "SFTP private key",
        protocols: ["sftp"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => formData.authType === "key",
      },
      {
        id: "ftp-remote-path",
        label: "FTP initial remote directory",
        protocols: ["ftp"],
        protocolSubtabId: "connection",
        keywords: ["starting folder", "initial path"],
        valuePaths: ["remotePath"],
      },
      {
        id: "ftp-data-channel-mode",
        label: "FTP data connection mode",
        protocols: ["ftp"],
        protocolSubtabId: "connection",
        keywords: ["passive", "pasv", "epsv", "extended passive"],
        optionText: ["Passive (PASV)", "Extended passive (EPSV)"],
        valuePaths: ["ftpDataChannelMode"],
      },
      {
        id: "ftp-username",
        label: "FTP username",
        protocols: ["ftp"],
        protocolSubtabId: "authentication",
        keywords: ["anonymous", "login"],
        valuePaths: ["username"],
      },
      {
        id: "ftp-password",
        label: "FTP password",
        protocols: ["ftp"],
        protocolSubtabId: "authentication",
      },
      {
        id: "ftp-security-mode",
        label: "FTP transport security",
        protocols: ["ftp"],
        protocolSubtabId: "security",
        keywords: ["ftp", "ftps", "tls", "auth tls", "implicit"],
        optionText: [
          "FTP (unencrypted)",
          "Explicit FTPS (AUTH TLS)",
          "Implicit FTPS",
        ],
        valuePaths: ["ftpSecurity"],
      },
      {
        id: "ftp-invalid-certificates",
        label: "Accept invalid FTP TLS certificates",
        protocols: ["ftp"],
        protocolSubtabId: "security",
        keywords: ["unsafe", "self signed", "certificate validation"],
        valuePaths: ["ftpAcceptInvalidCerts"],
      },
      {
        id: "ftp-connect-timeout",
        label: "FTP connect timeout",
        protocols: ["ftp"],
        protocolSubtabId: "advanced",
        keywords: ["seconds", "connection timing"],
        valuePaths: ["ftpConnectTimeoutSec"],
      },
      {
        id: "ftp-data-timeout",
        label: "FTP data timeout",
        protocols: ["ftp"],
        protocolSubtabId: "advanced",
        keywords: ["transfer timeout", "seconds"],
        valuePaths: ["ftpDataTimeoutSec"],
      },
      {
        id: "ftp-utf8",
        label: "FTP UTF-8 file names",
        protocols: ["ftp"],
        protocolSubtabId: "advanced",
        keywords: ["encoding", "unicode", "filenames"],
        valuePaths: ["ftpUtf8"],
      },
      {
        id: "scp-remote-path",
        label: "SCP initial remote directory",
        protocols: ["scp"],
        protocolSubtabId: "connection",
        keywords: ["starting folder", "initial path"],
        valuePaths: ["remotePath"],
      },
      {
        id: "scp-auth-type",
        label: "SCP authentication",
        protocols: ["scp"],
        protocolSubtabId: "authentication",
        optionText: ["Username and password", "Username and private key"],
        valuePaths: ["authType"],
      },
      {
        id: "scp-username",
        label: "SCP username",
        protocols: ["scp"],
        protocolSubtabId: "authentication",
        valuePaths: ["username"],
      },
      {
        id: "scp-password",
        label: "SCP password",
        protocols: ["scp"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => formData.authType !== "key",
      },
      {
        id: "scp-private-key",
        label: "SCP private key",
        protocols: ["scp"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => formData.authType === "key",
      },
      {
        id: "scp-passphrase",
        label: "SCP private-key passphrase",
        protocols: ["scp"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => formData.authType === "key",
      },
      {
        id: "scp-host-key-policy",
        label: "SCP host-key policy",
        protocols: ["scp"],
        protocolSubtabId: "security",
        keywords: ["known hosts", "tofu", "trust", "fingerprint", "strict"],
        optionText: [
          "Fail closed for unknown hosts (safe default)",
          "Trust on first use (accept new)",
          "Ask policy (fails closed without a prompt)",
          "Strict (known hosts only)",
        ],
        valuePaths: ["sshTrustPolicy"],
      },
      {
        id: "scp-ignore-host-key-errors",
        label: "Ignore SCP host-key errors",
        protocols: ["scp"],
        protocolSubtabId: "security",
        keywords: ["unsafe", "skip verification", "always trust"],
        valuePaths: ["ignoreSshSecurityErrors"],
      },
      {
        id: "scp-known-hosts-path",
        label: "SCP custom known_hosts path",
        protocols: ["scp"],
        protocolSubtabId: "security",
        keywords: ["known hosts", "custom path", "fingerprint"],
        valuePaths: ["sshKnownHostsPath"],
      },
      {
        id: "scp-connect-timeout",
        label: "SCP connect timeout",
        protocols: ["scp"],
        protocolSubtabId: "advanced",
        keywords: ["seconds", "connection timing"],
        valuePaths: ["sshConnectTimeout"],
      },
      {
        id: "scp-compression",
        label: "SCP SSH compression",
        protocols: ["scp"],
        protocolSubtabId: "advanced",
        keywords: ["slow link", "bandwidth"],
        valuePaths: ["sshConnectionConfigOverride.enableCompression"],
      },
      {
        id: "mysql-database",
        label: "Default database",
        protocols: ["mysql"],
        protocolSubtabId: "connection",
        keywords: ["mysql", "mariadb", "schema"],
        valuePaths: ["database"],
      },
      {
        id: "mysql-dialect",
        label: "MySQL / MariaDB server dialect",
        protocols: ["mysql"],
        protocolSubtabId: "connection",
        keywords: ["mariadb", "mysql", "dialect", "version", "detect"],
        optionText: ["Detect from server (default)", "MySQL", "MariaDB"],
        valuePaths: ["mysqlDialectHint"],
      },
      {
        id: "mysql-tls-mode",
        label: "MySQL / MariaDB TLS mode",
        protocols: ["mysql"],
        protocolSubtabId: "security",
        keywords: ["ssl", "tls", "encryption", "certificate verification"],
        optionText: [
          "Disabled",
          "Preferred (default)",
          "Require encryption",
          "Verify CA",
          "Verify CA and hostname",
        ],
        valuePaths: ["mysqlTls.mode"],
      },
      {
        id: "mysql-ca-certificate",
        label: "MySQL / MariaDB CA certificate path",
        protocols: ["mysql"],
        protocolSubtabId: "security",
        keywords: ["ssl root certificate", "trust", "verify ca"],
        valuePaths: ["mysqlTls.caPath"],
      },
      {
        id: "mysql-client-certificate",
        label: "MySQL / MariaDB client certificate path",
        protocols: ["mysql"],
        protocolSubtabId: "security",
        keywords: ["mutual tls", "mtls", "ssl certificate"],
        valuePaths: ["mysqlTls.clientCertPath"],
      },
      {
        id: "mysql-client-key",
        label: "MySQL / MariaDB client key path",
        protocols: ["mysql"],
        protocolSubtabId: "security",
        keywords: ["mutual tls", "mtls", "ssl key"],
        valuePaths: ["mysqlTls.clientKeyPath"],
      },
      {
        id: "mysql-direct-route",
        label: "MySQL / MariaDB direct-only network path",
        protocols: ["mysql"],
        protocolSubtabId: "security",
        keywords: ["proxy", "vpn", "ssh hop", "tunnel chain", "fail closed"],
        copy: [
          "Configured proxy, VPN, SSH hop, or tunnel chain is rejected before credentials are sent.",
        ],
      },
      {
        id: "mongodb-replica-set",
        label: "MongoDB replica set name",
        protocols: ["mongodb"],
        protocolSubtabId: "connection",
        keywords: ["mongo", "replica set", "cluster", "rs0"],
        valuePaths: ["mongoReplicaSet"],
      },
      {
        id: "mongodb-connection-string",
        label: "MongoDB connection string",
        protocols: ["mongodb"],
        protocolSubtabId: "connection",
        keywords: ["mongo", "uri", "mongodb+srv", "override host"],
      },
      {
        id: "mongodb-username",
        label: "MongoDB username",
        protocols: ["mongodb"],
        protocolSubtabId: "authentication",
        keywords: ["mongo", "account", "scram"],
        valuePaths: ["username"],
      },
      {
        id: "mongodb-password",
        label: "MongoDB password",
        protocols: ["mongodb"],
        protocolSubtabId: "authentication",
        keywords: ["mongo", "credential"],
      },
      {
        id: "mongodb-auth-database",
        label: "MongoDB authentication database",
        protocols: ["mongodb"],
        protocolSubtabId: "authentication",
        keywords: ["mongo", "authsource", "auth source", "admin"],
        valuePaths: ["mongoAuthDatabase"],
      },
      {
        id: "mongodb-tls",
        label: "MongoDB TLS",
        protocols: ["mongodb"],
        protocolSubtabId: "security",
        keywords: ["mongo", "ssl", "encryption", "use tls"],
        valuePaths: ["mongoTls.enabled"],
      },
      {
        id: "mongodb-ca-certificate",
        label: "MongoDB CA certificate path",
        protocols: ["mongodb"],
        protocolSubtabId: "security",
        keywords: ["mongo", "root certificate", "trust"],
        valuePaths: ["mongoTls.caPath"],
      },
      {
        id: "mongodb-client-certificate",
        label: "MongoDB client certificate and key path",
        protocols: ["mongodb"],
        protocolSubtabId: "security",
        keywords: ["mongo", "x509", "mutual tls", "mtls", "pem"],
        valuePaths: ["mongoTls.certKeyPath"],
      },
      {
        id: "mongodb-tls-allow-invalid",
        label: "MongoDB allow invalid certificates",
        protocols: ["mongodb"],
        protocolSubtabId: "security",
        keywords: ["mongo", "skip verification", "self-signed", "insecure"],
        valuePaths: ["mongoTls.allowInvalid"],
      },
      {
        id: "mongodb-direct-route",
        label: "MongoDB direct-only network path",
        protocols: ["mongodb"],
        protocolSubtabId: "security",
        keywords: ["proxy", "vpn", "ssh hop", "tunnel chain", "fail closed"],
        copy: [
          "Configured proxy, VPN, SSH hop, or tunnel chain is rejected before credentials are sent.",
        ],
      },
      {
        id: "mongodb-read-preference",
        label: "MongoDB read preference",
        protocols: ["mongodb"],
        protocolSubtabId: "advanced",
        keywords: ["mongo", "primary", "secondary", "nearest"],
        optionText: [
          "Primary (default)",
          "Primary preferred",
          "Secondary",
          "Secondary preferred",
          "Nearest",
        ],
        valuePaths: ["mongoReadPreference"],
      },
      {
        id: "mongodb-direct-connection",
        label: "MongoDB direct connection",
        protocols: ["mongodb"],
        protocolSubtabId: "advanced",
        keywords: ["mongo", "directconnection", "skip discovery"],
        valuePaths: ["mongoDirectConnection"],
      },
      {
        id: "postgresql-database",
        label: "PostgreSQL default database",
        protocols: ["postgresql"],
        protocolSubtabId: "connection",
        keywords: ["postgres", "pgsql", "catalog"],
        valuePaths: ["database"],
      },
      {
        id: "postgresql-username",
        label: "PostgreSQL username",
        protocols: ["postgresql"],
        protocolSubtabId: "authentication",
        keywords: ["postgres", "account", "role"],
        valuePaths: ["username"],
      },
      {
        id: "postgresql-password",
        label: "PostgreSQL password",
        protocols: ["postgresql"],
        protocolSubtabId: "authentication",
        keywords: ["postgres", "credential"],
      },
      {
        id: "postgresql-ssl-mode",
        label: "PostgreSQL SSL mode",
        protocols: ["postgresql"],
        protocolSubtabId: "security",
        keywords: ["tls", "encryption", "certificate verification"],
        optionText: [
          "Disable",
          "Allow",
          "Prefer (default)",
          "Require encryption",
          "Verify CA",
          "Verify CA and hostname",
        ],
        valuePaths: ["postgresSslMode"],
      },
      {
        id: "postgresql-ca-certificate",
        label: "PostgreSQL CA certificate path",
        protocols: ["postgresql"],
        protocolSubtabId: "security",
        keywords: ["ssl root certificate", "trust", "verify ca"],
        valuePaths: ["postgresCaCertificatePath"],
      },
      {
        id: "postgresql-client-certificate",
        label: "PostgreSQL client certificate path",
        protocols: ["postgresql"],
        protocolSubtabId: "security",
        keywords: ["mutual tls", "mtls", "ssl certificate"],
        valuePaths: ["postgresClientCertificatePath"],
      },
      {
        id: "postgresql-client-key",
        label: "PostgreSQL client key path",
        protocols: ["postgresql"],
        protocolSubtabId: "security",
        keywords: ["mutual tls", "mtls", "ssl key"],
        valuePaths: ["postgresClientKeyPath"],
      },
      {
        id: "postgresql-connect-timeout",
        label: "PostgreSQL connect timeout",
        protocols: ["postgresql"],
        protocolSubtabId: "advanced",
        keywords: ["seconds", "connection timing"],
        valuePaths: ["postgresConnectionTimeoutSecs"],
      },
      {
        id: "postgresql-direct-route",
        label: "PostgreSQL direct-only network path",
        protocols: ["postgresql"],
        protocolSubtabId: "advanced",
        keywords: ["proxy", "vpn", "ssh hop", "tunnel chain", "fail closed"],
        copy: [
          "Configured proxy, VPN, SSH hop, or tunnel chain is rejected before credentials are sent.",
        ],
      },
      ...NATIVE_DISPLAY_CONNECTION_EDITOR_FIELDS,
      {
        id: "smb-share",
        label: "Share name",
        protocols: ["smb"],
        protocolSubtabId: "connection",
        keywords: ["windows share", "samba", "unc"],
        valuePaths: ["shareName"],
      },
      {
        id: "smb-workgroup",
        label: "Workgroup",
        protocols: ["smb"],
        protocolSubtabId: "connection",
        valuePaths: ["workgroup"],
      },
      {
        id: "rustdesk-id",
        label: "Remote device ID",
        protocols: ["rustdesk"],
        protocolSubtabId: "connection",
        keywords: ["rustdesk", "remote id", "device id"],
        valuePaths: ["rustdeskId"],
      },
      {
        id: "rustdesk-password",
        label: "Unattended password",
        protocols: ["rustdesk"],
        protocolSubtabId: "connection",
        keywords: ["rustdesk credential"],
      },
      {
        id: "ard-auto-reconnect",
        label: "Automatically reconnect",
        protocols: ["ard"],
        protocolSubtabId: "connection",
        copy: [
          "Apple Remote Desktop",
          "macOS Screen Sharing",
          "Embedded ARD session",
          "RFB port 5900",
        ],
        valuePaths: ["ardSettings.autoReconnect"],
      },
      {
        id: "ard-auth-mode",
        label: "Authentication mode",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        optionText: [
          "Remote Mac account (embedded ARD)",
          "Legacy VNC password (embedded RFB)",
          "Apple Account via Screen Sharing.app",
        ],
        valuePaths: ["ardSettings.authMode"],
      },
      {
        id: "ard-username",
        label: "Remote Mac username",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => {
          const authMode = getArdSettings(formData)?.authMode;
          return (
            authMode !== "vncPassword" && authMode !== "appleAccountNative"
          );
        },
        valuePaths: ["username"],
      },
      {
        id: "ard-apple-account-identifier",
        label: "Apple Account identifier (saved reference)",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: usesAppleAccountNative,
        keywords: [
          "apple id",
          "email",
          "phone number",
          "telephone",
          "account identifier",
          "saved reference",
        ],
        copy: [
          "Apple Account email address or phone number",
          "Account metadata omitted from credential-free exports",
          "Use an encrypted collection to protect the saved reference at rest",
          "Not sent to Apple or prefilled into Screen Sharing.app",
        ],
        valuePaths: ["ardSettings.appleAccountIdentifier"],
      },
      {
        id: "ard-password",
        label: "Remote Mac or VNC password",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) => !usesAppleAccountNative(formData),
        keywords: ["credential", "remote mac", "vnc server"],
      },
      {
        id: "ard-native-handoff",
        label: "Apple Screen Sharing handoff",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: usesAppleAccountNative,
        copy: [
          "Sign in or approve in Screen Sharing.app",
          "No Apple Account password is stored or sent by this app",
          "Password entry, two-factor authentication, approval, and Keychain stay with Apple",
          "macOS only",
        ],
      },
      {
        id: "ard-cross-platform-fallback",
        label: "Enable cross-platform fallback",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: usesAppleAccountNative,
        keywords: [
          "portable",
          "windows",
          "linux",
          "embedded ard",
          "embedded rfb",
        ],
        copy: [
          "Connect to the same host on Windows or Linux",
          "Use embedded ARD/RFB if macOS cannot open Screen Sharing",
          "Separate remote-Mac credentials",
          "Never an Apple Account password",
        ],
        valuePaths: ["ardSettings.crossPlatformFallback.enabled"],
      },
      {
        id: "ard-fallback-auth-mode",
        label: "Fallback authentication",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: usesArdCrossPlatformFallback,
        optionText: [
          "Remote Mac account (embedded ARD)",
          "Legacy VNC password (embedded RFB)",
        ],
        valuePaths: ["ardSettings.crossPlatformFallback.authMode"],
      },
      {
        id: "ard-fallback-username",
        label: "Fallback remote Mac username",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: (formData) =>
          usesArdCrossPlatformFallback(formData) &&
          getArdCrossPlatformFallback(formData)?.authMode === "macOsAccount",
        keywords: ["remote mac account", "portable username"],
        valuePaths: ["username"],
      },
      {
        id: "ard-fallback-password",
        label: "Fallback remote Mac or VNC server password",
        protocols: ["ard"],
        protocolSubtabId: "authentication",
        visibleWhen: usesArdCrossPlatformFallback,
        keywords: ["credential", "remote mac", "vnc server"],
        copy: [
          "Credential for the remote Mac or its separately configured VNC server",
          "Never enter your Apple Account password",
          "Credential-free exports, imports, and clones remove this field",
        ],
      },
      {
        id: "ard-display-input",
        label: "ARD display and input",
        protocols: ["ard"],
        protocolSubtabId: "display-input",
        copy: ["Show local cursor", "View only", "Curtain mode on connect"],
        valuePaths: [
          "ardSettings.localCursor",
          "ardSettings.viewOnly",
          "ardSettings.curtainOnConnect",
        ],
      },
      {
        id: "network-path",
        focusId: "network-path-section",
        label: "Network Path",
        protocols: ["ssh", "rdp", "raw", "rlogin", "winrm", "http", "https"],
        protocolSubtabId: "network-path",
        keywords: [
          "route",
          "routing",
          "bastion",
          "jump host",
          "vpn chain",
          "proxy chain",
          "tunnel chain",
          "saved proxy",
          "saved tunnel",
          "standalone SSH",
          "linked SSH",
          "private key",
        ],
        copy: [
          "Connection chain",
          "Proxy chain",
          "Tunnel chain",
          "Inline VPN",
          "Per-connection proxy",
          "Saved proxy",
          "Saved tunnel",
          "Per-connection SSH",
          "SSH source",
          "Standalone credentials",
          "Saved SSH connection",
          "SSH authentication",
          "Resolved ordered path",
          "Deterministic path policy",
          "Fail closed",
        ],
        optionText: [
          "OpenVPN",
          "WireGuard",
          "Tailscale",
          "ZeroTier",
          "HTTP",
          "HTTPS",
          "SOCKS4",
          "SOCKS5",
          "SSH jump",
          "SSH tunnel",
        ],
        valuePaths: [
          "connectionChainId",
          "proxyChainId",
          "proxyProfileId",
          "tunnelProfileId",
          "tunnelChainId",
          "security.tunnelChain",
          "security.proxy",
        ],
      },
      {
        id: "ssh-username",
        focusId: "username",
        label: "Username",
        protocols: ["ssh"],
        copy: ["The SSH username used to authenticate with the remote host."],
        valuePaths: ["username"],
      },
      {
        id: "ssh-authentication",
        focusId: "protocol-options",
        label: "Authentication Type",
        protocols: ["ssh"],
        optionText: ["Password", "Private Key"],
        valuePaths: ["authType"],
      },
      {
        id: "ssh-host-key-trust",
        focusId: "protocol-options",
        label: "Host Key Trust Policy",
        protocols: ["ssh"],
        copy: [
          "Ignore SSH security errors (host keys/certs)",
          "Determines how unknown or changed host keys are handled for this connection.",
        ],
        optionText: [
          "Use global default",
          "Trust On First Use (TOFU)",
          "Always Ask",
          "Always Trust (skip verification)",
          "Strict (reject unless pre-approved)",
        ],
        valuePaths: ["sshTrustPolicy"],
      },
      {
        id: "ssh-known-hosts",
        focusId: "protocol-options",
        label: "Known Hosts Path",
        protocols: ["ssh"],
        copy: ["Path to the known_hosts file used for host key verification."],
        valuePaths: ["sshKnownHostsPath"],
      },
      {
        id: "ssh-password",
        focusId: "password",
        label: "Password",
        protocols: ["ssh"],
        visibleWhen: (formData) => formData.authType === "password",
        copy: ["The password used for SSH password authentication."],
      },
      {
        id: "ssh-private-key",
        focusId: "protocol-options",
        label: "Private Key",
        protocols: ["ssh"],
        visibleWhen: (formData) => formData.authType === "key",
        copy: ["PEM or PPK private key", "Passphrase (optional)"],
      },
      {
        id: "ssh-connection-timing",
        focusId: "protocol-options",
        label: "Connect Timeout",
        protocols: ["ssh"],
        copy: [
          "Keep Alive Interval",
          "Maximum time to wait for the SSH connection.",
        ],
      },
      ...(
        [
          [
            "preferredKeyExchanges",
            "Key Exchanges",
            [
              "key exchange",
              "kex",
              "encryption keys",
              "diffie hellman",
              "curve25519",
            ],
          ],
          [
            "preferredCiphers",
            "Preferred Ciphers",
            ["encryption", "aes", "chacha20"],
          ],
          ["preferredMACs", "Preferred MACs", ["integrity", "hmac", "sha256"]],
          [
            "preferredHostKeyAlgorithms",
            "Host Key Algorithms",
            ["server signature", "rsa", "ed25519", "ecdsa"],
          ],
        ] as const
      ).map(([key, label, keywords]) => ({
        id: `ssh-${key}`,
        focusId: "ssh-algorithms",
        label,
        keywords,
        protocols: ["ssh"],
        protocolSubtabId: "security" as const,
        valuePaths: [
          `sshConnectionConfigOverride.${key}`,
          `sshTerminalConfigOverride.${key}`,
        ],
      })),
      {
        id: "http-application",
        focusId: "http-application-profile",
        label: "Website application",
        protocolSubtabId: "application",
        protocols: ["http", "https"],
        optionText: [
          "Generic website",
          ...HTTP_APPLICATION_PROFILES.map((profile) => profile.label),
          ...Object.values(HTTP_APPLICATION_CATEGORIES),
        ],
        copy: [
          "MeshCentral origin",
          "Secondary mailbox",
          "Delegated mailbox SMTP address",
          "Ask which mailbox to open",
          "Remember new mailboxes by default",
          "Order by",
          "Saved order",
          "Friendly name",
        ],
        valuePaths: [
          "httpApplication.id",
          "httpApplication.meshOrigin",
          "httpApplication.exchangeOwaMailbox",
          "httpApplication.exchangeOwaAskMailbox",
          "httpApplication.exchangeOwaMailboxes",
          "httpApplication.exchangeEcpAskMailbox",
          "httpApplication.exchangeEcpMailboxes",
          "httpApplication.exchangeRememberMailbox",
          "httpApplication.exchangeMailboxOrder",
        ],
      },
      {
        id: "http-browser-appearance",
        focusId: "protocol-options",
        label: "Website zoom and loading",
        protocols: ["http", "https"],
        protocolSubtabId: "browser",
        keywords: [
          "browser",
          "zoom",
          "timeout",
          "loading",
          "toolbar",
          "bookmarks bar",
        ],
        valuePaths: [
          "browserSession.defaultZoomPercent",
          "browserSession.initialLoadTimeoutSeconds",
          "browserSession.documentReadyTimeoutSeconds",
        ],
      },
      {
        id: "http-browser-storage",
        focusId: "protocol-options",
        label: "Cookies and page cache",
        protocols: ["http", "https"],
        protocolSubtabId: "privacy",
        keywords: [
          "cookies",
          "cache",
          "retention",
          "remember sign-in",
          "restore cookies",
          "clear data",
        ],
        valuePaths: [
          "browserSession.restoreCookies",
          "browserSession.sessionRetention.mode",
          "browserSession.httpCache.enabled",
        ],
      },
      {
        id: "http-browser-compatibility",
        focusId: "protocol-options",
        label: "Device SSL/TLS compatibility",
        protocols: ["http", "https"],
        protocolSubtabId: "security",
        keywords: [
          "legacy",
          "SSLv2",
          "SSLv3",
          "TLS 1.0",
          "TLS 1.1",
          "weak certificates",
          "HTTPS inspection",
        ],
        valuePaths: [
          "browserSession.upstreamTlsProfile",
          "browserSession.allowWeakCertificates",
          "browserSession.tlsInterception",
        ],
      },
      {
        id: "http-form-automation",
        focusId: "protocol-options",
        label: "Advanced form automation",
        protocols: ["http", "https"],
        protocolSubtabId: "automation",
        keywords: [
          "selectors",
          "autofill",
          "fill delay",
          "submit delay",
          "form fields",
        ],
      },
      {
        id: "http-typing-origins",
        focusId: "http-typing-origins",
        label: "Website typing permissions",
        protocols: ["http", "https"],
        protocolSubtabId: "typing",
        keywords: [
          "typing",
          "HTTP origin",
          "allow typing",
          "empty field",
          "port",
        ],
        valuePaths: ["httpTypingOrigins", "httpTypingAnyOrigin"],
      },
      {
        id: "http-website-permissions",
        focusId: "protocol-options",
        label: "Website permissions",
        protocols: ["http", "https"],
        protocolSubtabId: "advanced",
        keywords: [
          "scripts",
          "redirects",
          "content",
          "external resources",
          "allowed origins",
          "cross origin",
          "WebGL",
          "browser features",
          "media stream",
          "local storage",
        ],
      },
      {
        id: "http-application-login",
        focusId: "http-application-mode",
        label: "Website sign-in and credentials",
        protocols: ["http", "https"],
        protocolSubtabId: "authentication",
        visibleWhen: (data) => data.httpApplication !== undefined,
        keywords: [
          "password",
          "username",
          "email",
          "login",
          "authentication",
          "automatic sign-in",
          "manual sign-in",
          "vault",
        ],
      },
      {
        id: "http-application-mfa",
        focusId: "protocol-options",
        label: "Website authenticator and automatic two-factor sign-in",
        protocols: ["http", "https"],
        protocolSubtabId: "authentication",
        visibleWhen: (data) => data.httpApplication !== undefined,
        keywords: ["authenticator", "totp", "2fa", "mfa", "one-time code"],
      },
      {
        id: "http-authentication",
        focusId: "protocol-options",
        label: "Authentication Type",
        protocols: ["http", "https"],
        visibleWhen: (formData) => formData.httpApplication === undefined,
        optionText: ["Basic Authentication", "Custom Headers"],
        valuePaths: ["authType"],
      },
      {
        id: "http-basic-username",
        focusId: "protocol-options",
        label: "Basic Auth Username",
        protocols: ["http", "https"],
        visibleWhen: (formData) =>
          formData.httpApplication === undefined &&
          (formData.authType ?? "basic") === "basic",
        valuePaths: ["basicAuthUsername"],
      },
      {
        id: "http-basic-password",
        focusId: "protocol-options",
        label: "Basic Auth Password",
        protocols: ["http", "https"],
        visibleWhen: (formData) =>
          formData.httpApplication === undefined &&
          (formData.authType ?? "basic") === "basic",
      },
      {
        id: "http-realm",
        focusId: "protocol-options",
        label: "Realm (Optional)",
        protocols: ["http", "https"],
        visibleWhen: (formData) =>
          formData.httpApplication === undefined &&
          (formData.authType ?? "basic") === "basic",
        valuePaths: ["basicAuthRealm"],
      },
      {
        id: "http-auto-login",
        focusId: "protocol-options",
        label: "Auto-login to this site",
        protocols: ["http", "https"],
        visibleWhen: (formData) => formData.httpApplication === undefined,
        copy: [
          "Automatically fills and submits this connection's saved credentials.",
          "Multi-factor / CAPTCHA prompts are left to you.",
        ],
      },
      {
        id: "http-auto-login-selectors",
        focusId: "protocol-options",
        label: "Advanced: form field selectors (optional)",
        protocols: ["http", "https"],
        visibleWhen: (formData) =>
          formData.httpAutoLogin === true &&
          formData.httpApplication === undefined,
        copy: [
          "Username field selector",
          "Password field selector",
          "Submit button selector",
        ],
        valuePaths: [
          "httpAutoLoginSelectors.usernameSelector",
          "httpAutoLoginSelectors.submitSelector",
        ],
      },
      {
        id: "http-tls",
        focusId: "protocol-options",
        label: "Verify TLS certificates",
        protocols: ["http", "https"],
        copy: ["Disable only for self-signed certificates."],
      },
      {
        id: "http-trust-policy",
        focusId: "protocol-options",
        label: "HTTPS Certificate Trust Policy",
        protocols: ["http", "https"],
        optionText: [
          "Use global default",
          "Trust On First Use (TOFU)",
          "Always Ask",
          "Always Trust",
          "Strict",
        ],
        valuePaths: ["httpsTrustPolicy", "tlsTrustPolicy"],
      },
      {
        id: "http-custom-headers",
        focusId: "protocol-options",
        label: "Custom HTTP Headers",
        protocols: ["http", "https"],
        visibleWhen: (formData) => formData.authType === "header",
        copy: ["Additional HTTP headers sent with every request."],
      },
      {
        id: "http-bookmarks",
        focusId: "protocol-options",
        label: "Bookmarks",
        protocols: ["http", "https"],
        valuePaths: ["httpBookmarks"],
      },
      {
        id: "session-favorites",
        focusId: "protocol-options",
        label: "Favorite scripts and macros",
        keywords: ["favorites", "pinned", "reorder", "remove", "quick actions"],
        protocols: ["ssh", "http", "https"],
      },
      {
        id: "rdp-target-os",
        focusId: "protocol-options",
        label: "Target OS",
        protocols: ["rdp"],
        optionText: ["Windows", "Linux / Other"],
        valuePaths: ["osType"],
      },
      {
        id: "rdp-domain",
        focusId: "protocol-options",
        label: "Domain",
        protocols: ["rdp"],
        valuePaths: ["domain"],
      },
      {
        id: "rdp-display",
        focusId: "protocol-options",
        label: "Display",
        protocols: ["rdp"],
        copy: ["Resolution", "Color depth", "Smart sizing", "Desktop scale"],
        valuePaths: ["rdpSettings.display"],
      },
      {
        id: "rdp-audio",
        focusId: "protocol-options",
        label: "Audio",
        protocols: ["rdp"],
        copy: ["Playback", "Recording", "Audio quality"],
        valuePaths: ["rdpSettings.audio"],
      },
      {
        id: "rdp-input",
        focusId: "protocol-options",
        label: "Input",
        protocols: ["rdp"],
        copy: ["Mouse", "Keyboard", "Keyboard layout", "Unicode input"],
        valuePaths: ["rdpSettings.input"],
      },
      {
        id: "rdp-devices",
        focusId: "protocol-options",
        label: "Device Redirection",
        protocols: ["rdp"],
        copy: [
          "Clipboard",
          "Drives",
          "Printers",
          "Smart cards",
          "WebAuthn",
          "USB devices",
        ],
        valuePaths: ["rdpSettings.deviceRedirection"],
      },
      {
        id: "rdp-performance",
        focusId: "protocol-options",
        label: "Performance",
        protocols: ["rdp"],
        copy: [
          "Wallpaper",
          "Font smoothing",
          "Desktop composition",
          "Connection speed",
          "Target FPS",
        ],
        valuePaths: ["rdpSettings.performance"],
      },
      {
        id: "rdp-security",
        focusId: "protocol-options",
        label: "Security",
        protocols: ["rdp"],
        copy: ["TLS", "NLA", "CredSSP", "Certificate validation"],
        valuePaths: ["rdpSettings.security"],
      },
      {
        id: "rdp-gateway",
        focusId: "protocol-options",
        label: "RDP Gateway",
        protocols: ["rdp"],
        copy: [
          "Gateway server",
          "Authentication method",
          "Credential source",
          "Transport mode",
        ],
        valuePaths: ["rdpSettings.gateway"],
      },
      {
        id: "rdp-hyper-v",
        focusId: "protocol-options",
        label: "Hyper-V",
        protocols: ["rdp"],
        copy: ["VM ID", "Enhanced Session Mode", "Host server"],
        valuePaths: ["rdpSettings.hyperv"],
      },
      {
        id: "rdp-negotiation",
        focusId: "protocol-options",
        label: "Negotiation",
        protocols: ["rdp"],
        copy: ["Auto-detect", "Strategy", "Retry delay", "Load balancing"],
        valuePaths: ["rdpSettings.negotiation"],
      },
      {
        id: "rdp-advanced",
        focusId: "protocol-options",
        label: "Advanced",
        protocols: ["rdp"],
        copy: [
          "Session close policy",
          "Client name",
          "Read timeout",
          "Stats interval",
        ],
        valuePaths: ["rdpSettings.advanced"],
      },
      {
        id: "rdp-tcp",
        focusId: "protocol-options",
        label: "TCP",
        protocols: ["rdp"],
        copy: ["Connect timeout", "TCP_NODELAY", "Keep-alive", "Socket buffer"],
        valuePaths: ["rdpSettings.tcp"],
      },
      {
        id: "winrm-options",
        focusId: "protocol-options",
        label: "Windows Remote Management (WinRM)",
        copy: [
          "Enable WinRM Tools",
          "Domain",
          "Transport",
          "Authentication",
          "TLS",
          "WMI namespace",
          "Use global",
          "Enabled",
          "Disabled",
        ],
        visibleWhen: (formData) =>
          formData.protocol === "winrm" ||
          formData.protocol === "rdp" ||
          formData.osType === "windows",
        valuePaths: ["domain", "winrmSettings"],
      },
      {
        id: "cloud-gcp",
        focusId: "protocol-options",
        label: "Google Cloud Provider Configuration",
        protocols: ["gcp"],
        copy: [
          "Project ID",
          "Zone",
          "Service Account Key (JSON)",
          "Instance ID/Name",
        ],
        valuePaths: [
          "cloudProvider.projectId",
          "cloudProvider.zone",
          "cloudProvider.instanceId",
          "cloudProvider.instanceName",
        ],
      },
      {
        id: "cloud-azure",
        focusId: "protocol-options",
        label: "Azure Cloud Provider Configuration",
        protocols: ["azure"],
        copy: [
          "Subscription ID",
          "Resource Group",
          "Client ID",
          "Client Secret",
          "Tenant ID",
          "Instance ID/Name",
        ],
        valuePaths: [
          "cloudProvider.subscriptionId",
          "cloudProvider.resourceGroup",
          "cloudProvider.clientId",
          "cloudProvider.tenantId",
          "cloudProvider.instanceId",
          "cloudProvider.instanceName",
        ],
      },
      {
        id: "cloud-digital-ocean",
        focusId: "protocol-options",
        label: "Digital Ocean Cloud Provider Configuration",
        protocols: ["digital-ocean"],
        copy: ["API Key", "Region", "Instance ID/Name"],
        valuePaths: [
          "cloudProvider.region",
          "cloudProvider.instanceId",
          "cloudProvider.instanceName",
        ],
      },
      {
        id: "two-factor",
        focusId: "protocol-options",
        label: "2FA / TOTP",
        copy: [
          "Time-based One-Time Password configurations for two-factor authentication.",
        ],
      },
      {
        id: "credential-accounts",
        focusId: "credential-accounts",
        label: "Saved accounts and default credentials",
        protocolSubtabId: "authentication",
        excludedProtocols: ["serial", "raw", "rlogin", "xdmcp"],
        keywords: [
          "multiple accounts",
          "credentials",
          "username",
          "password",
          "default account",
          "link account",
          "vault",
        ],
      },
      {
        id: "backup-codes",
        focusId: "protocol-options",
        label: "Backup Codes",
        keywords: ["recovery codes"],
      },
      {
        id: "security-questions",
        focusId: "protocol-options",
        label: "Security Questions",
      },
      {
        id: "recovery-information",
        focusId: "protocol-options",
        label: "Recovery Information",
      },
    ],
    connectionOnly: true,
  },
  {
    id: "behavior-focus",
    tabId: "behavior",
    label: "Focus Behavior",
    keywords: ["behavior", "focus", "background", "windows management"],
    fields: [
      { id: "focus-on-connect", label: "On Connect" },
      {
        id: "focus-on-winmgmt-tool",
        label: "On Windows Management Tool",
        keywords: ["winrm", "rdp"],
        visibleWhen: (formData) =>
          formData.osType === "windows" ||
          formData.protocol === "rdp" ||
          formData.protocol === "winrm",
      },
    ],
    connectionOnly: true,
  },
  {
    id: "behavior-connection",
    tabId: "behavior",
    label: "Connection Policy Overrides",
    keywords: ["behavior", "retry", "close", "inherit", "global"],
    copy: [
      "Leave numeric values empty or choose Use global setting to inherit application defaults.",
    ],
    fields: [
      {
        id: "retry-attempts",
        label: "Retry attempts",
        copy: ["Global", "0 disables automatic retries for this connection."],
      },
      {
        id: "retry-delay",
        label: "Retry delay (ms)",
        copy: ["Global"],
      },
      {
        id: "warn-on-close",
        label: "Warn on close",
        optionText: [
          "Use global setting",
          "Warn before closing",
          "Close without warning",
        ],
      },
      {
        id: "enable-winrm-tools",
        label: "WinRM tools",
        optionText: ["Use global setting", "Enabled", "Disabled"],
        visibleWhen: (formData) =>
          formData.osType === "windows" ||
          formData.protocol === "rdp" ||
          formData.protocol === "winrm",
      },
    ],
    connectionOnly: true,
  },
  {
    id: "behavior-automation",
    tabId: "behavior",
    label: "Session Automation",
    keywords: [
      "behavior",
      "rules",
      "events",
      "actions",
      "lifecycle",
      "window",
      "focus",
      "minimize",
      "restore",
      "close",
      "detached",
    ],
    copy: [
      "Rules run in order. Actions inside each matching rule also run in order.",
      "Add automation rule",
      "No automation rules. Add one to react to a session lifecycle event.",
      "This automation cannot be safely edited in the version 1 editor.",
      "Replace with an empty version 1 automation",
    ],
    fields: [
      {
        id: "behavior-automation",
        label: "Session automation",
        optionText: [
          "Show notification",
          "Write log entry",
          "Reconnect",
          "Run saved script",
          "Focus session and owning window",
          "Close session tab",
          "Set owning window state",
          "Window focused",
          "Window blurred",
          "Window minimized",
          "Window restored",
          "Window close requested",
          "Window closed",
          "Main window",
          "Detached windows",
        ],
      },
    ],
    dynamicFields: getBehaviorAutomationFields,
    connectionOnly: true,
  },
  {
    id: "organize-tab-group",
    tabId: "organize",
    label: "Default tab group",
    keywords: [
      "organize",
      "folder",
      "children",
      "nested",
      "inherit",
      "automatic",
      "tabs",
      "group",
    ],
    copy: [
      "Automatically groups new sessions for children, including nested and future connections.",
      "Open tabs are not moved.",
    ],
    fields: [
      {
        id: "defaultTabGroupId",
        label: "Default tab group",
        valuePaths: ["defaultTabGroupId"],
      },
    ],
  },
  {
    id: "organize-icon",
    tabId: "organize",
    label: "Connection Icon",
    keywords: [
      "organize",
      "icon",
      "appearance",
      "symbol",
      "automatic",
      "manual override",
      "palette",
    ],
    copy: [
      "Search icons by label, key, category, protocol, or integration.",
      "Use the automatic protocol or integration icon.",
    ],
    fields: [{ id: "icon", label: "Connection Icon", valuePaths: ["icon"] }],
  },
  {
    id: "organize-tags",
    tabId: "organize",
    label: "Tags",
    keywords: ["organize", "tags", "labels"],
    fields: [{ id: "tags", label: "Tags", valuePaths: ["tags"] }],
  },
  {
    id: "notes-description",
    tabId: "notes",
    label: "Description & Notes",
    keywords: ["notes", "description", "documentation", "comments"],
    copy: ["Add notes about this connection."],
    fields: [
      {
        id: "description",
        label: "Description & Notes",
        keywords: ["owner", "documentation", "comments"],
        valuePaths: ["description"],
      },
    ],
  },
  {
    id: "notes-machine-assignment",
    tabId: "notes",
    label: "Machine assignment",
    connectionOnly: true,
    keywords: [
      "machine",
      "server",
      "container",
      "vm",
      "virtual machine",
      "host",
      "asset",
    ],
    copy: [
      "Link an existing saved server, container or virtual machine in this connection's notes.",
    ],
    fields: [
      {
        id: "machine-connection",
        label: "Linked saved connection",
        keywords: ["machine assignment", "saved machine", "linked server"],
        valuePaths: ["machineAssignment.connectionRef.connectionId"],
      },
      {
        id: "machine-type",
        label: "Machine type",
        valuePaths: ["machineAssignment.type"],
      },
      {
        id: "machine-name",
        label: "Machine name",
        valuePaths: ["machineAssignment.name"],
      },
      {
        id: "machine-resource-id",
        label: "Machine ID",
        valuePaths: ["machineAssignment.resourceId"],
      },
      {
        id: "machine-host",
        label: "Hosting server",
        valuePaths: ["machineAssignment.host"],
      },
    ],
  },
  RAW_SOCKET_CONNECTION_EDITOR_SEARCH_DESCRIPTOR,
  ...RLOGIN_CONNECTION_EDITOR_SEARCH_DESCRIPTORS,
  POWERSHELL_REMOTING_CONNECTION_EDITOR_SEARCH_DESCRIPTOR,
] as const satisfies readonly ConnectionEditorSearchDescriptor[];

export function getConnectionEditorTabs(
  isGroup: boolean,
): readonly ConnectionEditorTabDescriptor[] {
  return CONNECTION_EDITOR_TABS.filter(
    (tab) => !isGroup || !("connectionOnly" in tab) || !tab.connectionOnly,
  );
}

export function getConnectionEditorSearchDescriptors(
  isGroup: boolean,
): readonly ConnectionEditorSearchDescriptor[] {
  return CONNECTION_EDITOR_SEARCH_DESCRIPTORS.filter(
    (descriptor) =>
      !isGroup ||
      !("connectionOnly" in descriptor) ||
      !descriptor.connectionOnly,
  );
}

export function navigateToConnectionEditorSearchDescriptor(
  sectionId: string,
  handlers: ConnectionEditorSearchNavigationHandlers,
  fieldId?: string,
  descriptors: readonly ConnectionEditorSearchDescriptor[] = CONNECTION_EDITOR_SEARCH_DESCRIPTORS,
): boolean {
  const descriptor = descriptors.find(
    (candidate) => candidate.id === sectionId,
  );
  if (!descriptor) return false;

  const field = fieldId
    ? descriptor.fields.find((candidate) => candidate.id === fieldId)
    : undefined;
  if (fieldId && !field) return false;

  handlers.activateTab(descriptor.tabId);
  if (descriptor.expandableSectionId) {
    handlers.expandSection?.(descriptor.expandableSectionId);
  }
  if (field) {
    handlers.focusField?.(
      field.focusId ?? field.id,
      descriptor.id,
      field.label,
    );
  }

  return true;
}
