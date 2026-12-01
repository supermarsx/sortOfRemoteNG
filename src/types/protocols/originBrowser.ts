/** Trusted shell IPC only. The native host resolves parents, routes and secrets. */
export interface OriginBrowserOwner {
  readonly ownerDatabaseId: string;
  readonly connectionId: string;
  /** Connection tab/session ID, matching native BrowserIdentity::session_id. */
  readonly sessionId: string;
}

export interface OriginBrowserIdentity extends OriginBrowserOwner {
  /** Native allocated; a renderer requestId is never an attemptId. */
  readonly attemptId: string;
}

/** Logical pixels relative to the containing app content view. No DPI scaling. */
export interface OriginBrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type OriginBrowserConsent =
  | { readonly kind: "required" }
  | { readonly kind: "existing-grant"; readonly grantId: string };

export interface OriginBrowserPolicy {
  readonly darkMode: "forced";
  readonly autoLogin: {
    readonly enabled: true;
    /** A reference only; native must verify owner, origin, scope and validity. */
    readonly consent: OriginBrowserConsent;
  };
}

export type OriginBrowserUnavailableReason =
  | "runtime-missing"
  | "platform-unsupported"
  | "containment-unverified"
  | "policy-unavailable"
  | "owner-unavailable"
  | "host-unavailable";

export type OriginBrowserCapability =
  // An authorized create may start the runtime; this is not verified readiness.
  | { readonly availability: "deferred" }
  // Only native acceptance of every required policy may report available.
  | { readonly availability: "available" }
  | {
      readonly availability: "unavailable";
      readonly reason: OriginBrowserUnavailableReason;
    };

/** Process-wide startup evidence only, never paths, saved settings or secrets. */
export interface OriginBrowserRuntimeFailure {
  readonly code:
    | "data-directory"
    | "runtime-package"
    | "startup-provider"
    | "certificate-bridge"
    | "runtime-policy"
    | "startup-timeout"
    | "ui-dispatch"
    | "runtime-initialization";
  readonly stage: "preparing" | "initializing" | "policy-readback";
}

/** Older hosts omit this field; unknown host values must never become prose. */
export function originBrowserRuntimeFailure(
  value: unknown,
): OriginBrowserRuntimeFailure | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { code, stage } = value as Record<string, unknown>;
  if (
    typeof code !== "string" ||
    ![
      "data-directory",
      "runtime-package",
      "startup-provider",
      "certificate-bridge",
      "runtime-policy",
      "startup-timeout",
      "ui-dispatch",
      "runtime-initialization",
    ].includes(code) ||
    (stage !== "preparing" &&
      stage !== "initializing" &&
      stage !== "policy-readback")
  )
    return;
  return { code: code as OriginBrowserRuntimeFailure["code"], stage };
}

/** Fixed native lifecycle fault categories, not arbitrary exception messages. */
export type OriginBrowserFailureReason =
  | "renderer"
  | "session"
  | "database-owner"
  | "watchdog"
  | "private-context"
  | "private-proxy"
  | "certificate-bridge"
  | "redirect-denied"
  | "native-state"
  | "runtime-unavailable"
  | "owner-window"
  | "callback"
  | "native-surface"
  | "load"
  /** The saved connection or a record it depends on changed; recoverable. */
  | "source-changed";

/** Forward-compatible diagnostics: unknown reasons are omitted, never echoed. */
export function originBrowserFailureReason(
  phase: unknown,
  reason: unknown,
): OriginBrowserFailureReason | undefined {
  if (phase !== "failed") return undefined;
  switch (reason) {
    case "renderer":
    case "session":
    case "database-owner":
    case "watchdog":
    case "private-context":
    case "private-proxy":
    case "certificate-bridge":
    case "redirect-denied":
    case "native-state":
    case "runtime-unavailable":
    case "owner-window":
    case "callback":
    case "native-surface":
    case "load":
    case "source-changed":
      return reason;
    default:
      return undefined;
  }
}

