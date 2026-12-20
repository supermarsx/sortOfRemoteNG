import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  House,
  Code2,
  LoaderCircle,
  RotateCcw,
  RotateCw,
  Square,
  Video,
  X,
} from "lucide-react";
import type {
  Connection,
  ConnectionSession,
  ExchangeMailbox,
} from "../../../types/connection/connection";
import { useConnections } from "../../../contexts/useConnections";
import { useSettings } from "../../../contexts/SettingsContext";
import { useToastContext } from "../../../contexts/ToastContext";
import { announceMcpAction } from "../../../hooks/app/useAutomationActivity";
import type { TFunction } from "i18next";
import {
  clearConnectionData,
  type ClearConnectionDataResult,
  type OriginBrowserDataError,
  type OriginBrowserDataOutcome,
} from "../../../services/originBrowserData";
import { useSessionRenderActivity } from "../../../contexts/SessionRenderActivityContext";
import { useNativeDisplayEntry } from "../../../utils/session/nativeBrowserDisplay";
import { useNativeBrowserDisplayHost } from "../../../hooks/protocol/useNativeBrowserDisplayHost";
import {
  useOriginBrowser,
  type OriginBrowserRestartReason,
} from "../../../hooks/protocol/useOriginBrowser";
import {
  BROWSER_HISTORY_OPEN_EVENT,
  type BrowserHistoryOpenDetail,
} from "../../../utils/browser/browserEventLog";
import { useOriginBrowserEventLog } from "../../../hooks/protocol/useOriginBrowserEventLog";
import {
  originBrowserLoadError,
  originBrowserSessionError,
} from "../../../hooks/protocol/originBrowserSessionError";
import { useOriginBrowserOwner } from "../../../hooks/protocol/useOriginBrowserOwner";
import { useOriginBrowserSshTrust } from "../../../hooks/protocol/useOriginBrowserSshTrust";
import { useOriginQuickConnection } from "../../../hooks/protocol/useOriginQuickConnection";
import {
  nativeBrowserOcclusion,
  useOriginBrowserOverlays,
} from "../../../hooks/protocol/useOriginBrowserOverlays";
import { useOriginBrowserConfirmation } from "../../../hooks/protocol/originBrowserConfirmations";
import {
  originBrowserConnectionTarget,
  originBrowserSavedSource,
} from "../../../hooks/protocol/originBrowserConnectionTarget";
import { nativeBrowserAuthoritySignature } from "../../../utils/connection/nativeBrowserAuthoritySignature";
import {
  normalizeBrowserSettingsReconnect,
  normalizeWebBrowserSettings,
} from "../../../utils/settings/webBrowserSettings";
import { resolveConnectionBrowserSettings } from "../../../utils/settings/browserSessionSettings";
import { captureSessionDatabaseAccess } from "../../../utils/session/sessionDatabaseOwnership";
import type { SettingsTabId } from "../../SettingsDialog/settingsConstants";
import OriginBrowserViewport from "./OriginBrowserViewport";
import { TextInput } from "../../ui/forms/TextInput";
import OriginBrowserCapabilityNotice from "./OriginBrowserCapabilityNotice";
import OriginBookmarkBar from "./OriginBookmarkBar";
import OriginBookmarkButton from "./OriginBookmarkButton";
import OriginPageFind, { OriginPageZoom } from "./OriginPageTools";
import OriginMoreMenu, { type OriginBrowserClearKind } from "./OriginMoreMenu";
import OriginHistoryMenu from "./OriginHistoryMenu";
import { useOriginPageMenu } from "../../../hooks/protocol/useOriginPageMenu";
import { useOriginFindResults } from "../../../hooks/protocol/useOriginFindResults";
import { useNativeBrowserRecording } from "../../../hooks/protocol/useNativeBrowserRecording";
import { useOriginWebsiteAutomation } from "../../../hooks/protocol/useOriginWebsiteAutomation";
import OriginAutomationControls from "./OriginAutomationControls";
import OriginMcpRequest from "./OriginMcpRequest";
import OriginExchangeMailbox from "./OriginExchangeMailbox";
import {
  exchangeMailboxFields,
  isExchangeMailboxPage,
  normalizeExchangeMailboxOrder,
  normalizeExchangeMailboxes,
  orderExchangeMailboxes,
} from "../../../utils/connection/exchangeMailboxPicker";
import { resolveExchangeOwaInitialUrl } from "../../../utils/connection/exchangeOwaProfile";
import { useOriginBrowserNotices } from "../../../hooks/protocol/useOriginBrowserNotices";
import {
  httpTypingOrigin,
  saveHttpTypingOrigin,
} from "../../../utils/connection/httpTypingOrigins";
import OriginBrowserNotices from "./OriginBrowserNotices";
import NativeBrowserDownloads from "./NativeBrowserDownloads";
import { useOriginSelectedDownloads } from "../../../hooks/protocol/useOriginSelectedDownloads";
import { useNativeOriginPopupBridge } from "../../../hooks/protocol/useNativeOriginPopupBridge";
import { useOriginBrowserPopups } from "../../../hooks/protocol/useOriginBrowserPopups";
import { samePopupSource } from "../../../types/protocols/originBrowserPopups";
import OriginPopupTabs from "./OriginPopupTabs";
import { useNativeBrowserExtensions } from "../../../hooks/protocol/useNativeBrowserExtensions";
import { useNativeBrowserAppearance } from "../../../hooks/protocol/useNativeBrowserAppearance";
import { useNativeBrowserExtensionReceipt } from "../../../hooks/protocol/useNativeBrowserExtensionReceipt";
import NativeBrowserExtensionControls from "./NativeBrowserExtensionControls";
import progressStyles from "./NavigationProgress.module.css";
import OriginMfaOriginRepair from "./OriginMfaOriginRepair";
import { useNativeLoginActivity } from "../../../hooks/protocol/useNativeLoginActivity";
import { NativeLoginStatus } from "../../app/NativeLoginStatus";
import { useOriginAutoLoginRetry } from "../../../hooks/protocol/useOriginAutoLoginRetry";
import { autoLoginRetryMessage } from "../../../utils/protocol/autoLoginRetryMessages";
import { useTranslation } from "react-i18next";
import OriginCredentialControls, {
  OriginToolbarPopover,
} from "./OriginCredentialControls";
import NativeBrowserRecordingControls from "./NativeBrowserRecordingControls";
import { PopoverSurface } from "../../ui/overlays/PopoverSurface";
import { OriginBrowserFailureDiagnostics } from "./OriginBrowserFailureDiagnostics";
import {
  getOriginBrowserFailureDetails,
  type BrowserRecoveryAction,
} from "../../../hooks/protocol/originBrowserFailureDetails";
import { requestOriginBrowserRecovery } from "../../../utils/session/originBrowserRecovery";
import { getQuickConnectConnection } from "../../../utils/session/runtimeConnectionRegistry";
import OriginBrowserRecoveryActions from "./OriginBrowserRecoveryActions";
import OriginConnectionHealthControl from "./OriginConnectionHealthControl";
import OriginBrowserSecurityControl from "./OriginBrowserSecurityControl";
import NativeBrowserSettingsControls, {
  NativeBrowserSettingsSaveAfterCloseError,
  type NativeBrowserSettingsChanges,
} from "./NativeBrowserSettingsControls";
import { useOriginConnectionHealth } from "../../../hooks/protocol/useOriginConnectionHealth";

/** Native answers a create within its 20 s engine wait plus the saved initial
 * load timeout and 5 s. The rest is the slack the hook's own default leaves. */
const NATIVE_START_MARGIN_SECONDS = 60;

type RestartStage = "running" | "done" | "failed";
/** One notice per in-place restart, in the user's terms. Proxy recovery is
 * "done" only after its replacement loads a real page successfully. */
const RESTART_NOTICES: Record<
  OriginBrowserRestartReason,
  Record<RestartStage, string>
> = {
  "source-changed": {
    running:
      "This connection's saved settings changed. Reconnecting this tab to apply them…",
    done: "This connection's saved settings changed, so this tab reconnected to apply them.",
    failed:
      "This connection's saved settings changed, so this tab tried to reconnect. It could not; the error below explains why.",
  },
  "settings-saved": {
    running: "Saving browser settings and reconnecting this tab…",
    done: "Browser settings saved. This tab reconnected to apply them.",
    failed:
      "Browser settings were saved, but this tab could not reconnect. The error below explains why.",
  },
  "session-cleared": {
    running: "Clearing this browser session and reconnecting…",
    done: "Browser session cleared. This tab reconnected with a new one.",
    failed:
      "The browser session was cleared, but this tab could not reconnect. The error below explains why.",
  },
  "cache-cleared": {
    running: "Clearing this connection's page cache and reconnecting…",
    done: "Page cache cleared. This tab reconnected and reloaded the website.",
    failed:
      "The page cache was cleared, but this tab could not reconnect. The error below explains why.",
  },
  "sign-in-cleared": {
    running: "Clearing this connection's saved sign-in and reconnecting…",
    done: "Saved sign-in cleared. This tab reconnected without it.",
    failed:
      "The saved sign-in was cleared, but this tab could not reconnect. The error below explains why.",
  },
  "relay-ended": {
    running:
      "The app's internal proxy for this tab stopped. Reconnecting this tab with a new one…",
    done: "The app's internal proxy for this tab stopped, so this tab reconnected with a new one.",
    failed:
      "The app's internal proxy for this tab stopped, so this tab tried to reconnect. It could not; the error below explains why.",
  },
  "proxy-unreachable": {
    running:
      "The browser could not reach its internal proxy. Reconnecting with a fresh proxy…",
    done: "This tab reconnected with a fresh internal proxy.",
    failed:
      "The fresh internal proxy could not load the website. Review the diagnostics and retry.",
  },
  requested: {
    running: "Reconnecting this tab…",
    done: "This tab reconnected.",
    failed: "This tab could not reconnect. The error below explains why.",
  },
};

/** What each in-tab clear removes from the saved connection, and the restart
 * that replaces the closed attempt. */
const CLEAR_SCOPES: Record<
  OriginBrowserClearKind,
  { cookies: boolean; cache: boolean; reason: OriginBrowserRestartReason }
> = {
  session: { cookies: true, cache: true, reason: "session-cleared" },
  cache: { cookies: false, cache: true, reason: "cache-cleared" },
  "sign-in": { cookies: true, cache: false, reason: "sign-in-cleared" },
};
const CLEAR_REASONS: ReadonlySet<OriginBrowserRestartReason> = new Set(
  Object.values(CLEAR_SCOPES).map((scope) => scope.reason),
);