export interface OriginBrowserSnapshot {
  readonly identity: OriginBrowserIdentity;
  /** Monotonic per native attempt, including status replies and events. */
  readonly sequence: number;
  /** Attachment is a lifecycle fact, never a provider-login readiness claim. */
  readonly phase: "starting" | "attached" | "closing" | "closed" | "failed";
  /** Present only for failed snapshots; older hosts may omit the cause. */
  readonly failureReason?: OriginBrowserFailureReason;
  /** Failed document request on a still-attached browser. Safe diagnostics only. */
  readonly loadFailure?: OriginBrowserLoadFailure;
  /** Native redacts credentials, query and fragment before emitting. */
  readonly displayUrl: string;
  /** Owner-window address only: full HTTP(S) URL without userinfo. Never log,
   * persist or copy into diagnostics. Optional for older native payloads. */
  readonly currentUrl?: string;
  readonly title: string;
  /** Page favicon for the tab strip, already sanitized by
   * `originBrowserFaviconUrl`. Optional: current native hosts do not emit it. */
  readonly faviconUrl?: string;
  readonly loading: boolean;
  /** Native verified main-document OnLoadEnd; attachment alone is insufficient. */
  readonly documentLoaded?: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

export type OriginBrowserLoadFailureCategory =
  | "dns"
  | "connection"
  | "timeout"
  | "network-changed"
  | "offline"
  | "proxy"
  | "certificate"
  | "tls"
  | "blocked"
  | "http"
  | "redirect"
  | "cache"
  | "other";

export interface OriginBrowserLoadFailure {
  readonly code: number;
  readonly category: OriginBrowserLoadFailureCategory;
}

/** Copy only known scalar evidence; never retain native text or extra fields. */
export function originBrowserLoadFailure(
  phase: unknown,
  value: unknown,
): OriginBrowserLoadFailure | undefined {
  if (phase !== "attached" || !value || typeof value !== "object")
    return undefined;
  const { code, category } = value as Record<string, unknown>;
  if (
    typeof code !== "number" ||
    !Number.isInteger(code) ||
    code < -2147483648 ||
    code >= 0 ||
    code === -1 ||
    code === -3
  )
    return undefined;
  switch (category) {
    case "dns":
    case "connection":
    case "timeout":
    case "network-changed":
    case "offline":
    case "proxy":
    case "certificate":
    case "tls":
    case "blocked":
    case "http":
    case "redirect":
    case "cache":
    case "other":
      return Object.freeze({ code, category });
    default:
      return undefined;
  }
}

const FAVICON_DATA_URL =
  /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Favicons come from arbitrary sites. Accept only base64 raster data URLs
 * and plain https URLs (the app CSP's img-src blocks http), with no userinfo
 * or control characters. Anything else is dropped so the tab shows the globe;
 * an invalid favicon never invalidates the snapshot carrying it. */
export function originBrowserFaviconUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  if (value.startsWith("data:")) {
    return value.length <= 65_536 && FAVICON_DATA_URL.test(value)
      ? value
      : undefined;
  }
  if (value.length > 2_048 || /[\p{Cc}\s]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password)
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** Volatile Quick Connect input. No saved-record, route or vault references. */
export interface OriginBrowserQuickConnect {
  readonly protocol: "http" | "https";
  readonly hostname: string;
  readonly port: number;
  readonly httpVerifySsl: boolean;
  readonly basicAuthUsername?: string;
  readonly basicAuthPassword?: string;
}

export type OriginBrowserProxyTheme = Readonly<Record<"background" | "surface" | "text" | "textSecondary" | "textMuted" | "border" | "primary" | "primaryRgb" | "error" | "errorRgb" | "warning" | "warningRgb" | "success" | "successRgb" | "info" | "infoRgb", string>>;

export interface OriginBrowserCreateRequest {
  readonly proxyTheme?: OriginBrowserProxyTheme;
  readonly quickConnect?: OriginBrowserQuickConnect;
  readonly owner: OriginBrowserOwner;
  /** Compare with authoritative native database state; not renderer authority. */
  readonly expectedSecurityRevision: string;
  /** Required managed unlock-session proof; no unprotected/legacy fallback. */
  readonly sourceSessionId: string;
  readonly requestId: string;
  /** Requested source URL. Native validates the saved connection before use. */
  readonly initialUrl: string;
  readonly bounds: OriginBrowserBounds;
  /** Create hidden and unfocused, including while awaiting the reply. */
  readonly visible: false;
  readonly policy: OriginBrowserPolicy;
}

export interface OriginBrowserCreateResult {
  readonly requestId: string;
  readonly snapshot: OriginBrowserSnapshot;
}

export type OriginBrowserAction =
  | {
      readonly kind: "zoom";
      /** Finite percentage in the inclusive range 25–500. */
      readonly percent: number;
      readonly presentationRevision: number;
    }
  | {
      readonly kind: "find";
      /** Correlation only; owner/attempt authority stays native. */
      readonly requestId?: string;
      /** Nonempty, at most 1,024 UTF-8 bytes; no NUL. */
      readonly text: string;
      readonly forward: boolean;
      readonly matchCase: boolean;
      readonly findNext: boolean;
      readonly presentationRevision: number;
    }
  | {
      readonly kind: "stop-find";
      readonly clearSelection: boolean;
      readonly presentationRevision: number;
    }
  | {
      readonly kind: "presentation";
      /** Native ignores older revisions, including queued UI-thread work. */
      readonly revision: number;
      readonly bounds: OriginBrowserBounds | null;
      readonly visible: boolean;
      /** Window-logical rectangles covered by shell menus/dialogs. */
      readonly occlusions?: readonly OriginBrowserBounds[];
      readonly inputBlocked?: boolean;
    }
  | {
      readonly kind: "focus";
      /** Native only focuses the current visible presentation revision. */
      readonly presentationRevision: number;
    }
  | {
      /** Explicit app-toolbar inspection of this native page only. */
      readonly kind: "devtools";
      readonly presentationRevision: number;
    }
  | { readonly kind: "back" | "forward" | "reload" | "stop" };

export interface OriginBrowserStatusRequest {
  readonly owner: OriginBrowserOwner;
  readonly identity?: OriginBrowserIdentity;
}

export const ORIGIN_BROWSER_FIND_EVENT = "origin-browser-find-result";
export const ORIGIN_BROWSER_FIND_OPEN_EVENT = "origin-browser-find-open";
export interface OriginBrowserFindResult {
  readonly requestId: string;
  readonly activeMatchOrdinal: number;
  readonly numberOfMatches: number;
  readonly finalUpdate: boolean;
}
export interface OriginBrowserFindEvent {
  readonly sourceIdentity: OriginBrowserIdentity;
  readonly viewId: string | null;
  readonly result: OriginBrowserFindResult;
}

export interface OriginBrowserStatusResult {
  readonly supportsProxyTheme?: boolean;
  readonly capability: OriginBrowserCapability;
  readonly snapshot: OriginBrowserSnapshot | null;
  readonly runtimeFailure?: OriginBrowserRuntimeFailure;
}

export const ORIGIN_BROWSER_STATE_EVENT = "origin-browser-state";

/** All invokes use `{ request }`. Close is idempotent, revokes immediately and
 * resolves only after native cleanup is acknowledged.
 * Native must also close on owner lock, window destruction and host failure;
 * renderer teardown is best effort and cannot enforce those boundaries.
 */
export interface OriginBrowserTransport {
  create(
    request: OriginBrowserCreateRequest,
  ): Promise<OriginBrowserCreateResult>;
  navigate(request: {
    identity: OriginBrowserIdentity;
    url: string;
  }): Promise<void>;
  control(request: {
    identity: OriginBrowserIdentity;
    action: OriginBrowserAction;
  }): Promise<void>;
  close(request: { identity: OriginBrowserIdentity }): Promise<void>;
  status(
    request: OriginBrowserStatusRequest,
  ): Promise<OriginBrowserStatusResult>;
  listen(
    listener: (snapshot: OriginBrowserSnapshot) => void,
  ): Promise<() => void>;
}

/** Mirrors native control.rs; zero/minimized bounds mean hide, never resize. */
export function originBrowserBounds(
  value: OriginBrowserBounds | null,
): OriginBrowserBounds | null {
  if (
    !value ||
    ![value.x, value.y, value.width, value.height].every(Number.isFinite) ||
    value.x < 0 ||
    value.y < 0 ||
    value.width < 1 ||
    value.height < 1 ||
    value.x + value.width > 32_768 ||
    value.y + value.height > 32_768 ||
    value.width * value.height > 67_108_864
  )
    return null;
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}