function clearFailureMessage(
  t: TFunction,
  error: OriginBrowserDataError,
): string {
  switch (error) {
    case "browser-session-open":
      return t(
        "originBrowser.clearData.sessionOpen",
        "Saved browser data was not cleared because another tab of this connection is still open. Close it and try again. This tab reconnected.",
      );
    case "unavailable":
      return t(
        "originBrowser.clearData.unavailable",
        "This version of the app cannot clear saved browser data. This tab reconnected.",
      );
    default:
      return t(
        "originBrowser.clearData.failed",
        "Saved browser data could not be cleared. Check database access and try again. This tab reconnected.",
      );
  }
}

export default function OriginConnectionBrowser({
  session,
  sharedPopupId,
  onOpenSettings,
}: {
  session: ConnectionSession;
  sharedPopupId?: string;
  onOpenSettings?: (tab?: SettingsTabId) => void;
}) {
  const context = useConnections();
  const { settings, settingsReady } = useSettings();
  const reconnectMode = normalizeBrowserSettingsReconnect(
    settings.browserSettingsReconnect,
  );
  const { toast } = useToastContext();
  // These fallback values are display-only. Invalid shared settings never
  // reach native creation or the permissions dialog's save path.
  let globalBrowserConfig = normalizeWebBrowserSettings(undefined);
  let globalBrowserConfigInvalid = false;
  try {
    globalBrowserConfig = normalizeWebBrowserSettings(settings.webBrowser);
  } catch {
    globalBrowserConfigInvalid = true;
  }
  const { isActive } = useSessionRenderActivity();
  const closeRef = useRef<(() => Promise<void>) | null>(null);
  const lifetime = useRef(false);
  const currentSettings = useRef(settings.webBrowser);
  useLayoutEffect(() => {
    currentSettings.current = settings.webBrowser;
  }, [settings.webBrowser]);
  useLayoutEffect(() => {
    lifetime.current = true;
    return () => {
      lifetime.current = false;
    };
  }, []);
  // A page displayed in a detached window keeps its owner here but is clipped
  // by that window's overlays, not this window's.
  const display = useNativeDisplayEntry(session.id);
  const localOverlays = useOriginBrowserOverlays(isActive && !display);
  const overlays = display
    ? {
        blocked: display.slot?.blocked ?? false,
        rectangles: display.slot?.rectangles ?? [],
        refresh: localOverlays.refresh,
      }
    : localOverlays;
  const hide = overlays.refresh;
  // A pending security prompt for this tab hides its native view outright
  // instead of only clipping it, so nothing native can sit above the prompt.
  const awaitingConfirmation = useOriginBrowserConfirmation(session.id);
  const overlayOpen = overlays.blocked || awaitingConfirmation !== null;
  const temporary = useOriginQuickConnection(
    session,
    context.state.connections,
    closeRef,
  );
  const isTemporary = !!temporary;
  // The saved-owner hook revokes on every database selection event. A
  // temporary tab must neither acquire its proof nor use its close callback.
  const inactiveCloseRef = useRef<(() => Promise<void>) | null>(null);
  const savedProof = useOriginBrowserOwner(
    isTemporary ? { ...session, ownerDatabaseId: undefined } : session,
    isTemporary ? undefined : context.databaseAvailability,
    isTemporary ? inactiveCloseRef : closeRef,
  );
  const proof = temporary?.proof ?? savedProof;
  const matches = context.state.connections.filter(
    (row) => row.id === session.connectionId,
  );
  const connection = matches.length === 1 ? matches[0] : temporary?.connection;
  // Only a saved row has a database write to wait for and a host to follow.
  const savedRow = matches.length === 1 ? matches[0] : undefined;
  const ownerDatabaseId =
    proof?.ownerDatabaseId ?? session.ownerDatabaseId ?? "";
  // Display preferences only. Native independently authenticates its policies.
  let browserConfig = globalBrowserConfig;
  let browserConfigInvalid = globalBrowserConfigInvalid;
  try {
    browserConfig = resolveConnectionBrowserSettings(
      settings.webBrowser,
      connection?.browserSession,
    );
  } catch {
    browserConfigInvalid = true;
  }
  const [editing, setEditing] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"General" | "Permissions">(
    "General",
  );
  const [moreOpen, setMoreOpen] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [recordingOpen, setRecordingOpen] = useState(false);
  const [mailboxOpen, setMailboxOpen] = useState(false);
  const addressRef = useRef<HTMLInputElement>(null);
  // Native builds a saved tab's source from the saved row alone, so the
  // target follows a saved host or scheme edit that the session row predates.
  const savedSource = savedRow ? originBrowserSavedSource(savedRow) : undefined;
  let targetUrl = "";
  try {
    if (connection && savedSource !== null)
      targetUrl = originBrowserConnectionTarget(
        connection,
        savedSource ? { ...session, ...savedSource } : session,
      );
  } catch {
    /* Native navigation remains disabled. */
  }
  const authoritySignature = useMemo(
    () => (savedRow ? nativeBrowserAuthoritySignature(savedRow) : undefined),
    [savedRow],
  );
  // What the current attempt was started from. An edit reaches the row in
  // memory before the database write that native reads, so a saved tab moves
  // to it only once that write has finished (see the effect further down).
  const [applied, setApplied] = useState({
    initialUrl: targetUrl,
    authoritySignature,
  });
  const source =
    authoritySignature !== undefined && applied.authoritySignature !== undefined
      ? applied
      : { initialUrl: targetUrl, authoritySignature };
  const { initialUrl } = source;
  const ownerAvailable =
    !!proof && !!connection && !sharedPopupId && !session.reattachOnly;
  const canEdit =
    !globalBrowserConfigInvalid &&
    !isTemporary &&
    context.databaseAvailability?.status === "ready" &&
    context.databaseAvailability.databaseId === session.ownerDatabaseId &&
    !!connection;
  const permissionsOpen = editing && canEdit && ownerAvailable && isActive;
  // "Save for next connection" closes the page before it saves. The tab ends
  // only once the outcome of that save has been shown in its dialog.
  const [finishing, setFinishing] = useState(false);
  const holdFinalStatus = finishing && permissionsOpen;
  const dialogOpen =
    editing ||
    moreOpen ||
    bookmarksOpen ||
    credentialsOpen ||
    healthOpen ||
    securityOpen ||
    recordingOpen ||
    mailboxOpen ||
    overlayOpen;
  const popupBridge = useNativeOriginPopupBridge();
  const sshStarting = useRef(true);
  const pendingCreateId = useRef<() => string | null>(() => null);
  const sshTrust = useOriginBrowserSshTrust({
    sessionId: session.id,
    ownerDatabaseId,
    proof: proof ?? null,
    connection,
    connections: context.state.connections,
    settings,
    enabled: ownerAvailable && settingsReady !== false,
    isPending: () => sshStarting.current,
    getPendingCreateRequestId: () => pendingCreateId.current(),
  });
  const nativeBrowser = useOriginBrowser({
    transport: popupBridge.browserTransport,
    owner: {
      ownerDatabaseId,
      connectionId: session.connectionId,
      sessionId: session.id,
    },
    expectedSecurityRevision: proof?.expectedSecurityRevision ?? "",
    sourceSessionId: proof?.sourceSessionId ?? "",
    initialUrl,
    enabled: settingsReady !== false && !globalBrowserConfigInvalid,
    ownerAvailable: ownerAvailable && sshTrust.ready,
    active: isActive,
    dialogOpen: overlayOpen,
    preserveRenderingUnderOverlays: awaitingConfirmation === null,
    occlusions: overlays.rectangles,
    consent: { kind: "required" },
    assertOwner: proof?.assertCurrent,
    quickConnect: temporary?.quickConnect,
    authoritySignature: source.authoritySignature,
    reconnectOnSourceChange: reconnectMode === "automatic",
    startTimeoutMs: browserConfigInvalid
      ? undefined
      : Math.max(
          (browserConfig.initialLoadTimeoutSeconds +
            NATIVE_START_MARGIN_SECONDS) *
            1000,
          connection?.security?.sshTunnel?.enabled ||
            connection?.security?.tunnelChain?.some(
              (layer) =>
                layer.enabled &&
                ["ssh-tunnel", "local-forward", "ssh-jump"].includes(
                  layer.type,
                ) &&
                layer.sshTunnel?.forwardType === "local",
            )
            ? 180_000
            : 0,
        ),
  });
  useOriginBrowserEventLog(nativeBrowser.state, {
    connectionId: session.connectionId,
    sessionId: session.id,
    connectionName: connection?.name,
    private: isTemporary,
  });
  const navigateRef = useRef(nativeBrowser.navigate);
  navigateRef.current = nativeBrowser.navigate;
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<BrowserHistoryOpenDetail>).detail;
      if (detail?.sessionId === session.id && typeof detail.url === "string")
        void navigateRef.current(detail.url);
    };
    window.addEventListener(BROWSER_HISTORY_OPEN_EVENT, open);
    return () => window.removeEventListener(BROWSER_HISTORY_OPEN_EVENT, open);
  }, [session.id]);
  pendingCreateId.current =
    nativeBrowser.getPendingCreateRequestId ?? (() => null);
  sshStarting.current =
    nativeBrowser.state.phase === "starting" ||
    nativeBrowser.state.phase === "idle";
  const ownerlessState =
    nativeBrowser.state.unavailableReason === "owner-unavailable";
  const ownerStateSeen = useRef(false);
  // Listener registration temporarily gates native ownership. Keep its waiting
  // state through the commit that releases that gate, until native has observed
  // the real owner. A subsequent owner loss or registration failure stays an error.
  const preparingNativeStart =
    ownerAvailable &&
    settingsReady !== false &&
    !globalBrowserConfigInvalid &&
    !sshTrust.failed &&
    (!sshTrust.ready || (ownerlessState && !ownerStateSeen.current));
  const browser = sshTrust.failed
    ? {
        ...nativeBrowser,
        state: {
          ...nativeBrowser.state,
          phase: "error" as const,
          error: sshTrust.error ?? "SSH host-key verification could not start.",
          unavailableReason: null,
          startupFailure: {
            stage: "listen" as const,
            category: "ipc" as const,
          },
        },
        connectionStatus: "error" as const,
        reconnect: sshTrust.retry,
      }
    : preparingNativeStart
      ? {
          ...nativeBrowser,
          state: {
            phase: "starting" as const,
            snapshot: null,
            error: null,
            unavailableReason: null,
            startupFailure: null,
            configurationFailure: null,
            operationFailure: null,
            runtimeFailure: null,
            restart: null,
          },
          connectionStatus: "connecting" as const,
        }
      : nativeBrowser;
  const { close, navigate: nativeNavigate } = browser;
  useLayoutEffect(() => {
    closeRef.current = close;
    return () => {
      closeRef.current = null;
    };
  }, [close]);
  const { snapshot: rootSnapshot, phase, startupFailure } = browser.state;
  const { connectionStatus } = browser;
  const liveSession = context.state.sessions.find(
    (row) => row.id === session.id,
  );
  const sessionError =
    connectionStatus === "error"
      ? (browser.state.error ??
        getOriginBrowserFailureDetails(browser.state)
          .map(
            (detail) => `${detail.problem} ${detail.nextStep} [${detail.code}]`,
          )
          .join(" "))
      : undefined;
  const dispatchSession = context.dispatch;
  // The commit in which an owner appears still shows the state the hook held
  // without one. The hook replaces it before the next render, so that state
  // is never published as this session's error.
  useEffect(() => {
    if (
      !lifetime.current ||
      !ownerAvailable ||
      !proof ||
      !connectionStatus ||
      (ownerlessState && !ownerStateSeen.current && !sshTrust.failed) ||
      (connectionStatus === "disconnected" && holdFinalStatus) ||
      !liveSession ||
      liveSession.connectionId !== session.connectionId ||
      liveSession.ownerDatabaseId !== session.ownerDatabaseId ||
      (liveSession.status === connectionStatus &&
        liveSession.errorMessage === sessionError)
    )
      return;
    try {
      proof.assertCurrent();
    } catch {
      return;
    }
    // A local display patch only: preserve native identity, lifecycle ownership,
    // and session metadata. Background tabs report attachment too. Root browser
    // state owns the app session; child selection and pending login do not.
    dispatchSession({
      type: "UPDATE_SESSION",
      payload: {
        id: session.id,
        status: connectionStatus,
        errorMessage: sessionError,
      },
    });
  }, [
    dispatchSession,
    liveSession,
    session.id,
    session.connectionId,
    session.ownerDatabaseId,
    ownerAvailable,
    proof,
    connectionStatus,
    sessionError,
    ownerlessState,
    sshTrust.failed,
    holdFinalStatus,
  ]);
  useEffect(() => {
    ownerStateSeen.current =
      ownerAvailable &&
      sshTrust.ready &&
      (ownerStateSeen.current ||
        (!ownerlessState && nativeBrowser.state.phase !== "idle"));
  }, [
    ownerAvailable,
    ownerlessState,
    sshTrust.ready,
    nativeBrowser.state.phase,
  ]);
  // A document load error retains its native attempt for back/address/inspection.
  const nativeAttached =
    phase === "attached" ||
    (phase === "error" &&
      rootSnapshot?.phase === "attached" &&
      !!rootSnapshot.loadFailure);
  const { restart, lastRestart } = browser;
  // Older embedded and test contexts carry no persistence state.
  const saveFlushed =
    !context.persistence?.dirty && !context.persistence?.saving;
  const liveAttempt = phase === "starting" || nativeAttached;
  const sourceUpdated =
    applied.initialUrl !== targetUrl ||
    applied.authoritySignature !== authoritySignature;
  const hasSavedSources =
    authoritySignature !== undefined &&
    applied.authoritySignature !== undefined;
  const savedChangePending = sourceUpdated && hasSavedSources;
  const nativeSourceClosed =
    rootSnapshot?.phase === "failed" &&
    rootSnapshot.failureReason === "source-changed";
  const settingsChangeKey = savedChangePending
    ? authoritySignature
    : nativeSourceClosed
      ? rootSnapshot.identity.attemptId
      : undefined;
  const [deferredChange, setDeferredChange] = useState<string>();
  useEffect(() => {
    if (!settingsChangeKey) setDeferredChange(undefined);
  }, [settingsChangeKey]);

  const applySavedChange = () => {
    if (!saveFlushed || !targetUrl || !ownerAvailable) return;
    setApplied({ initialUrl: targetUrl, authoritySignature });
    void restart("source-changed");
  };
  const reconnect = () => {
    if (savedChangePending || nativeSourceClosed) applySavedChange();
    else browser.reconnect();
  };

  useEffect(() => {
    if (!sourceUpdated) return;
    const next = { initialUrl: targetUrl, authoritySignature };
    if (!hasSavedSources) {
      setApplied(next);
      return;
    }
    // Keep the old URL too. Changing it would replace the native attempt
    // independently of the explicit restart.
    if (!saveFlushed || reconnectMode !== "automatic") return;
    setApplied(next);
    // The attempt has to be replaced by one that reads the row just written.
    // A failed or finally closed tab keeps its explicit Retry instead. A
    // restart the hook made by itself in the meantime does not stand in for
    // this one: the shell cannot know which row that replacement read (an
    // earlier edit's, or the old one if a route record changed). While that
    // restart has not created yet, the hook serves both with one replacement.
    // (The tab's own Save and reconnect marks its write as applied; see onSave.)
    if (
      targetUrl &&
      liveAttempt &&
      applied.authoritySignature !== authoritySignature
    )
      void restart("source-changed");
  }, [
    sourceUpdated,
    hasSavedSources,
    reconnectMode,
    applied.authoritySignature,
    targetUrl,
    authoritySignature,
    saveFlushed,
    liveAttempt,
    restart,
  ]);
  // The session row copied the saved host and scheme when its tab opened. It
  // follows them once the tab runs from the edited row, for the tab strip and
  // for every later start.
  const savedHost = savedSource?.hostname;
  const savedScheme = savedSource?.protocol;
  useEffect(() => {
    if (
      !lifetime.current ||
      !ownerAvailable ||
      !proof ||
      savedHost === undefined ||
      savedScheme === undefined ||
      applied.initialUrl !== targetUrl ||
      applied.authoritySignature !== authoritySignature ||
      !liveSession ||
      liveSession.connectionId !== session.connectionId ||
      liveSession.ownerDatabaseId !== session.ownerDatabaseId ||
      (liveSession.hostname === savedHost &&
        liveSession.protocol === savedScheme)
    )
      return;
    try {
      proof.assertCurrent();
    } catch {
      return;
    }
    dispatchSession({
      type: "UPDATE_SESSION",
      payload: { id: session.id, hostname: savedHost, protocol: savedScheme },
    });
  }, [
    dispatchSession,
    liveSession,
    session.id,
    session.connectionId,
    session.ownerDatabaseId,
    ownerAvailable,
    proof,
    savedHost,
    savedScheme,
    applied,
    targetUrl,
    authoritySignature,
  ]);
  // The hook keeps proxy recovery pending through attachment until the real
  // page settles. A later Retry clears a failed restart.
  const restarting = !!browser.state.restart;
  const [restartProgress, setRestartProgress] = useState<{
    serial: number;
    stage: RestartStage;
  } | null>(null);
  const [dismissedRestart, setDismissedRestart] = useState(0);
  const [settingsSave, setSettingsSave] = useState<
    "pending" | "saved" | "failed"
  >("pending");
  // The last in-tab clear failed: its restart says only that it reconnected.
  const [clearFailed, setClearFailed] = useState(false);
  useEffect(() => {
    if (!lastRestart) return;
    const stage =
      restartProgress?.serial === lastRestart.serial
        ? restartProgress.stage
        : null;
    const failed = phase === "error" || phase === "unavailable";
    const next = restarting
      ? "running"
      : stage === "running"
        ? phase === "attached"
          ? "done"
          : failed
            ? "failed"
            : phase === "starting"
              ? "running"
              : null
        : stage === "failed" && !failed
          ? null
          : stage;
    if (next !== stage)
      setRestartProgress(next && { serial: lastRestart.serial, stage: next });
  }, [lastRestart, restarting, phase, restartProgress]);
  const restartStage =
    lastRestart &&
    restartProgress?.serial === lastRestart.serial &&
    dismissedRestart !== lastRestart.serial
      ? restartProgress.stage
      : null;
  // A restart for a save says "saved" only once that save has succeeded. The
  // table is complete for the hook's reasons as compiled; one it gains later
  // still gets the general line here, never a blank or a broken shell.
  const restartNotice =
    lastRestart && restartStage
      ? (RESTART_NOTICES[
          (lastRestart.reason !== "settings-saved" ||
            settingsSave === "saved" ||
            (settingsSave === "pending" && restartStage === "running")) &&
          !(clearFailed && CLEAR_REASONS.has(lastRestart.reason))
            ? lastRestart.reason
            : "requested"
        ] ?? RESTART_NOTICES.requested)[restartStage]
      : null;
  const toastedProxyRecovery = useRef<number | null>(null);
  useEffect(() => {
    if (
      lastRestart?.reason !== "proxy-unreachable" ||
      restartStage !== "done" ||
      restarting ||
      phase !== "attached" ||
      rootSnapshot?.phase !== "attached" ||
      rootSnapshot.documentLoaded !== true ||
      rootSnapshot.loading ||
      rootSnapshot.loadFailure ||
      !/^https?:\/\//i.test(rootSnapshot.displayUrl) ||
      toastedProxyRecovery.current === lastRestart.serial
    )
      return;
    toastedProxyRecovery.current = lastRestart.serial;
    toast.success(RESTART_NOTICES["proxy-unreachable"].done);
  }, [lastRestart, restartStage, restarting, phase, rootSnapshot, toast]);
  // A fresh relay the engine still cannot connect to (-130, nothing accepted)
  // is not this tab's proxy: the engine's network state is stuck for the
  // whole process, and another reconnect cannot help. Only a restart can.
  const proxyStuck =
    lastRestart?.reason === "proxy-unreachable" &&
    restartStage === "failed" &&
    !restarting &&
    rootSnapshot?.loadFailure?.code === -130;
  const toastedProxyFailure = useRef<number | null>(null);
  useEffect(() => {
    if (
      lastRestart?.reason !== "proxy-unreachable" ||
      restartStage !== "failed" ||
      restarting ||
      !["error", "unavailable"].includes(phase) ||
      toastedProxyFailure.current === lastRestart.serial
    )
      return;
    toastedProxyFailure.current = lastRestart.serial;
    // The persistent alert below says what to do; no second message.
    if (!proxyStuck) toast.error(RESTART_NOTICES["proxy-unreachable"].failed);
  }, [lastRestart, restartStage, restarting, phase, toast, proxyStuck]);
  const [repairedMfaFailure, setRepairedMfaFailure] =
    useState<typeof startupFailure>(null);
  const [devtoolsError, setDevtoolsError] = useState(false);
  const bindPopupSource = popupBridge.bind;
  const popupSourceIdentity = rootSnapshot?.identity;
  useLayoutEffect(() => {
    bindPopupSource(popupSourceIdentity ?? null);
  }, [bindPopupSource, popupSourceIdentity]);
  const shellScope = useRef({ proof, connection, isActive, session });
  useLayoutEffect(() => {
    shellScope.current = { proof, connection, isActive, session };
  });
  const assertShellOwner = () => {
    const current = shellScope.current;
    if (
      !lifetime.current ||
      !ownerAvailable ||
      !proof ||
      current.proof !== proof ||
      current.connection !== connection ||
      current.session !== session ||
      !current.isActive
    )
      throw new Error("Browser owner changed.");
    proof.assertCurrent();
  };
  const connectionHealth = useOriginConnectionHealth({
    connection,
    connections: context.state.connections,
    state: browser.state,
    enabled: isActive && ownerAvailable,
    assertOwner: assertShellOwner,
  });
  const appearanceStatus = useNativeBrowserAppearance(
    rootSnapshot?.identity ?? null,
    // Native prepaint darkness remains active while loading. Request the
    // extension receipt for the settled document, not its retiring predecessor.
    ownerAvailable && phase === "attached" && !rootSnapshot?.loading,
    () => {
      // Theme updates may reach inactive views, but confer no input authority.
      const current = shellScope.current;
      if (
        !lifetime.current ||
        !ownerAvailable ||
        !proof ||
        current.proof !== proof ||
        current.connection !== connection ||
        current.session !== session
      )
        throw new Error("Browser owner changed.");
      proof.assertCurrent();
    },
  );
  const popups = useOriginBrowserPopups({
    sourceIdentity: rootSnapshot?.identity ?? null,
    enabled: ownerAvailable && nativeAttached,
    assertOwner: () => {
      if (!lifetime.current || !ownerAvailable || !proof)
        throw new Error("Browser owner changed.");
      proof.assertCurrent();
    },
    transport: popupBridge.popupTransport,
    onActivate: (reference) =>
      rootSnapshot
        ? popupBridge.activate(rootSnapshot.identity, reference)
        : undefined,
  });
  const selectedPopupId = samePopupSource(
    popupBridge.selection?.sourceIdentity,
    rootSnapshot?.identity,
  )
    ? popupBridge.selection!.viewId
    : null;
  const selectedPopup = popups.tabs.find(
    (tab) => tab.viewId === selectedPopupId,
  );
  useEffect(() => {
    if (
      !rootSnapshot ||
      !selectedPopupId ||
      popupBridge.pending ||
      (selectedPopup &&
        selectedPopup.phase === "adopted" &&
        !selectedPopup.closing)
    )
      return;
    // A native window.close/removal can win while its selection ACK is queued.
    // Repair the bridge target even when the tab hook never committed that ACK.
    void popupBridge.activate(rootSnapshot.identity, null).catch(() => {});
  }, [rootSnapshot, selectedPopupId, selectedPopup, popupBridge]);
  // Never present the hidden root's address or history as child state.
  const snapshot = selectedPopupId ? selectedPopup?.snapshot : rootSnapshot;
  // A selected child owns its failure screen; the hidden root's load error is
  // not a child failure. Commands still use the bridge's selected-view authority.
  const viewportState: typeof browser.state =
    selectedPopupId && nativeAttached
      ? {
          ...browser.state,
          snapshot: snapshot ?? null,
          phase:
            snapshot?.loadFailure || snapshot?.phase === "failed"
              ? "error"
              : (snapshot?.phase ?? "starting"),
          error: snapshot?.loadFailure
            ? originBrowserLoadError(snapshot.loadFailure)
            : snapshot?.phase === "failed"
              ? originBrowserSessionError(snapshot.failureReason)
              : null,
          startupFailure: null,
        }
      : browser.state;
  const loading =
    ownerAvailable &&
    (phase === "starting" ||
      (phase === "attached" &&
        snapshot?.phase === "attached" &&
        snapshot.loading));
  const downloads = useOriginSelectedDownloads(
    rootSnapshot?.identity ?? null,
    selectedPopupId,
    ownerAvailable && isActive && nativeAttached && !popupBridge.pending,
    assertShellOwner,
  );
  const extensionReceipt = useNativeBrowserExtensionReceipt(
    snapshot?.identity ?? null,
    ownerAvailable && !isTemporary && isActive && phase === "attached",
    assertShellOwner,
  );
  const extensions = useNativeBrowserExtensions({
    connection: isTemporary ? undefined : connection,
    ownerDatabaseId: isTemporary ? undefined : session.ownerDatabaseId,
    identity: snapshot?.identity ?? null,
    receipt: extensionReceipt,
    webBrowserSettings: settings.webBrowser,
    websiteDarkModeSettings: settings.websiteDarkMode,
    settingsReady: settingsReady !== false,
    blocked: !ownerAvailable || !isActive || phase !== "attached",
    updateConnection: async (replacement) => {
      assertShellOwner();
      const scope = context.databaseAvailability;
      if (
        isTemporary ||
        !connection ||
        replacement.id !== connection.id ||
        scope?.status !== "ready" ||
        context
          .getCurrentConnections?.({
            databaseId: session.ownerDatabaseId!,
            generation: scope.generation,
          })
          ?.find((row) => row.id === connection.id) !== connection
      ) {
        throw new Error(
          "The saved website changed. Review its settings before saving.",
        );
      }
      await context.dispatchAndFlush({
        type: "UPDATE_CONNECTION",
        payload: replacement,
      });
    },
  });
  // Only native knows the current address after redirects. The older-native
  // diagnostic fallback is display-only; never reconstruct from initialUrl.
  const reportedAddress = ownerAvailable
    ? (snapshot?.currentUrl ?? snapshot?.displayUrl ?? "")
    : "";
  const [address, setAddress] = useState<{
    identity: string;
    value: string;
  } | null>(null);
  const identity = `${rootSnapshot?.identity.attemptId ?? ""}:${selectedPopupId ?? "root"}`;
  const addressValue =
    ownerAvailable && address?.identity === identity
      ? address.value
      : reportedAddress;
  const attached =
    nativeAttached &&
    ownerAvailable &&
    isActive &&
    !dialogOpen &&
    !popupBridge.pending &&
    (!selectedPopupId || selectedPopup?.phase === "adopted");
  const loginActivity = useNativeLoginActivity(
    useMemo(() => [session.id], [session.id]),
  )[session.id];
  const { t } = useTranslation();
  // In place: native re-runs the login on the current page, never a reload.
  const autoLoginRetry = useOriginAutoLoginRetry({
    connection: isTemporary ? undefined : connection,
    activity:
      loginActivity && loginActivity.connectionId === connection?.id
        ? loginActivity
        : undefined,
    identity: rootSnapshot?.identity ?? null,
    attached:
      phase === "attached" &&
      ownerAvailable &&
      !restarting &&
      rootSnapshot?.phase === "attached" &&
      !rootSnapshot.loading &&
      !rootSnapshot.loadFailure,
    onOutcome: (step, outcome) => {
      const { type, message } = autoLoginRetryMessage(t, step, outcome);
      toast[type](message);
    },
  });
  // Saved sign-in cookies (encrypted, restored on every start) and the page
  // cache belong to the saved connection, not to the attempt. Native refuses
  // to clear them while an attempt of the connection is live, so the hook
  // closes this one first, the data is cleared in between, and the
  // replacement starts without it. A clear that fails never stops the
  // replacement: the tab always comes back, and a toast says what was kept.
  const clearAndRestart = async (kind: OriginBrowserClearKind) => {
    assertShellOwner();
    const scope = CLEAR_SCOPES[kind];
    const connectionId = isTemporary ? undefined : connection?.id;
    let outcome: OriginBrowserDataOutcome<ClearConnectionDataResult> | null =
      null;
    setClearFailed(false);
    const replaced = await browser.restart(scope.reason, {
      beforeCreate: connectionId
        ? async () => {
            try {
              outcome = await clearConnectionData({
                connectionId,
                cookies: scope.cookies,
                cache: scope.cache,
              });
            } catch {
              outcome = { ok: false, error: "failed" };
            }
            if (!outcome.ok && lifetime.current) setClearFailed(true);
          }
        : undefined,
    });
    const settled =
      outcome as OriginBrowserDataOutcome<ClearConnectionDataResult> | null;
    if (settled && lifetime.current) {
      if (!settled.ok) toast.error(clearFailureMessage(t, settled.error));
      else if (settled.value.cachePendingRestart)
        toast.info(
          t(
            "originBrowser.clearData.cachePendingRestart",
            "Part of this connection's page cache is still in use. It is removed when the browser engine restarts.",
          ),
        );
    }
    if (!replaced) throw new Error("Browser restart was not confirmed.");
  };
  const selectedViewAvailable =
    ownerAvailable &&
    isActive &&
    settingsReady !== false &&
    nativeAttached &&
    !popupBridge.pending &&
    (!selectedPopupId ||
      (selectedPopup?.phase === "adopted" && !selectedPopup.closing));
  const pageMenu = useOriginPageMenu({
    identity: rootSnapshot?.identity ?? null,
    viewId: selectedPopupId,
    enabled: selectedViewAvailable,
    interactive: attached,
    assertOwner: assertShellOwner,
    runInteractive: popupBridge.runInteractive,
  });
  const findFeedback = useOriginFindResults({
    identity: rootSnapshot?.identity ?? null,
    viewId: selectedPopupId,
    enabled: selectedViewAvailable,
    documentKey: JSON.stringify([
      snapshot?.currentUrl ?? snapshot?.displayUrl,
      snapshot?.loading,
    ]),
    assertOwner: assertShellOwner,
  });
  // Opening/closing transient menus must not stop an active recording.
  const recording = useNativeBrowserRecording({
    identity: rootSnapshot?.identity ?? null,
    viewId: selectedPopupId,
    enabled: selectedViewAvailable,
    assertOwner: assertShellOwner,
  });
  // Explicit click only. Saving the exact origin changes the connection's
  // authority signature, so the page restarts from the saved row by itself
  // (see the "source-changed" restart above) and reads the new allow-list.
  const allowTypingOrigin = async (origin: string) => {
    assertShellOwner();
    const scope = context.databaseAvailability;
    const current =
      canEdit && connection && scope?.status === "ready"
        ? context
            .getCurrentConnections?.({
              databaseId: session.ownerDatabaseId!,
              generation: scope.generation,
            })
            ?.find((row) => row.id === connection.id)
        : undefined;
    if (!connection) throw new Error("The saved website changed.");
    await saveHttpTypingOrigin({
      connection,
      current,
      origin,
      write: (updated) =>
        context.dispatchAndFlush({
          type: "UPDATE_CONNECTION",
          payload: updated,
        }),
    });
    toast.success(
      `Allowed ${origin} for typing on this connection. The page is reloading; choose Type again once it has loaded.`,
    );
  };
  const notices = useOriginBrowserNotices({
    allowTypingOrigin: canEdit ? allowTypingOrigin : undefined,
    identity: snapshot?.identity ?? null,
    enabled:
      ownerAvailable &&
      isActive &&
      settingsReady !== false &&
      phase === "attached",
    canReload: attached,
    assertOwner: assertShellOwner,
    reload: browser.reload,
    stop: browser.stop,
    canStop: attached,
    loading,
  });
  const automation = useOriginWebsiteAutomation({
    connection: isTemporary ? undefined : connection,
    ownerDatabaseId: isTemporary ? undefined : session.ownerDatabaseId,
    settings,
    settingsReady: settingsReady !== false,
    scopeKey: proof
      ? JSON.stringify([
          session.ownerDatabaseId,
          session.id,
          proof.sourceSessionId,
          proof.expectedSecurityRevision,
        ])
      : "",
    // Our own confirmation/value dialogs hide the native child but must not
    // invalidate their reviewed document. Other browser tools suspend work.
    blocked:
      !!selectedPopupId ||
      popupBridge.pending ||
      isTemporary ||
      !ownerAvailable ||
      !isActive ||
      phase !== "attached" ||
      !!snapshot?.loading ||
      editing ||
      moreOpen ||
      bookmarksOpen ||
      credentialsOpen ||
      healthOpen ||
      recordingOpen ||
      mailboxOpen,
    identity: snapshot?.identity ?? null,
    documentReady: snapshot?.documentLoaded === true && !snapshot?.loadFailure,
    navigationKey: JSON.stringify([
      snapshot?.loading,
      snapshot?.currentUrl ?? snapshot?.displayUrl,
    ]),
    assertOwner: assertShellOwner,
    updateConnection: async (replacement) => {
      assertShellOwner();
      if (isTemporary)
        throw new Error(
          "Save a connection before changing website automation settings.",
        );
      const scope = context.databaseAvailability;
      if (
        !scope ||
        scope.status !== "ready" ||
        !connection ||
        replacement.id !== connection.id
      )
        throw new Error("The saved website owner changed.");
      const saved = context
        .getCurrentConnections?.({
          databaseId: session.ownerDatabaseId!,
          generation: scope.generation,
        })
        ?.find((row) => row.id === connection.id);
      // Preserve concurrent bookmark/editor changes rather than saving a stale
      // whole connection merely to change an automation favorite or permission.
      if (saved !== connection)
        throw new Error(
          "The saved website changed. Review its current settings before saving.",
        );
      try {
        await context.dispatchAndFlush({
          type: "UPDATE_CONNECTION",
          payload: replacement,
        });
        proof!.assertCurrent();
      } catch {
        throw new Error(
          "Website automation settings could not be confirmed saved.",
        );
      }
    },
  });
  // Older native payloads only have a redacted display URL. It is not a safe
  // navigation target until edited; never resubmit a stripped login URL.
  const canNavigateAddress =
    attached &&
    !!addressValue.trim() &&
    (address?.identity === identity || snapshot?.currentUrl !== undefined);
  const [navigationError, setNavigationError] = useState(false);
  const nativeNavigationError =
    "navigationError" in browser.state &&
    typeof browser.state.navigationError === "string"
      ? browser.state.navigationError
      : null;
  const [recoveryError, setRecoveryError] = useState(false);
  const recoveryAllowed = isActive && !dialogOpen && settingsReady !== false;
  const recoveryScope = useRef({
    session,
    connection,
    proof,
    viewportState,
    recoveryAllowed,
  });
  useLayoutEffect(() => {
    recoveryScope.current = {
      session,
      connection,
      proof,
      viewportState,
      recoveryAllowed,
    };
  });
  const temporarySource =
    !session.ownerDatabaseId &&
    !!getQuickConnectConnection(session.connectionId);
  const recover = (action: BrowserRecoveryAction) => {
    const assertCurrent = () => {
      const current = recoveryScope.current;
      if (
        !lifetime.current ||
        !recoveryAllowed ||
        !current.recoveryAllowed ||
        current.session !== session ||
        current.connection !== connection ||
        current.proof !== proof ||
        current.viewportState !== viewportState
      )
        throw new Error("Browser recovery request expired.");
    };
    try {
      assertCurrent();
      setRecoveryError(false);
      if (action === "browser-settings") {
        if (!onOpenSettings)
          throw new Error("Settings navigation unavailable.");
        hide();
        onOpenSettings("webBrowser");
        return;
      }
      if (action === "database" || !ownerAvailable) {
        const accepted = requestOriginBrowserRecovery(
          {
            action: temporarySource ? "quick-connect" : "database",
            sessionId: session.id,
            connectionId: session.connectionId,
            ownerDatabaseId: session.ownerDatabaseId,
          },
          assertCurrent,
        );
        if (!accepted) throw new Error("Recovery navigation unavailable.");
        return;
      }
      assertShellOwner();
      if (isTemporary) {
        if (action === "connection" && attached) {
          addressRef.current?.focus();
          addressRef.current?.select();
          return;
        }
        if (
          [
            "permissions",
            "browser-session",
            "legacy-proxy",
            "network",
          ].includes(action)
        ) {
          if (!onOpenSettings)
            throw new Error("Settings navigation unavailable.");
          hide();
          onOpenSettings(action === "network" ? "proxy" : "webBrowser");
          return;
        }
      } else {
        const scope = context.databaseAvailability;
        captureSessionDatabaseAccess(session)();
        const rows =
          scope?.status === "ready" &&
          scope.databaseId === session.ownerDatabaseId
            ? context
                .getCurrentConnections?.({
                  databaseId: session.ownerDatabaseId!,
                  generation: scope.generation,
                })
                .filter((row) => row.id === session.connectionId)
            : undefined;
        if (!canEdit || rows?.length !== 1 || rows[0] !== connection)
          throw new Error("The saved connection changed.");
        if (action === "permissions") {
          hide();
          setSettingsTab("Permissions");
          setEditing(true);
          return;
        }
      }
      if (action === "permissions") return;
      const accepted = requestOriginBrowserRecovery(
        {
          action: isTemporary ? "quick-connect" : action,
          ...(action === "typing-settings" &&
          httpTypingOrigin(snapshot?.currentUrl ?? snapshot?.displayUrl)
            ? {
                typingOrigin: httpTypingOrigin(
                  snapshot?.currentUrl ?? snapshot?.displayUrl,
                )!,
              }
            : {}),
          sessionId: session.id,
          connectionId: session.connectionId,
          ownerDatabaseId: session.ownerDatabaseId,
        },
        () => {
          assertCurrent();
          assertShellOwner();
        },
      );
      if (!accepted) throw new Error("Recovery navigation unavailable.");
    } catch {
      if (lifetime.current) setRecoveryError(true);
    }
  };
  const recoveryActions = (actions: readonly BrowserRecoveryAction[]) => (
    <OriginBrowserRecoveryActions
      actions={actions}
      onRecover={recover}
      allowed={recoveryAllowed}
      temporary={isTemporary || temporarySource}
    />
  );
  const failureActions = getOriginBrowserFailureDetails(viewportState).map(
    (detail) => detail.action,
  );
  // A native permission rejection may involve shared and per-connection rules.
  if (
    failureActions.includes("permissions") &&
    !failureActions.includes("browser-settings")
  )
    failureActions.push("browser-settings");
  if (viewportState.startupFailure?.code === "permissions-invalid")
    failureActions.push("legacy-proxy");
  if (!failureActions.length) failureActions.push("browser-settings");
  const navigateTo = useCallback(
    (value: string) => {
      if (!attached) return;
      const attempt = identity;
      // A typed URL is passed only to native navigation, never a legacy mediator.
      void nativeNavigate(value).then((accepted) => {
        if (latestAttempt.current !== attempt) return;
        setNavigationError(!accepted);
        if (accepted) setAddress(null);
      });
    },
    [attached, identity, nativeNavigate],
  );
  const navigate = (event: React.FormEvent) => {
    event.preventDefault();
    if (canNavigateAddress) navigateTo(addressValue.trim());
  };
  const mailboxApplication = isTemporary
    ? undefined
    : connection?.httpApplication;
  const mailboxFields = exchangeMailboxFields(mailboxApplication?.id);
  const mailboxPage = snapshot?.currentUrl ?? snapshot?.displayUrl ?? "";
  const canChooseExchangeMailbox = Boolean(
    mailboxFields &&
    mailboxApplication &&
    !mailboxApplication.invalid &&
    selectedViewAvailable &&
    !selectedPopupId &&
    !snapshot?.loading &&
    snapshot?.documentLoaded &&
    !snapshot.loadFailure &&
    isExchangeMailboxPage(mailboxApplication.id, initialUrl, mailboxPage),
  );
  const readyMailboxPage = useRef<{
    page: string;
    startPage: string;
    authoritySignature: typeof source.authoritySignature;
    assertOwner: () => void;
  } | null>(null);
  useLayoutEffect(() => {
    readyMailboxPage.current = canChooseExchangeMailbox
      ? {
          page: mailboxPage,
          startPage: initialUrl,
          authoritySignature: source.authoritySignature,
          assertOwner: assertShellOwner,
        }
      : null;
  });
  const assertMailboxPage = () => {
    const current = readyMailboxPage.current;
    if (
      !current ||
      current.page !== mailboxPage ||
      current.startPage !== initialUrl ||
      current.authoritySignature !== source.authoritySignature
    ) {
      throw new Error("The mailbox page changed.");
    }
    current.assertOwner();
  };
  const rememberExchangeMailbox = async (mailbox: ExchangeMailbox) => {
    assertShellOwner();
    const scope = context.databaseAvailability;
    if (!canEdit || scope?.status !== "ready") throw new Error();
    const current = context
      .getCurrentConnections?.({
        databaseId: ownerDatabaseId,
        generation: scope.generation,
      })
      ?.find((row) => row.id === session.connectionId);
    const application = current?.httpApplication;
    if (
      !current ||
      !application ||
      !mailboxFields ||
      application.id !== mailboxApplication?.id ||
      nativeBrowserAuthoritySignature(current) !== source.authoritySignature
    ) {
      throw new Error();
    }
    const entries = normalizeExchangeMailboxes(application[mailboxFields.list]);
    if (!entries) throw new Error();
    const existing = entries.findIndex(
      (entry) => entry.address.toLowerCase() === mailbox.address.toLowerCase(),
    );
    if (existing < 0) entries.push(mailbox);
    else entries[existing] = mailbox;
    const mailboxes = normalizeExchangeMailboxes(entries);
    if (!mailboxes) throw new Error();
    await context.dispatchAndFlush({
      type: "UPDATE_CONNECTION",
      payload: {
        ...current,
        httpApplication: { ...application, [mailboxFields.list]: mailboxes },
      },
    });
    assertMailboxPage();
  };
  const latestAttempt = useRef(identity);
  const [toolbarNavigation, setToolbarNavigation] = useState<{
    attempt: string;
    url: string;
    assertCurrent: () => void;
  } | null>(null);
  useEffect(() => {
    if (!toolbarNavigation) return;
    if (
      !ownerAvailable ||
      !isActive ||
      toolbarNavigation.attempt !== identity
    ) {
      setToolbarNavigation(null);
      return;
    }
    if (!attached) return;
    setToolbarNavigation(null);
    try {
      toolbarNavigation.assertCurrent();
      navigateTo(toolbarNavigation.url);
    } catch {
      setNavigationError(true);
    }
  }, [
    toolbarNavigation,
    ownerAvailable,
    isActive,
    identity,
    attached,
    navigateTo,
  ]);
  useLayoutEffect(() => {
    latestAttempt.current = identity;
    setAddress(null);
    setNavigationError(false);
    setDevtoolsError(false);
  }, [identity, reportedAddress]);

  const saveBrowserSettings = async (
    changes: NativeBrowserSettingsChanges,
    reconnect: boolean,
  ) => {
    assertShellOwner();
    if (!connection || !canEdit) throw new Error();
    const editableSettings = (row: Connection) =>
      JSON.stringify({
        browserSession: row.browserSession,
        httpProxyPolicy: row.httpProxyPolicy,
        websiteDomainPermissions: row.websiteDomainPermissions,
      });
    const lease = captureSessionDatabaseAccess(session);
    const settingsAtStart = JSON.stringify(settings.webBrowser);
    const assertAccess = () => {
      lease();
      if (
        !lifetime.current ||
        JSON.stringify(currentSettings.current) !== settingsAtStart
      )
        throw new Error();
    };
    const scope = context.databaseAvailability!;
    const currentRow = () =>
      context
        .getCurrentConnections?.({
          databaseId: session.ownerDatabaseId!,
          generation: scope.generation,
        })
        ?.find((row) => row.id === connection!.id);
    const saved = currentRow();
    if (!saved || editableSettings(saved) !== editableSettings(connection))
      throw new Error();
    // Runs only once the open page is confirmed closed.
    const persist = async () => {
      assertAccess();
      const savedAfterClose = currentRow();
      if (
        !savedAfterClose ||
        editableSettings(savedAfterClose) !== editableSettings(saved)
      )
        throw new Error();
      await context.dispatchAndFlush({
        type: "UPDATE_CONNECTION",
        payload: {
          ...savedAfterClose,
          ...changes,
        },
      });
      // The attempt created next reads this row: it is not a change
      // that a second, automatic reconnect has to follow.
      const written = currentRow();
      if (
        !written ||
        editableSettings(written) !==
          editableSettings({ ...savedAfterClose, ...changes })
      )
        throw new Error();
      if (written && lifetime.current)
        setApplied((current) => ({
          ...current,
          authoritySignature: nativeBrowserAuthoritySignature(written),
        }));
      assertAccess();
      lease();
    };
    if (!reconnect) {
      setFinishing(true);
      try {
        await browser.close(true);
      } catch (failure) {
        // The page is still open, so the tab does not end.
        if (lifetime.current) setFinishing(false);
        throw failure;
      }
      try {
        await persist();
      } catch {
        throw new NativeBrowserSettingsSaveAfterCloseError();
      }
      if (!lifetime.current) return;
      setEditing(false);
      setFinishing(false);
      return;
    }
    let persisted = false;
    let replaced: boolean;
    setSettingsSave("pending");
    try {
      // Close, save, create: the tab never reads as ended in between.
      replaced = await browser.restart("settings-saved", {
        beforeCreate: async () => {
          try {
            await persist();
          } catch (failure) {
            if (lifetime.current) setSettingsSave("failed");
            throw failure;
          }
          persisted = true;
          if (lifetime.current) setSettingsSave("saved");
        },
      });
    } catch {
      // The hook replaces the tab even though the save then failed.
      throw new NativeBrowserSettingsSaveAfterCloseError();
    }
    // Refused, or the open page could not be confirmed closed.
    if (!replaced && !persisted) throw new Error();
    if (!lifetime.current) return;
    setEditing(false);
    // Released only now: a page closed by an earlier, failed "Save for
    // next connection" must not end the tab while it is replaced.
    setFinishing(false);
  };

  const displayState = useMemo(
    () => ({
      title: rootSnapshot?.title ?? "",
      url: rootSnapshot?.currentUrl ?? rootSnapshot?.displayUrl ?? "",
      loading: rootSnapshot?.loading === true,
      canGoBack: rootSnapshot?.canGoBack === true,
      canGoForward: rootSnapshot?.canGoForward === true,
      phase,
    }),
    [rootSnapshot, phase],
  );
  useNativeBrowserDisplayHost({
    sessionId: session.id,
    identity: rootSnapshot?.identity ?? null,
    attached: phase === "attached" && nativeAttached,
    // Prompts and failures render only in this window's shell.
    needsOwnerWindow:
      awaitingConfirmation !== null ||
      phase === "error" ||
      phase === "unavailable",
    state: displayState,
    actions: {
      navigate: (url) => browser.navigate(url),
      back: () => browser.back(),
      forward: () => browser.forward(),
      reload: () => browser.reload(),
      stop: () => browser.stop(),
    },
    restoreSession: () => {
      // The page's owner never moved; only the tab returns to this window.
      dispatchSession({
        type: "UPDATE_SESSION",
        payload: {
          id: session.id,
          layout: {
            x: session.layout?.x ?? 0,
            y: session.layout?.y ?? 0,
            width: session.layout?.width ?? 100,
            height: session.layout?.height ?? 100,
            zIndex: session.layout?.zIndex ?? 1,
            isDetached: false,
            windowId: undefined,
          },
        },
      });
      try {
        localStorage.removeItem(`detached-session-${session.id}`);
      } catch {
        // Display-only metadata; nothing depends on its removal.
      }
    },
    notify: (message) => toast.warning(message),
  });
  const mcpReviewScope = JSON.stringify([
    session.id,
    identity,
    snapshot?.currentUrl ?? snapshot?.displayUrl,
    initialUrl,
  ]);

  return (
    <div
      className="flex flex-col flex-1 min-h-0 min-w-0 bg-[var(--color-background)] text-[var(--color-text)]"
      data-browser-engine="real-origin"
      onKeyDown={(event) => {
        if (
          attached &&
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "l"
        ) {
          event.preventDefault();
          event.stopPropagation();
          addressRef.current?.focus();
          addressRef.current?.select();
        }
      }}
    >
      <form
        onSubmit={navigate}
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--color-border)] bg-[var(--color-surface)] p-2"
        aria-label="Native browser navigation"
      >
        <button
          type="button"
          aria-label="Back"
          data-tooltip="Back"
          className="sor-btn sor-icon-btn-sm shrink-0"
          disabled={!attached || !snapshot?.canGoBack}
          onClick={() => void browser.back()}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <OriginHistoryMenu
          key={`back-history:${identity}:${ownerAvailable}`}
          direction="back"
          controller={pageMenu}
          canOpen={attached && !!snapshot?.canGoBack}
          eligible={selectedViewAvailable}
          assertOwner={assertShellOwner}
          onOverlayChange={setMoreOpen}
        />
        <button
          type="button"
          aria-label="Forward"
          data-tooltip="Forward"
          className="sor-btn sor-icon-btn-sm shrink-0"
          disabled={!attached || !snapshot?.canGoForward}
          onClick={() => void browser.forward()}
        >
          <ArrowRight size={16} aria-hidden="true" />
        </button>
        <OriginHistoryMenu
          key={`forward-history:${identity}:${ownerAvailable}`}
          direction="forward"
          controller={pageMenu}
          canOpen={attached && !!snapshot?.canGoForward}
          eligible={selectedViewAvailable}
          assertOwner={assertShellOwner}
          onOverlayChange={setMoreOpen}
        />
        <button
          type="button"
          aria-label={snapshot?.loading ? "Stop" : "Reload"}
          data-tooltip={snapshot?.loading ? "Stop" : "Reload"}
          className="sor-btn sor-icon-btn-sm shrink-0"
          disabled={!attached}
          onClick={() =>
            void (snapshot?.loading ? browser.stop() : browser.reload())
          }
        >
          {snapshot?.loading ? (
            <Square size={16} aria-hidden="true" />
          ) : (
            <RotateCcw size={16} aria-hidden="true" />
          )}
        </button>
        <TextInput
          ref={addressRef}
          variant="form-sm"
          className="min-w-0 flex-[1_1_12rem] disabled:cursor-not-allowed disabled:opacity-50"
          aria-label="Website address"
          aria-description={
            snapshot?.currentUrl !== undefined
              ? "Current website address reported by the native browser. URLs may contain sensitive query or fragment values."
              : "This native version reports a redacted address. Edit this field to navigate to a new URL."
          }
          placeholder="Waiting for native website address"
          value={addressValue}
          onChange={(value) => setAddress({ identity, value })}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setAddress(null);
            }
          }}
          disabled={!attached}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="submit"
          disabled={!canNavigateAddress}
          aria-label="Go"
          data-tooltip="Go"
          className="sor-btn sor-icon-btn-sm shrink-0"
        >
          <ArrowRight size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Connection start page"
          data-tooltip="Connection start page"
          className="sor-btn sor-icon-btn-sm shrink-0"
          disabled={!attached || !initialUrl}
          onClick={() => navigateTo(initialUrl)}
        >
          <House size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Reconnect"
          data-tooltip="Reconnect"
          className="sor-btn sor-icon-btn-sm shrink-0"
          disabled={
            !ownerAvailable || phase === "starting" || phase === "closing"
          }
          onClick={reconnect}
        >
          <RotateCw size={16} aria-hidden="true" />
        </button>
        {connection && !isTemporary && (
          <NativeBrowserSettingsControls
            session={session}
            connection={connection}
            config={globalBrowserConfig}
            owner={`settings:${session.id}:${ownerDatabaseId}`}
            visible={isActive && ownerAvailable}
            available={
              canEdit &&
              ownerAvailable &&
              settingsReady !== false &&
              !overlayOpen
            }
            open={permissionsOpen}
            initialTab={settingsTab}
            onOpenChange={(open) => {
              if (!open) setSettingsTab("General");
              setEditing(open);
            }}
            onSave={saveBrowserSettings}
          />
        )}
        <NativeBrowserDownloads
          controller={downloads}
          allowed={browserConfig.allowDownloads}
          onOpenSettings={() => onOpenSettings?.("webBrowser")}
        />
        <OriginConnectionHealthControl
          health={connectionHealth}
          eligible={isActive && ownerAvailable}
          scope={`health:${session.id}:${ownerDatabaseId}:${rootSnapshot?.identity.attemptId ?? "starting"}`}
          assertOwner={assertShellOwner}
          onOverlayChange={setHealthOpen}
        />
        {browserConfig.showSecurityInfo && (
          <OriginBrowserSecurityControl
            snapshot={snapshot ?? null}
            viewId={selectedPopupId}
            eligible={isActive && ownerAvailable}
            scope={`security:${session.id}:${ownerDatabaseId}`}
            assertOwner={assertShellOwner}
            onOverlayChange={setSecurityOpen}
            onOpenTrustCenter={() => onOpenSettings?.("trust")}
          />
        )}
        {!isTemporary && connection && (
          <OriginCredentialControls
            key={`credentials:${identity}:${session.id}:${session.ownerDatabaseId}`}
            session={session}
            connection={connection}
            eligible={selectedViewAvailable}
            canOpen={attached}
            assertOwner={assertShellOwner}
            onOverlayChange={setCredentialsOpen}
            typingOptions={{
              identity: rootSnapshot?.identity ?? null,
              viewId: selectedPopupId,
              enabled: selectedViewAvailable && !snapshot?.loading,
              interactive: attached,
              documentUrl: snapshot?.currentUrl ?? snapshot?.displayUrl,
              onOriginNotAllowed: notices.offerTypingOrigin,
              documentKey: JSON.stringify([
                identity,
                snapshot?.currentUrl ?? snapshot?.displayUrl,
                snapshot?.loading,
              ]),
              runInteractive: popupBridge.runInteractive,
            }}
            autoLoginRetry={autoLoginRetry}
            onOpenTypingSettings={() => recover("typing-settings")}
          />
        )}
        <OriginToolbarPopover
          key={`recording:${identity}:${session.id}`}
          label="Recording"
          icon={
            <>
              <Video size={16} aria-hidden="true" />
              {(recording.video.phase === "recording" ||
                recording.har.phase === "recording") && (
                <span
                  className="absolute right-0 top-0 h-2 w-2 rounded-full bg-error"
                  aria-label="Recording active"
                />
              )}
            </>
          }
          eligible={selectedViewAvailable}
          canOpen={attached}
          scope={identity}
          assertOwner={assertShellOwner}
          onOverlayChange={setRecordingOpen}
        >
          {({ anchorRef, panelRef, onClose }) => (
            <PopoverSurface
              isOpen
              anchorRef={anchorRef}
              onClose={onClose}
              align="end"
              offset={4}
            >
              <section
                ref={panelRef}
                aria-label="Recording"
                className="sor-popover-panel w-96 max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto text-[var(--color-text)]"
              >
                <header className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] p-3">
                  <h2 className="text-sm font-semibold">Recording</h2>
                  <button
                    type="button"
                    className="sor-icon-btn-sm"
                    aria-label="Close Recording"
                    onClick={onClose}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </header>
                <div className="p-3">
                  <NativeBrowserRecordingControls controller={recording} />
                </div>
              </section>
            </PopoverSurface>
          )}
        </OriginToolbarPopover>
        <button
          type="button"
          aria-label="Open page DevTools"
          data-tooltip="Open page DevTools"
          className="sor-btn sor-icon-btn-sm shrink-0"
          disabled={!attached}
          onClick={() => {
            const attempt = latestAttempt.current;
            setDevtoolsError(false);
            void browser.openDevTools().then((accepted) => {
              if (latestAttempt.current === attempt && lifetime.current)
                setDevtoolsError(!accepted);
            });
          }}
        >
          <Code2 size={16} aria-hidden="true" />
        </button>
        <OriginBookmarkButton
          key={`bookmark-page:${identity}:${ownerAvailable}`}
          session={session}
          bookmarks={connection?.httpBookmarks}
          initialUrl={initialUrl}
          currentUrl={snapshot?.currentUrl}
          currentTitle={snapshot?.title}
          temporary={isTemporary}
          eligible={
            ownerAvailable &&
            isActive &&
            phase === "attached" &&
            !popupBridge.pending &&
            settingsReady !== false
          }
          canOpen={attached}
          assertOwner={assertShellOwner}
          hideNative={hide}
          onOverlayChange={setBookmarksOpen}
        />
        <NativeBrowserExtensionControls
          controller={extensions}
          appearanceStatus={appearanceStatus}
          visible={isActive && ownerAvailable}
        />
        <OriginPageZoom
          key={`zoom:${identity}:${ownerAvailable}`}
          controller={browser}
          enabled={attached && !browserConfigInvalid}
          defaultZoom={browserConfig.defaultZoomPercent}
        />
        {mailboxFields && mailboxApplication && (
          <OriginExchangeMailbox
            key={identity}
            ask={mailboxApplication[mailboxFields.ask] === true}
            rememberByDefault={
              mailboxApplication.exchangeRememberMailbox === true
            }
            stayLabel={
              mailboxApplication.id === "exchange-ecp"
                ? "Stay in ECP"
                : "Stay in current mailbox"
            }
            ready={canChooseExchangeMailbox}
            canOpen={attached}
            page={mailboxPage}
            mailboxes={orderExchangeMailboxes(
              normalizeExchangeMailboxes(
                mailboxApplication[mailboxFields.list],
              ) ?? [],
              normalizeExchangeMailboxOrder(
                mailboxApplication.exchangeMailboxOrder,
              ),
            )}
            onRemember={canEdit ? rememberExchangeMailbox : undefined}
            assertOwner={assertShellOwner}
            onOverlayChange={setMailboxOpen}
            onOpen={(address) => {
              assertMailboxPage();
              setToolbarNavigation({
                attempt: identity,
                url: resolveExchangeOwaInitialUrl(initialUrl, address),
                assertCurrent: assertMailboxPage,
              });
            }}
          />
        )}
        <OriginMoreMenu
          key={`more:${identity}:${ownerAvailable}`}
          currentUrl={snapshot?.currentUrl}
          eligible={selectedViewAvailable}
          canOpen={attached}
          assertOwner={assertShellOwner}
          hideNative={hide}
          onOverlayChange={setMoreOpen}
          onClear={clearAndRestart}
          session={session}
          connection={isTemporary ? undefined : connection}
          pageMenu={pageMenu}
          recording={recording}
        />
      </form>
      <OriginPopupTabs
        popups={popups}
        parentTitle={rootSnapshot?.title || "Website"}
        parentFaviconUrl={rootSnapshot?.faviconUrl}
        parentLoading={
          ownerAvailable &&
          (phase === "starting" ||
            (phase === "attached" &&
              rootSnapshot?.phase === "attached" &&
              !rootSnapshot.loadFailure &&
              rootSnapshot.loading))
        }
      />
      {!isTemporary &&
        ownerAvailable &&
        browserConfig.showBookmarksBar &&
        connection && (
          <OriginBookmarkBar
            key={`bookmarks:${identity}:${session.id}:${session.ownerDatabaseId}:${isActive}`}
            session={session}
            bookmarks={connection.httpBookmarks}
            initialUrl={initialUrl}
            currentUrl={snapshot?.currentUrl}
            currentTitle={snapshot?.title}
            eligible={ownerAvailable && isActive && settingsReady !== false}
            canNavigate={
              phase === "attached" &&
              ownerAvailable &&
              isActive &&
              settingsReady !== false
            }
            assertOwner={assertShellOwner}
            hideNative={hide}
            onOverlayChange={setBookmarksOpen}
            onNavigate={(url, assertCurrent) =>
              setToolbarNavigation({ attempt: identity, url, assertCurrent })
            }
            onOpenInNewTab={(url, assertCurrent) => {
              // Same queued, presentation-fenced path as "Open in new tab" in
              // the More menu: native creates the child in this connection's
              // context and admits the URL like a normal navigation.
              assertCurrent();
              pageMenu.openTab(url);
            }}
            automationSlot={
              <OriginAutomationControls
                automation={automation}
                showFavorites={false}
              />
            }
            automation={automation}
          />
        )}
      {settings.mcpServer?.enabled &&
        selectedViewAvailable &&
        attached &&
        !isTemporary &&
        connection &&
        !selectedPopupId &&
        !snapshot?.loading &&
        !automation.open &&
        !overlayOpen && (
          <OriginMcpRequest
            key={mcpReviewScope}
            scope={mcpReviewScope}
            diagnostics={{
              connectionHealth: connectionHealth.status,
              documentLoaded: snapshot?.documentLoaded === true,
              loadFailed: Boolean(snapshot?.loadFailure),
              devToolsAvailable: attached,
              lastOpenFailed: devtoolsError,
            }}
            openDevTools={async () => {
              const attempt = latestAttempt.current;
              const accepted = await browser.openDevTools();
              if (latestAttempt.current !== attempt || !lifetime.current)
                return false;
              setDevtoolsError(!accepted);
              return accepted;
            }}
            canOpenHome={Boolean(initialUrl)}
            canReviewScript={
              snapshot?.documentLoaded === true &&
              !snapshot.loadFailure &&
              /^https:\/\//i.test(
                snapshot.currentUrl ?? snapshot.displayUrl ?? "",
              ) &&
              automation.permissions?.scriptInjectionEnabled === true &&
              automation.libraryReady &&
              !automation.busy &&
              !automation.recording &&
              !automation.recordingPending
            }
            assertOwner={assertShellOwner}
            openHome={() => navigateTo(initialUrl)}
            reviewScript={() => automation.openLibrary("script")}
            notify={(message) =>
              announceMcpAction(settings.automationActivity, message, () =>
                toast.info(message),
              )
            }
          />
        )}
      {!isTemporary && ownerAvailable && !browserConfig.showBookmarksBar && (
        <div className="shrink-0 border-b border-[var(--color-border)] p-2">
          <OriginAutomationControls automation={automation} />
        </div>
      )}
      {browserConfigInvalid && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          {globalBrowserConfigInvalid
            ? "Shared Web Browser settings are invalid. Review and correct the shared configuration in Web Browser settings before connecting."
            : "Saved browser display preferences are invalid. Review this connection's browser session settings. Page tools are unavailable until these settings are corrected."}
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(
              globalBrowserConfigInvalid
                ? ["browser-settings"]
                : ["browser-session", "browser-settings"],
            )}
          </div>
        </div>
      )}
      {(nativeNavigationError || navigationError) && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          {nativeNavigationError ||
            "Navigation was not accepted. Enter an HTTP or HTTPS address and review the native browser status."}
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["connection", "permissions"])}
          </div>
        </div>
      )}
      {pageMenu.error && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          {pageMenu.error}
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["browser-settings"])}
          </div>
        </div>
      )}
      {devtoolsError && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          Page DevTools could not be opened for this browser view.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["browser-settings"])}
          </div>
        </div>
      )}
      {recoveryError && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          The recovery view could not be opened. Check that this tab is active
          in the main window and its owning database is open before reviewing
          the connection.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["database", "browser-settings"])}
          </div>
        </div>
      )}
      {!ownerAvailable && (
        <div className="shrink-0">
          <OriginBrowserCapabilityNotice
            owner={{
              ownerDatabaseId,
              connectionId: session.connectionId,
              sessionId: session.id,
            }}
          />
          <div className="mx-3 mb-2 flex flex-wrap gap-2">
            {recoveryActions([
              temporarySource ? "connection" : "database",
              "browser-settings",
            ])}
          </div>
        </div>
      )}
      {sharedPopupId && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          This legacy popup cannot attach to a real-origin browser. Open its
          saved connection in a new tab.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["database"])}
          </div>
        </div>
      )}
      {session.reattachOnly && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          Native browser reattachment is unavailable. Reopen the connection
          explicitly.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["database"])}
          </div>
        </div>
      )}
      {!connection && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          The saved connection is unavailable in this database.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions([temporarySource ? "connection" : "database"])}
          </div>
        </div>
      )}
      {savedSource === null && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          This saved connection is no longer a website connection, so this tab
          cannot reconnect to it. Close this tab and open the connection again.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(["connection"])}
          </div>
        </div>
      )}
      {!initialUrl && connection && savedSource !== null && (
        <div
          role="alert"
          className="sor-alert-error mx-3 mt-2 text-sm text-[var(--color-text)]"
        >
          The saved website address or application settings are invalid.
          <div className="mt-2 flex flex-wrap gap-2">
            {recoveryActions(
              isTemporary ? ["connection"] : ["connection", "application"],
            )}
          </div>
        </div>
      )}
      {/* Floating notice stack: out of layout flow so the native viewport never
          resizes; each toast opts into native occlusion so it paints above it. */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[min(34rem,calc(100vw-2rem))] min-w-0 flex-col items-end gap-2">
        {proxyStuck && (
          <div
            role="alert"
            aria-label="Browser proxy stuck"
            className="sor-alert-warning pointer-events-auto flex min-w-0 items-start gap-2 text-sm text-[var(--color-text)] shadow-lg"
            {...nativeBrowserOcclusion()}
          >
            <RotateCw
              size={16}
              className="mt-0.5 shrink-0"
              aria-hidden="true"
            />
            <p className="min-w-0 flex-1">
              {t(
                "originBrowser.proxyStuckRestartApp",
                "The browser engine still could not reach a fresh internal proxy, so its network connection is stuck. Restart the app to restore browsing in this tab.",
              )}
            </p>
          </div>
        )}
        {reconnectMode === "ask" &&
          isActive &&
          ownerAvailable &&
          saveFlushed &&
          targetUrl &&
          settingsChangeKey &&
          deferredChange !== settingsChangeKey &&
          !restarting && (
            <div
              role="region"
              aria-label={t(
                "originBrowser.savedSettingsChanged",
                "Saved connection settings changed",
              )}
              {...nativeBrowserOcclusion()}
              className="pointer-events-auto flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-text)] shadow-lg"
            >
              <p role="status" className="min-w-0 flex-1">
                {nativeSourceClosed
                  ? t(
                      "originBrowser.reconnectAfterAccessChange",
                      "This browser session ended after its saved connection settings changed. Reconnect now?",
                    )
                  : t(
                      "originBrowser.reconnectAfterSettingsChange",
                      "Saved connection settings changed. Reconnect now to apply them?",
                    )}
              </p>
              <button
                type="button"
                className="sor-btn sor-btn-secondary"
                onClick={() => setDeferredChange(settingsChangeKey)}
              >
                {t("originBrowser.reconnectLater", "Later")}
              </button>
              <button
                type="button"
                className="sor-btn sor-btn-primary"
                onClick={applySavedChange}
              >
                {t("originBrowser.reconnectNow", "Reconnect now")}
              </button>
            </div>
          )}
        {restartNotice &&
          lastRestart &&
          !(
            lastRestart.reason === "proxy-unreachable" &&
            (restartStage === "done" || restartStage === "failed")
          ) && (
            <div
              role="status"
              aria-label="Browser reconnection"
              {...nativeBrowserOcclusion()}
              className={`pointer-events-auto flex min-w-0 items-start gap-2 text-sm text-[var(--color-text)] shadow-lg ${
                restartStage === "failed"
                  ? "sor-alert-warning"
                  : "rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2"
              }`}
            >
              {restartStage === "running" ? (
                <LoaderCircle
                  size={16}
                  className="mt-0.5 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <RotateCw
                  size={16}
                  className="mt-0.5 shrink-0"
                  aria-hidden="true"
                />
              )}
              <p className="min-w-0 flex-1">{restartNotice}</p>
              <button
                type="button"
                className="sor-btn sor-icon-btn-sm shrink-0"
                aria-label="Dismiss reconnection notice"
                onClick={() => setDismissedRestart(lastRestart.serial)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}
        <OriginBrowserNotices notices={notices} />
      </div>
      {browserConfig.showLoadingProgress && (
        // Native child surfaces paint above DOM overlays. Reserve shell space
        // outside the measured viewport, even between loads, to avoid jitter.
        <div
          className="relative h-[2px] shrink-0"
          data-testid="origin-navigation-progress-slot"
        >
          {isActive && loading && (
            <div
              className={progressStyles.track}
              role="progressbar"
              aria-label="Loading page"
              aria-valuetext="Waiting for the page to become ready"
            >
              <span className={progressStyles.segment} aria-hidden="true" />
            </div>
          )}
        </div>
      )}
      <OriginBrowserViewport
        preserveRenderingUnderOverlays={awaitingConfirmation === null}
        awaitingConfirmation={awaitingConfirmation}
        controller={{ ...browser, state: viewportState, reconnect }}
        remote={
          display
            ? {
                bounds:
                  display.phase === "claimed"
                    ? (display.slot?.bounds ?? null)
                    : null,
              }
            : null
        }
        active={isActive}
        ownerAvailable={ownerAvailable}
        dialogOpen={overlayOpen}
        title={snapshot?.title || session.name}
        showLoadingProgress={false}
        loading={loading}
        retryAllowed={
          settingsReady !== false &&
          !browserConfigInvalid &&
          (savedChangePending || nativeSourceClosed
            ? saveFlushed && !!targetUrl
            : !!initialUrl)
        }
        onOpenSettings={onOpenSettings}
        errorDetails={
          <OriginBrowserFailureDiagnostics
            key={`diagnostics:${identity}`}
            connection={connection}
            state={viewportState}
            targetUrl={
              snapshot?.displayUrl || (selectedPopupId ? "" : initialUrl)
            }
            active={isActive && !dialogOpen}
            ownerAvailable={ownerAvailable}
            assertOwner={assertShellOwner}
            onOpenDevTools={() => browser.openDevTools()}
            onRestartProxy={() => browser.restart("requested")}
            onRecover={recover}
            recoveryAllowed={recoveryAllowed}
          />
        }
        errorActions={
          <>
            {recoveryActions(failureActions)}
            {phase === "error" &&
              startupFailure?.reason === "mfa-origin-mismatch" &&
              startupFailure !== repairedMfaFailure &&
              isActive &&
              ownerAvailable &&
              !isTemporary &&
              connection && (
                <OriginMfaOriginRepair
                  session={session}
                  connection={connection}
                  assertOwner={assertShellOwner}
                  onOverlayChange={hide}
                  // Keep the error and explicit Retry; saving never starts login.
                  onRepaired={() => setRepairedMfaFailure(startupFailure)}
                />
              )}
          </>
        }
      />
      <div
        className="flex shrink-0 min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-[var(--color-border)] px-3 py-1 text-xs text-[var(--color-textSecondary)]"
        role="group"
        aria-label="Browser status"
      >
        <span className="min-w-0 flex-1 truncate">
          {ownerAvailable && snapshot?.title ? snapshot.title : session.name}
          {isTemporary && (
            <span title="Bookmarks, favorites and connection settings require a saved connection.">
              {" · Temporary Quick Connect"}
            </span>
          )}
          {restarting
            ? " · reconnecting"
            : loading && browserConfig.showLoadingProgress
              ? " · Loading"
              : viewportState.phase !== "attached"
                ? ` · ${viewportState.phase}`
                : ""}
        </span>
        {ownerAvailable && connection && (
          <NativeLoginStatus
            key={`${session.id}:${connection.id}:${session.ownerDatabaseId ?? ""}`}
            connections={[connection]}
            sessions={[session]}
            activeSessionId={session.id}
          />
        )}
        <OriginPageFind
          key={`find:${identity}:${ownerAvailable}`}
          controller={browser}
          enabled={attached && !browserConfigInvalid}
          activeViewKey={selectedPopupId ?? "root"}
          pageSnapshot={snapshot ?? null}
          findOpenRequest={pageMenu.findOpenRequest}
          findReady={findFeedback.ready}
          findResult={findFeedback.result}
        />
      </div>
    </div>
  );
}
