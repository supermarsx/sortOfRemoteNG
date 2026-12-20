import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { scrollElementWithinContainer } from "../connection/editor/scrollWithinContainer";
import {
  X,
  XCircle,
  Monitor,
  Eye,
  ExternalLink,
  ShieldOff,
  Wrench,
  Pencil,
  RefreshCw,
  Copy,
  ArrowLeft,
  ArrowRight,
  ArrowRightFromLine,
  ArrowLeftFromLine,
  ClipboardCopy,
  Pin,
  PinOff,
  Info,
  Maximize2,
  Columns,
  Rows,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  FolderPlus,
  FolderMinus,
  FolderX,
  Link2Off,
  Plus,
  Zap,
  Unplug,
  Palette,
  Layers,
  Send,
  MoreHorizontal,
  LoaderCircle,
  TriangleAlert,
  Trash2,
  FileText,
} from "lucide-react";
import { LayoutGrid } from "lucide-react";
import { useSharedNow } from "../../hooks/perf/useSharedTick";
import { useConnections } from "../../contexts/useConnections";
import { useSettings } from "../../contexts/SettingsContext";
import { useIconLibraryRevision } from "../../utils/icons/iconLibraryRuntime";
import {
  getToolKeyFromProtocol,
  isToolProtocol,
  RDP_INTERNALS_PROTOCOL,
  RDP_INTERNALS_WINDOW_MESSAGE,
  WEB_POPUP_PROTOCOL,
  WEB_POPUP_WINDOW_MESSAGE,
  ICON_EXPLORER_PROTOCOL,
  CONNECTION_RECYCLE_BIN_PROTOCOL,
} from "../app/toolSession";
import { getToolIcon } from "../app/toolDescriptors";
import { DOCUMENTS_PROTOCOL } from "../../hooks/documents/useDocumentSession";
import { useNonPassiveWheel } from "../../hooks/window/useNonPassiveWheel";
import {
  isWinmgmtProtocol,
  getWinmgmtToolId,
  getWindowsToolIcon,
} from "../windows/WindowsToolPanel.helpers";
import MenuSurface from "../ui/overlays/MenuSurface";
import MenuSubmenu from "../ui/overlays/MenuSubmenu";
import {
  type Connection,
  ConnectionSession,
  TabGroup,
  TabLayout,
} from "../../types/connection/connection";
import { findDescriptor } from "../../types/integrations/registry";
import {
  getConnectionIntegrationKey,
  resolveEffectiveConnectionIcon,
} from "../../utils/icons/resolveConnectionIcon";
import { resolveRuntimeConnection } from "../../utils/session/runtimeConnectionRegistry";
import { isMosaicMode } from "../../utils/session/tabLayoutBuilder";
import { uniqueSessionsById } from "../../utils/session/uniqueSessions";
import { isTabColor, tabColorPresets } from "../../utils/session/tabColors";
import { SESSION_TAB_DND_TYPE } from "./TabLayoutManager";
import type {
  SessionCloseState,
  SessionCloseStateById,
} from "../../utils/session/sessionClose";

const GROUP_COLORS = [
  { name: "Red", value: "#ef4444" },
  { name: "Orange", value: "#f97316" },
  { name: "Yellow", value: "#eab308" },
  { name: "Green", value: "#22c55e" },
  { name: "Teal", value: "#14b8a6" },
  { name: "Blue", value: "#3b82f6" },
  { name: "Purple", value: "#a855f7" },
  { name: "Pink", value: "#ec4899" },
];

const MAIN_SESSION_PANEL_ID = "session-main-panel";
const EMPTY_SESSION_CLOSE_STATES: SessionCloseStateById = {};

const SUBMENU_ITEM_SELECTOR = [
  '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
  "button:not([disabled]):not([role])",
  "[href]:not([role])",
  '[tabindex]:not([tabindex="-1"]):not([role])',
].join(", ");

const focusFirstSubmenuItem = (panel: HTMLElement | null) => {
  const first = panel?.querySelector<HTMLElement>(SUBMENU_ITEM_SELECTOR);
  first?.focus({ preventScroll: true });
};

const getSessionIcon = (
  session: ConnectionSession,
  connections: readonly Connection[],
) => {
  if (isToolProtocol(session.protocol)) {
    if (session.protocol === WEB_POPUP_PROTOCOL)
      return { icon: Monitor, key: WEB_POPUP_PROTOCOL };
    if (session.protocol === DOCUMENTS_PROTOCOL)
      return { icon: FileText, key: DOCUMENTS_PROTOCOL };
    if (session.protocol === CONNECTION_RECYCLE_BIN_PROTOCOL) {
      return { icon: Trash2, key: CONNECTION_RECYCLE_BIN_PROTOCOL };
    }
    if (session.protocol === ICON_EXPLORER_PROTOCOL) {
      return { icon: LayoutGrid, key: ICON_EXPLORER_PROTOCOL };
    }
    const toolKey = getToolKeyFromProtocol(session.protocol);
    return toolKey
      ? { icon: getToolIcon(toolKey), key: `tool:${toolKey}` }
      : { icon: Wrench, key: "tool:unknown" };
  }
  if (isWinmgmtProtocol(session.protocol)) {
    const toolId = getWinmgmtToolId(session.protocol);
    return toolId
      ? { icon: getWindowsToolIcon(toolId), key: `winmgmt:${toolId}` }
      : { icon: Monitor, key: "winmgmt:unknown" };
  }

  const connection = resolveRuntimeConnection(
    connections,
    session.connectionId,
  );
  const iconInput = connection ?? { protocol: session.protocol };
  const integrationKey = getConnectionIntegrationKey(iconInput);
  const descriptor = integrationKey
    ? findDescriptor(integrationKey)
    : undefined;

  const resolution = resolveEffectiveConnectionIcon(iconInput, descriptor);
  return { icon: resolution.icon, key: resolution.key };
};

const STATUS_LABELS: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  disconnected: "Disconnected",
  error: "Connection error",
};

/**
 * Dot color for a session status: green connected, amber (pulsing) while
 * connecting, red failed, grey disconnected or closed.
 */
const getStatusDotClass = (status: string) => {
  switch (status) {
    case "connected":
      return "bg-success";
    case "connecting":
    case "reconnecting":
      return "bg-warning animate-pulse";
    case "error":
      return "bg-error";
    default:
      return "bg-[var(--color-textMuted)]";
  }
};

interface UnresponsiveCloseActionsProps {
  session: ConnectionSession;
  closeState: SessionCloseState;
  onRetry?: (sessionId: string) => void;
  onForce?: (sessionId: string) => void;
}

const UnresponsiveCloseActions: React.FC<UnresponsiveCloseActionsProps> = ({
  session,
  closeState,
  onRetry,
  onForce,
}) => {
  const now = useSharedNow(Boolean(closeState.autoForceCloseAt));
  const remainingSeconds = closeState.autoForceCloseAt
    ? Math.max(0, Math.ceil((closeState.autoForceCloseAt - now) / 1000))
    : undefined;
  return (
    <div
      role="group"
      aria-label={`Cleanup controls for ${session.name}`}
      className="ml-auto flex flex-shrink-0 items-center gap-0.5"
    >
      <TriangleAlert
        size={13}
        className="mr-0.5 text-warning"
        aria-hidden="true"
      />
      {remainingSeconds !== undefined && (
        <span
          className="mr-1 text-[10px] tabular-nums text-warning"
          aria-label={`Automatic tab close in ${remainingSeconds} seconds`}
          data-tooltip="Automatic tab close after one minute; backend cleanup may still be pending"
        >
          {remainingSeconds}s
        </span>
      )}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRetry?.(session.id);
        }}
        disabled={!onRetry}
        aria-label={`Check cleanup again for ${session.name}`}
        data-tooltip="Check the same cleanup attempt again (does not start another teardown)"
        className="rounded p-1 text-warning transition-colors hover:bg-[var(--color-border)] disabled:opacity-40"
      >
        <RefreshCw size={12} />
      </button>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onForce?.(session.id);
        }}
        disabled={!onForce}
        aria-label={`Force close ${session.name}`}
        aria-describedby={`session-close-status-${session.id}`}
        data-tooltip="Force close tab — backend cleanup is not confirmed"
        className="rounded p-1 text-error transition-colors hover:bg-error/15 disabled:opacity-40"
      >
        <XCircle size={13} />
      </button>
      <span id={`session-close-status-${session.id}`} className="sr-only">
        {closeState.message}
      </span>
    </div>
  );
};

interface SessionTabsProps {
  activeSessionId?: string;
  onSessionSelect: (sessionId: string) => void;
  onSessionClose: (sessionId: string) => void;
  /**
   * Close several tabs as one action, so the owner can ask once for the
   * whole set. Falls back to `onSessionClose` per tab when not provided.
   */
  onSessionsClose?: (sessionIds: string[]) => void | Promise<void>;
  sessionCloseStates?: SessionCloseStateById;
  onSessionRetryClose?: (sessionId: string) => void;
  onSessionForceClose?: (sessionId: string) => void;
  onSessionDetach: (sessionId: string) => void;
  onSessionReconnect?: (sessionId: string) => void;
  onSessionDuplicate?: (sessionId: string) => void;
  enableReorder?: boolean;
  middleClickCloseTab?: boolean;
  /** Current tab tiling layout. When provided in a tiling mode,
   *  tabs display a slot indicator and the context menu exposes
   *  "Move to tile" actions. */
  tabLayout?: TabLayout;
  /** Assign a session to a specific tile slot. Required when
   *  `tabLayout` is in a tiling mode for "Move to tile" to work. */
  onAssignSessionToSlot?: (sessionId: string, slotIndex: number) => void;
  /** Fixed controls at the right edge, outside the scrolling tab list. */
  trailingActions?: React.ReactNode;
  /** Start a new saved connection from the tab bar's own context menu. */
  onNewConnection?: () => void;
  /** Open quick connect from the tab bar's own context menu. */
  onQuickConnect?: () => void;
}

export const SessionTabs: React.FC<SessionTabsProps> = ({
  activeSessionId,
  onSessionSelect,
  onSessionClose,
  onSessionsClose,
  sessionCloseStates = EMPTY_SESSION_CLOSE_STATES,
  onSessionRetryClose,
  onSessionForceClose,
  onSessionDetach,
  onSessionReconnect,
  onSessionDuplicate,
  enableReorder = true,
  middleClickCloseTab = true,
  tabLayout,
  onAssignSessionToSlot,
  trailingActions,
  onNewConnection,
  onQuickConnect,
}) => {
  // ── Tiling awareness ─────────────────────────────────
  // When the tabs are showing inside a tiled layout, each tab
  // shows a small "slot N/total" badge so the user can map tabs
  // to tiles at a glance, and the context menu exposes a "Move
  // to tile" submenu.
  const tilingActive = !!tabLayout && isMosaicMode(tabLayout.mode);
  const tileSlotForSession = useMemo(() => {
    if (!tabLayout) return new Map<string, number>();
    const m = new Map<string, number>();
    tabLayout.sessions.forEach((s, idx) => m.set(s.sessionId, idx));
    return m;
  }, [tabLayout]);
  const totalTiles = tabLayout?.sessions.length ?? 0;
  const [tileSubmenuOpen, setTileSubmenuOpen] = useState(false);
  const tileSubmenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tileSubmenuPanelRef = useRef<HTMLDivElement | null>(null);
  const tileSubmenuTriggerId = useId();
  const tileSubmenuPanelId = useId();
  const { state, dispatch } = useConnections();
  const { settings: appSettings } = useSettings();
  const tabColors = useMemo(
    () => tabColorPresets(appSettings.tabColorPresets),
    [appSettings.tabColorPresets],
  );
  useIconLibraryRevision();
  const sessions = uniqueSessionsById(
    state.sessions.filter((session) => !session.layout?.isDetached),
  );
  const tabGroups = state.tabGroups;
  // Read after an awaited bulk close, when this render's sessions are stale.
  const latestSessionsRef = useRef(state.sessions);
  latestSessionsRef.current = state.sessions;
  const [draggedSessionId, setDraggedSessionId] = React.useState<string | null>(
    null,
  );
  const [dragOverSessionId, setDragOverSessionId] = React.useState<
    string | null
  >(null);
  const [dragOverGroupId, setDragOverGroupId] = React.useState<string | null>(
    null,
  );
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    sessionId: string;
  } | null>(null);
  const [groupContextMenu, setGroupContextMenu] = useState<{
    x: number;
    y: number;
    groupId: string;
  } | null>(null);
  // Context menu for the bar itself (right-click outside any tab).
  const [barContextMenu, setBarContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(
    null,
  );
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  // New group creation dialog state
  const [newGroupDialog, setNewGroupDialog] = useState<{
    sessionId: string;
  } | null>(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupColor, setNewGroupColor] = useState(GROUP_COLORS[5].value);
  const newGroupInputRef = useRef<HTMLInputElement>(null);

  // Group label rename state
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [groupRenameValue, setGroupRenameValue] = useState("");
  const groupRenameInputRef = useRef<HTMLInputElement>(null);

  // Group submenu hover state
  const [groupSubmenuOpen, setGroupSubmenuOpen] = useState(false);
  const [sendToSubmenuOpen, setSendToSubmenuOpen] = useState(false);
  const [detachedWindows, setDetachedWindows] = useState<
    Array<{ label: string; title: string }>
  >([]);
  const groupSubmenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const groupSubmenuPanelRef = useRef<HTMLDivElement | null>(null);
  const sendToSubmenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const sendToSubmenuPanelRef = useRef<HTMLDivElement | null>(null);
  const groupSubmenuTriggerId = useId();
  const groupSubmenuPanelId = useId();
  const sendToSubmenuTriggerId = useId();
  const sendToSubmenuPanelId = useId();

  // ── Tab bar scroll/overflow state ──────────────────────────────
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);

  const updateScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    setHasOverflow(overflow);
  }, []);

  // Scroll active tab into view when it changes
  useEffect(() => {
    if (!activeSessionId || !scrollRef.current) return;
    const activeEl = scrollRef.current.querySelector<HTMLElement>(
      '[aria-selected="true"]',
    );
    if (activeEl)
      scrollElementWithinContainer(scrollRef.current, activeEl, {
        axis: "horizontal",
      });
  }, [activeSessionId]);

  const scrollBy = useCallback((delta: number) => {
    scrollRef.current?.scrollBy({ left: delta, behavior: "smooth" });
  }, []);

  // Wheeling over the tab strip scrolls it horizontally instead of the page.
  // Registered natively so `preventDefault()` takes effect: React's own wheel
  // listener is passive.
  useNonPassiveWheel(scrollRef, (e) => {
    if (!scrollRef.current || !hasOverflow) return;
    e.preventDefault();
    scrollRef.current.scrollLeft += e.deltaY || e.deltaX;
  });

  // ── Scroll track drag state ─────────────────────────────────
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [scrollThumb, setScrollThumb] = useState({ left: 0, width: 100 });
  const isDraggingThumb = useRef(false);

  // Update thumb position/size whenever scroll state changes
  const updateThumb = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) {
      setScrollThumb({ left: 0, width: 100 });
      return;
    }
    const ratio = el.clientWidth / el.scrollWidth;
    const thumbW = Math.max(ratio * 100, 10); // at least 10% wide
    const scrollRange = el.scrollWidth - el.clientWidth;
    const thumbLeft =
      scrollRange > 0 ? (el.scrollLeft / scrollRange) * (100 - thumbW) : 0;
    setScrollThumb({ left: thumbLeft, width: thumbW });
  }, []);

  // Patch updateScrollState to also update thumb
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handler = () => {
      updateScrollState();
      updateThumb();
    };
    handler();
    el.addEventListener("scroll", handler, { passive: true });
    const ro = new ResizeObserver(handler);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", handler);
      ro.disconnect();
    };
  }, [updateScrollState, updateThumb, sessions.length]);

  const handleTrackMouseDown = useCallback((e: React.MouseEvent) => {
    const track = trackRef.current;
    const el = scrollRef.current;
    if (!track || !el) return;
    e.preventDefault();
    isDraggingThumb.current = true;

    const trackRect = track.getBoundingClientRect();
    const scrollRange = el.scrollWidth - el.clientWidth;

    const moveHandler = (ev: MouseEvent) => {
      if (!isDraggingThumb.current) return;
      const x = ev.clientX - trackRect.left;
      const pct = Math.max(0, Math.min(1, x / trackRect.width));
      el.scrollLeft = pct * scrollRange;
    };

    const upHandler = () => {
      isDraggingThumb.current = false;
      document.removeEventListener("mousemove", moveHandler);
      document.removeEventListener("mouseup", upHandler);
    };

    // Jump to click position immediately
    const x = e.clientX - trackRect.left;
    const pct = Math.max(0, Math.min(1, x / trackRect.width));
    el.scrollLeft = pct * scrollRange;

    document.addEventListener("mousemove", moveHandler);
    document.addEventListener("mouseup", upHandler);
  }, []);

  // Close overflow menu on outside click
  useEffect(() => {
    if (!overflowMenuOpen) return;
    const handleClick = () => setOverflowMenuOpen(false);
    document.addEventListener("click", handleClick);
    return () => document.removeEventListener("click", handleClick);
  }, [overflowMenuOpen]);

  useEffect(() => {
    if (renamingSessionId && renameInputRef.current) {
      renameInputRef.current.focus({ preventScroll: true });
      renameInputRef.current.select();
    }
  }, [renamingSessionId]);

  useEffect(() => {
    if (newGroupDialog && newGroupInputRef.current) {
      newGroupInputRef.current.focus({ preventScroll: true });
    }
  }, [newGroupDialog]);

  useEffect(() => {
    if (renamingGroupId && groupRenameInputRef.current) {
      groupRenameInputRef.current.focus({ preventScroll: true });
      groupRenameInputRef.current.select();
    }
  }, [renamingGroupId]);

  // Build ordered tab list: ungrouped tabs first, then each group's tabs together
  const orderedTabs = useMemo(() => {
    const ungrouped = sessions.filter((s) => !s.tabGroupId);
    const grouped: { group: TabGroup; sessions: ConnectionSession[] }[] = [];

    for (const group of tabGroups) {
      const groupSessions = sessions.filter((s) => s.tabGroupId === group.id);
      if (groupSessions.length > 0) {
        grouped.push({ group, sessions: groupSessions });
      }
    }

    return { ungrouped, grouped };
  }, [sessions, tabGroups]);

  const visibleTabIds = useMemo(() => {
    const ungroupedIds = orderedTabs.ungrouped.map((session) => session.id);
    const groupedIds = orderedTabs.grouped.flatMap(
      ({ group, sessions: groupSessions }) =>
        group.collapsed ? [] : groupSessions.map((session) => session.id),
    );
    return [...ungroupedIds, ...groupedIds];
  }, [orderedTabs]);

  const contextMenuTargetSession = useMemo(() => {
    if (!contextMenu) return null;
    return (
      sessions.find((session) => session.id === contextMenu.sessionId) ?? null
    );
  }, [contextMenu, sessions]);

  const isTabContextMenuOpen =
    contextMenu !== null && contextMenuTargetSession !== null;

  const focusTabById = (sessionId: string) => {
    requestAnimationFrame(() => {
      const tab = document.getElementById(`session-tab-${sessionId}`);
      if (tab instanceof HTMLElement) tab.focus({ preventScroll: true });
    });
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
    sessionId: string,
  ) => {
    if (
      event.key === "ContextMenu" ||
      (event.shiftKey && event.key === "F10")
    ) {
      event.preventDefault();
      event.stopPropagation();
      const { left, bottom } = event.currentTarget.getBoundingClientRect();
      openTabContextMenu(sessionId, left, bottom);
      return;
    }
    if (visibleTabIds.length === 0) return;
    const currentIndex = visibleTabIds.indexOf(sessionId);
    if (currentIndex === -1) return;

    let nextIndex = currentIndex;
    switch (event.key) {
      case "ArrowLeft":
        nextIndex =
          currentIndex === 0 ? visibleTabIds.length - 1 : currentIndex - 1;
        break;
      case "ArrowRight":
        nextIndex =
          currentIndex === visibleTabIds.length - 1 ? 0 : currentIndex + 1;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = visibleTabIds.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextSessionId = visibleTabIds[nextIndex];
    if (!nextSessionId) return;
    onSessionSelect(nextSessionId);
    focusTabById(nextSessionId);
  };

  const closeContextMenu = () => {
    setContextMenu(null);
    setGroupSubmenuOpen(false);
    setSendToSubmenuOpen(false);
    setTileSubmenuOpen(false);
  };

  const closeGroupContextMenu = () => setGroupContextMenu(null);

  const closeBarContextMenu = () => setBarContextMenu(null);

  const handleBarContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setContextMenu(null);
    setGroupContextMenu(null);
    setBarContextMenu({ x: e.clientX, y: e.clientY });
  };

  useEffect(() => {
    if (!contextMenu || contextMenuTargetSession) return;
    setContextMenu(null);
    setGroupSubmenuOpen(false);
    setSendToSubmenuOpen(false);
    setTileSubmenuOpen(false);
  }, [contextMenu, contextMenuTargetSession]);

  const handleSubmenuTriggerKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    setOpen: React.Dispatch<React.SetStateAction<boolean>>,
    panelRef: React.RefObject<HTMLDivElement | null>,
  ) => {
    if (event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(true);
    requestAnimationFrame(() => {
      focusFirstSubmenuItem(panelRef.current);
    });
  };

  const handleSubmenuPanelKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
    setOpen: React.Dispatch<React.SetStateAction<boolean>>,
    triggerRef: React.RefObject<HTMLButtonElement | null>,
  ) => {
    if (event.key !== "ArrowLeft") return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const openTabContextMenu = (sessionId: string, x: number, y: number) => {
    setGroupContextMenu(null);
    setBarContextMenu(null);
    setGroupSubmenuOpen(false);
    setSendToSubmenuOpen(false);
    setContextMenu({ x, y, sessionId });
    // Fetch list of detached windows with their actual titles
    import("@tauri-apps/api/window")
      .then(({ getAllWindows }) =>
        getAllWindows().then(async (wins) => {
          const detached = wins.filter(
            (w) => w.label !== "main" && w.label.startsWith("detached-"),
          );
          const entries = await Promise.all(
            detached.map(async (w) => {
              const title = await w.title().catch(() => w.label);
              return { label: w.label, title: title || w.label };
            }),
          );
          setDetachedWindows(entries);
        }),
      )
      .catch(() => setDetachedWindows([]));
  };

  const handleContextMenu = (event: React.MouseEvent, sessionId: string) => {
    event.preventDefault();
    event.stopPropagation();
    openTabContextMenu(sessionId, event.clientX, event.clientY);
  };

  const handleGroupContextMenu = (e: React.MouseEvent, groupId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu(null);
    setBarContextMenu(null);
    setGroupContextMenu({ x: e.clientX, y: e.clientY, groupId });
  };

  const handleStartRename = (sessionId: string) => {
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) return;
    setRenameValue(session.name);
    setRenamingSessionId(sessionId);
    closeContextMenu();
  };

  const handleCommitRename = () => {
    if (renamingSessionId && renameValue.trim()) {
      const session = state.sessions.find((s) => s.id === renamingSessionId);
      if (session) {
        // Send a presentation-only partial. Spreading the whole session would
        // carry its lifecycle revision/generation back unchanged, and the
        // lifecycle merge then discards the update as stale (rename no-op).
        dispatch({
          type: "UPDATE_SESSION",
          payload: { id: session.id, name: renameValue.trim() },
        });
      }
    }
    setRenamingSessionId(null);
    setRenameValue("");
  };

  const handleCancelRename = () => {
    setRenamingSessionId(null);
    setRenameValue("");
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleCommitRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleCancelRename();
    }
  };

  const handleMoveTab = (sessionId: string, direction: "left" | "right") => {
    const fromIndex = state.sessions.findIndex((s) => s.id === sessionId);
    if (fromIndex === -1) return;
    const toIndex = direction === "left" ? fromIndex - 1 : fromIndex + 1;
    if (toIndex < 0 || toIndex >= state.sessions.length) return;
    dispatch({
      type: "REORDER_SESSIONS",
      payload: { fromIndex, toIndex },
    });
    closeContextMenu();
  };

  /** Close a set of tabs as one action (one confirmation for the set). */
  const closeMany = (toClose: ConnectionSession[]): void | Promise<void> => {
    if (toClose.length === 0) return;
    if (onSessionsClose) {
      return onSessionsClose(toClose.map((session) => session.id));
    }
    toClose.forEach((session) => {
      onSessionClose(session.id);
    });
  };

  const handleCloseOtherTabs = (sessionId: string) => {
    void closeMany(sessions.filter((session) => session.id !== sessionId));
    closeContextMenu();
  };

  const handleCloseAllTabs = () => {
    void closeMany(sessions);
    closeContextMenu();
  };

  const handleCloseTabsToRight = (sessionId: string) => {
    const idx = sessions.findIndex((s) => s.id === sessionId);
    if (idx === -1) return;
    void closeMany(sessions.slice(idx + 1));
    closeContextMenu();
  };

  /** Open tabs that belong to the given saved connection. */
  const getSessionsForConnection = (connectionId: string) =>
    sessions.filter((session) => session.connectionId === connectionId);

  /**
   * Open tabs whose connection lives in the given folder, including its
   * subfolders.
   */
  const getSessionsInFolder = (folderId: string) => {
    const parentById = new Map(
      state.connections.map((c) => [c.id, c.parentId] as const),
    );
    const isInFolder = (connectionId: string) => {
      const seen = new Set<string>();
      let current = parentById.get(connectionId);
      while (current && !seen.has(current)) {
        if (current === folderId) return true;
        seen.add(current);
        current = parentById.get(current);
      }
      return false;
    };
    return sessions.filter((session) => isInFolder(session.connectionId));
  };

  const handleCloseSessions = (toClose: ConnectionSession[]) => {
    void closeMany(toClose);
    closeContextMenu();
    closeBarContextMenu();
  };

  const handleCloseSession = (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    onSessionClose(sessionId);
  };

  const handleMiddleClick = (sessionId: string, e: React.MouseEvent) => {
    if (e.button !== 1 || !middleClickCloseTab) return false;

    e.preventDefault();
    e.stopPropagation();
    onSessionClose(sessionId);
    return true;
  };

  const handleDetachSession = (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (
      sessions.find((session) => session.id === sessionId)?.protocol ===
      WEB_POPUP_PROTOCOL
    )
      return;
    onSessionDetach(sessionId);
  };

  const handleDragStart = (e: React.DragEvent, sessionId: string) => {
    if (!enableReorder) return;
    setDraggedSessionId(sessionId);
    e.dataTransfer.effectAllowed = "all";
    e.dataTransfer.dropEffect = "move";
    e.dataTransfer.setData("text/plain", sessionId);
    e.dataTransfer.setData(SESSION_TAB_DND_TYPE, sessionId);
  };

  const handleDragOver = (e: React.DragEvent, sessionId: string) => {
    if (!enableReorder) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOverSessionId(sessionId);
    setDragOverGroupId(null);
  };

  const handleDragEnd = (e: React.DragEvent, sessionId: string) => {
    const { clientX, clientY } = e;
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;

    const outsideWindow =
      clientX <= 0 ||
      clientY <= 0 ||
      clientX >= windowWidth ||
      clientY >= windowHeight;

    if (
      outsideWindow &&
      draggedSessionId &&
      sessions.find((session) => session.id === sessionId)?.protocol !==
        WEB_POPUP_PROTOCOL
    ) {
      // Let the WindowManager decide: drop onto existing detached window
      // or create a new one. It checks screen coords against all windows.
      import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => {
          const win = getCurrentWindow();
          win.outerPosition().then((pos) => {
            import("@tauri-apps/api/event").then(({ emit }) => {
              emit("wm:command", {
                type: "DROP_ON_WINDOW",
                sessionId,
                sourceWindow: "main",
                screenX: pos.x + clientX,
                screenY: pos.y + clientY,
              });
            });
          });
        })
        .catch(() => {
          // Fallback: create new detached window
          onSessionDetach(sessionId);
        });
    }

    setDraggedSessionId(null);
    setDragOverSessionId(null);
    setDragOverGroupId(null);
  };

  const handleDrop = (e: React.DragEvent, dropSessionId: string) => {
    if (!enableReorder) return;
    e.preventDefault();
    if (draggedSessionId && draggedSessionId !== dropSessionId) {
      const fromIndex = state.sessions.findIndex(
        (session) => session.id === draggedSessionId,
      );
      const toIndex = state.sessions.findIndex(
        (session) => session.id === dropSessionId,
      );
      if (fromIndex === -1 || toIndex === -1) return;
      dispatch({
        type: "REORDER_SESSIONS",
        payload: { fromIndex, toIndex },
      });
    }
    setDraggedSessionId(null);
    setDragOverSessionId(null);
    setDragOverGroupId(null);
  };

  // ── Group label drag handlers ──
  const handleGroupLabelDragOver = (e: React.DragEvent, groupId: string) => {
    if (!enableReorder || !draggedSessionId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOverGroupId(groupId);
    setDragOverSessionId(null);
  };

  const handleGroupLabelDrop = (e: React.DragEvent, groupId: string) => {
    if (!enableReorder || !draggedSessionId) return;
    e.preventDefault();
    // Add dragged session to this group
    const session = state.sessions.find((s) => s.id === draggedSessionId);
    if (session) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: { ...session, tabGroupId: groupId },
      });
    }
    setDraggedSessionId(null);
    setDragOverSessionId(null);
    setDragOverGroupId(null);
  };

  // ── Tab group actions ──
  const handleCreateNewGroup = (sessionId: string) => {
    closeContextMenu();
    setNewGroupName("");
    setNewGroupColor(GROUP_COLORS[5].value);
    setNewGroupDialog({ sessionId });
  };

  const handleConfirmNewGroup = () => {
    if (!newGroupDialog || !newGroupName.trim()) return;
    const groupId = crypto.randomUUID();
    const newGroup: TabGroup = {
      id: groupId,
      name: newGroupName.trim(),
      color: newGroupColor,
      collapsed: false,
    };
    dispatch({ type: "ADD_TAB_GROUP", payload: newGroup });

    // Assign the session to this group
    const session = state.sessions.find(
      (s) => s.id === newGroupDialog.sessionId,
    );
    if (session) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: { ...session, tabGroupId: groupId },
      });
    }
    setNewGroupDialog(null);
  };

  const handleCancelNewGroup = () => {
    setNewGroupDialog(null);
  };

  const handleNewGroupKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleConfirmNewGroup();
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleCancelNewGroup();
    }
  };

  const handleAddToGroup = (sessionId: string, groupId: string) => {
    const session = state.sessions.find((s) => s.id === sessionId);
    if (session) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: { ...session, tabGroupId: groupId },
      });
    }
    closeContextMenu();
  };

  const handleRemoveFromGroup = (sessionId: string) => {
    const session = state.sessions.find((s) => s.id === sessionId);
    if (session) {
      dispatch({
        type: "UPDATE_SESSION",
        payload: { ...session, tabGroupId: undefined },
      });
    }
    closeContextMenu();
  };

  const handleToggleGroupCollapse = (groupId: string) => {
    const group = tabGroups.find((g) => g.id === groupId);
    if (group) {
      dispatch({
        type: "UPDATE_TAB_GROUP",
        payload: { ...group, collapsed: !group.collapsed },
      });
    }
  };

  const handleStartGroupRename = (groupId: string) => {
    const group = tabGroups.find((g) => g.id === groupId);
    if (!group) return;
    setGroupRenameValue(group.name);
    setRenamingGroupId(groupId);
    closeGroupContextMenu();
  };

  const handleCommitGroupRename = () => {
    if (renamingGroupId && groupRenameValue.trim()) {
      const group = tabGroups.find((g) => g.id === renamingGroupId);
      if (group) {
        dispatch({
          type: "UPDATE_TAB_GROUP",
          payload: { ...group, name: groupRenameValue.trim() },
        });
      }
    }
    setRenamingGroupId(null);
    setGroupRenameValue("");
  };

  const handleGroupRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleCommitGroupRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setRenamingGroupId(null);
      setGroupRenameValue("");
    }
  };

  const handleChangeGroupColor = (groupId: string, color: string) => {
    const group = tabGroups.find((g) => g.id === groupId);
    if (group) {
      dispatch({
        type: "UPDATE_TAB_GROUP",
        payload: { ...group, color },
      });
    }
    closeGroupContextMenu();
  };

  const handleUngroupAll = (groupId: string) => {
    dispatch({ type: "REMOVE_TAB_GROUP", payload: groupId });
    closeGroupContextMenu();
  };

  const handleCloseAllInGroup = (groupId: string) => {
    const groupSessions = sessions.filter((s) => s.tabGroupId === groupId);
    closeGroupContextMenu();
    // Remove the group only once its tabs are really gone: the user can
    // cancel the close prompt or keep individual tabs.
    void Promise.resolve(closeMany(groupSessions)).then(() => {
      const remaining = latestSessionsRef.current.some(
        (s) => s.tabGroupId === groupId && !s.layout?.isDetached,
      );
      if (!remaining) dispatch({ type: "REMOVE_TAB_GROUP", payload: groupId });
    });
  };

  // ── Render a single tab ──
  /** Resolve the tab tint color: tab → connection → parent folder → global default. */
  const resolveTabColor = (session: ConnectionSession): string | undefined => {
    if (isTabColor(session.tabColor)) return session.tabColor;
    const conn = state.connections.find((c) => c.id === session.connectionId);
    if (conn?.tabColor) return conn.tabColor;
    // Walk up to parent folder
    if (conn?.parentId) {
      const parent = state.connections.find((c) => c.id === conn.parentId);
      if (parent?.tabColor) return parent.tabColor;
    }
    return appSettings.defaultTabColor || undefined;
  };

  const renderTab = (session: ConnectionSession, groupColor?: string) => {
    const { icon: ProtocolIcon, key: iconKey } = getSessionIcon(
      session,
      state.connections,
    );
    const isActive = session.id === activeSessionId;
    const tabTint = resolveTabColor(session);
    const closeState = sessionCloseStates[session.id];
    const isClosing = closeState?.phase === "closing";
    const isUnresponsive = closeState?.phase === "unresponsive";
    const closeStatusLabel = isClosing
      ? "Closing"
      : isUnresponsive
        ? "Cleanup not responding"
        : undefined;

    return (
      <div
        key={session.id}
        id={`session-tab-${session.id}`}
        draggable={enableReorder && !closeState}
        data-tauri-disable-drag="true"
        data-testid="session-tab"
        data-session-status={session.status}
        data-close-state={closeState?.phase}
        data-interaction-disabled={closeState ? "true" : undefined}
        role="tab"
        aria-selected={isActive}
        aria-controls={MAIN_SESSION_PANEL_ID}
        aria-busy={isClosing || undefined}
        aria-label={`${session.name}${closeStatusLabel ? ` — ${closeStatusLabel}` : ""}`}
        tabIndex={isActive ? 0 : -1}
        className={`relative flex items-center h-full px-3 border-r border-[var(--color-border)] min-w-[140px] flex-shrink-0 ${
          closeState
            ? "cursor-default opacity-60 saturate-50"
            : "cursor-pointer"
        } ${
          isActive
            ? "bg-[var(--color-border)] text-[var(--color-text)]"
            : `text-[var(--color-textSecondary)] ${closeState ? "" : "hover:bg-[var(--color-border)]/50"}`
        } ${draggedSessionId === session.id ? "opacity-50" : ""} ${
          dragOverSessionId === session.id && draggedSessionId !== session.id
            ? "border-l-2 border-primary"
            : ""
        } transition-all`}
        style={
          tabTint
            ? {
                backgroundColor: isActive
                  ? `color-mix(in srgb, ${tabTint} 18%, var(--color-border))`
                  : undefined,
                backgroundImage: !isActive
                  ? `linear-gradient(to right, color-mix(in srgb, ${tabTint} 10%, transparent), color-mix(in srgb, ${tabTint} 10%, transparent))`
                  : undefined,
              }
            : undefined
        }
        onClick={() => {
          if (!closeState) onSessionSelect(session.id);
        }}
        onKeyDown={(event) => {
          if (!closeState) handleTabKeyDown(event, session.id);
        }}
        onMouseDown={(e) => {
          if (!closeState) handleMiddleClick(session.id, e);
        }}
        onContextMenu={(e) => handleContextMenu(e, session.id)}
        onDragStart={(e) => {
          if (!closeState) handleDragStart(e, session.id);
        }}
        onDragOver={(e) => {
          if (!closeState) handleDragOver(e, session.id);
        }}
        onDragEnd={(e) => {
          if (!closeState) handleDragEnd(e, session.id);
        }}
        onDrop={(e) => {
          if (!closeState) handleDrop(e, session.id);
        }}
      >
        {/* Tab tint indicator — left edge bar */}
        {tabTint && (
          <div
            data-testid="session-tab-tint"
            className="absolute left-0 top-0 bottom-0 w-[3px]"
            style={{ backgroundColor: tabTint }}
          />
        )}
        {/* Group color indicator bar at bottom */}
        {groupColor && (
          <div
            className="absolute bottom-0 left-0 right-0 h-[2px]"
            style={{ backgroundColor: groupColor }}
          />
        )}
        <ProtocolIcon
          size={14}
          className="mr-2 flex-shrink-0"
          data-session-icon={iconKey}
        />
        {(session as any).pinned && (
          <Pin
            size={10}
            className="mr-1 flex-shrink-0 text-[var(--color-textMuted)]"
          />
        )}
        {tilingActive &&
          (() => {
            const slot = tileSlotForSession.get(session.id);
            if (slot != null) {
              return (
                <span
                  className={`flex items-center gap-0.5 mr-1 px-1 rounded text-[9px] font-medium flex-shrink-0 ${
                    isActive
                      ? "bg-primary/30 text-[var(--color-text)]"
                      : "bg-[var(--color-border)] text-[var(--color-textSecondary)]"
                  }`}
                  title={`Tile ${slot + 1} of ${totalTiles}`}
                  data-testid={`tab-tile-indicator-${session.id}`}
                >
                  <LayoutGrid size={8} />
                  {slot + 1}
                </span>
              );
            }
            return (
              <span
                className="flex items-center mr-1 text-[var(--color-textMuted)] opacity-60 flex-shrink-0"
                title="Open but not visible in current tiling — right-click to move into a tile"
                data-testid={`tab-tile-indicator-hidden-${session.id}`}
              >
                <LayoutGrid size={8} />
              </span>
            );
          })()}
        {renamingSessionId === session.id ? (
          <input
            ref={renameInputRef}
            type="text"
            aria-label={`Rename tab ${session.name}`}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={handleRenameKeyDown}
            onBlur={handleCommitRename}
            onClick={(e) => e.stopPropagation()}
            className="text-sm mr-2 max-w-32 bg-[var(--color-surface)] border border-[var(--color-borderActive)] rounded px-1 py-0 outline-none text-[var(--color-text)]"
          />
        ) : (
          <span className="truncate text-sm mr-2 max-w-32">{session.name}</span>
        )}
        {(() => {
          const conn = state.connections.find(
            (c) => c.id === session.connectionId,
          );
          if (
            conn &&
            conn.protocol === "https" &&
            conn.httpVerifySsl === false
          ) {
            return (
              <span
                title="SSL verification disabled"
                className="flex-shrink-0 mr-1"
              >
                <ShieldOff size={12} className="text-error" />
              </span>
            );
          }
          return null;
        })()}
        {!closeState &&
          !isToolProtocol(session.protocol) &&
          !isWinmgmtProtocol(session.protocol) && (
            <span
              role="img"
              aria-label={STATUS_LABELS[session.status] ?? session.status}
              title={STATUS_LABELS[session.status] ?? session.status}
              data-testid="session-tab-status"
              data-status={session.status}
              className={`mr-2 h-2 w-2 flex-shrink-0 rounded-full ${getStatusDotClass(session.status)}`}
            />
          )}
        {isClosing && (
          <span
            role="status"
            aria-label={`Closing ${session.name}`}
            className="ml-auto flex flex-shrink-0 items-center gap-1 text-[10px] text-warning"
          >
            <LoaderCircle size={12} className="animate-spin" />
            Closing…
          </span>
        )}
        {isUnresponsive && closeState && (
          <UnresponsiveCloseActions
            session={session}
            closeState={closeState}
            onRetry={onSessionRetryClose}
            onForce={onSessionForceClose}
          />
        )}
        {!closeState && (
          <>
            <button
              onClick={(e) => handleDetachSession(session.id, e)}
              className="flex-shrink-0 p-1 hover:bg-[var(--color-border)] rounded transition-colors"
              data-tooltip="Detach"
              data-testid="session-tab-detach"
              aria-label={`Detach ${session.name}`}
              disabled={
                session.protocol === RDP_INTERNALS_PROTOCOL ||
                session.protocol === WEB_POPUP_PROTOCOL
              }
              title={
                session.protocol === WEB_POPUP_PROTOCOL
                  ? WEB_POPUP_WINDOW_MESSAGE
                  : session.protocol === RDP_INTERNALS_PROTOCOL
                    ? RDP_INTERNALS_WINDOW_MESSAGE
                    : undefined
              }
            >
              <ExternalLink size={12} />
            </button>
            <button
              onClick={(e) => handleCloseSession(session.id, e)}
              className="flex-shrink-0 p-1 hover:bg-[var(--color-border)] rounded transition-colors"
              data-tooltip="Close"
              data-testid="session-tab-close"
              aria-label={`Close ${session.name}`}
            >
              <X size={12} />
            </button>
          </>
        )}
      </div>
    );
  };

  // ── Render a group label chip ──
  const renderGroupLabel = (group: TabGroup, count: number) => {
    const isCollapsed = group.collapsed;
    const isDragOver = dragOverGroupId === group.id;

    return (
      <div
        key={`group-label-${group.id}`}
        role="presentation"
        className={`flex items-center h-full px-2 cursor-pointer select-none border-r border-[var(--color-border)] transition-all ${
          isDragOver ? "ring-2 ring-inset" : ""
        }`}
        style={{
          backgroundColor: `${group.color}18`,
          borderBottom: `2px solid ${group.color}`,
          ...(isDragOver
            ? { outline: `2px solid ${group.color}`, outlineOffset: "-2px" }
            : {}),
        }}
        onClick={() => handleToggleGroupCollapse(group.id)}
        onContextMenu={(e) => handleGroupContextMenu(e, group.id)}
        onDragOver={(e) => handleGroupLabelDragOver(e, group.id)}
        onDrop={(e) => handleGroupLabelDrop(e, group.id)}
        data-tauri-disable-drag="true"
      >
        {/* Color dot */}
        <span
          className="w-2 h-2 rounded-full flex-shrink-0 mr-1.5"
          style={{ backgroundColor: group.color }}
        />
        {/* Editable label or static label */}
        {renamingGroupId === group.id ? (
          <input
            ref={groupRenameInputRef}
            type="text"
            value={groupRenameValue}
            onChange={(e) => setGroupRenameValue(e.target.value)}
            onKeyDown={handleGroupRenameKeyDown}
            onBlur={handleCommitGroupRename}
            onClick={(e) => e.stopPropagation()}
            className="text-xs max-w-20 bg-[var(--color-surface)] border border-[var(--color-borderActive)] rounded px-1 py-0 outline-none text-[var(--color-text)]"
          />
        ) : (
          <span
            className="text-xs font-medium truncate max-w-20"
            style={{ color: group.color }}
          >
            {group.name}
          </span>
        )}
        {/* Count badge */}
        <span className="text-[10px] text-[var(--color-textMuted)] ml-1">
          {count}
        </span>
        {/* Collapse chevron */}
        {isCollapsed ? (
          <ChevronRight
            size={12}
            className="ml-0.5 flex-shrink-0 text-[var(--color-textMuted)]"
          />
        ) : (
          <ChevronDown
            size={12}
            className="ml-0.5 flex-shrink-0 text-[var(--color-textMuted)]"
          />
        )}
      </div>
    );
  };

  const deadSessions = sessions.filter(
    (s) => s.status === "disconnected" || s.status === "error",
  );

  // Menu for a right-click on the bar itself, where no tab is targeted:
  // only actions that make sense without a tab.
  const barMenu = (
    <MenuSurface
      isOpen={barContextMenu !== null}
      onClose={closeBarContextMenu}
      position={barContextMenu}
      className="min-w-[180px]"
      dataTestId="session-tabs-bar-context-menu"
      ariaLabel="Tab bar actions"
    >
      {onNewConnection && (
        <button
          onClick={() => {
            onNewConnection();
            closeBarContextMenu();
          }}
          className="sor-menu-item"
        >
          <Plus size={14} className="mr-2" /> New Connection
        </button>
      )}
      {onQuickConnect && (
        <button
          onClick={() => {
            onQuickConnect();
            closeBarContextMenu();
          }}
          className="sor-menu-item"
        >
          <Zap size={14} className="mr-2" /> Quick Connect
        </button>
      )}
      {(onNewConnection || onQuickConnect) && (
        <div className="sor-menu-divider" />
      )}
      <button
        onClick={() => handleCloseSessions(deadSessions)}
        className={`sor-menu-item sor-menu-item-danger ${deadSessions.length === 0 ? "opacity-40 pointer-events-none" : ""}`}
        disabled={deadSessions.length === 0}
        title="Close every tab whose connection is disconnected or failed"
      >
        <Unplug size={14} className="mr-2" /> Close All Dead Connections (
        {deadSessions.length})
      </button>
      <button
        onClick={() => handleCloseSessions(sessions)}
        className={`sor-menu-item sor-menu-item-danger ${sessions.length === 0 ? "opacity-40 pointer-events-none" : ""}`}
        disabled={sessions.length === 0}
      >
        <XCircle size={14} className="mr-2" /> Close All Tabs
      </button>
    </MenuSurface>
  );

  if (sessions.length === 0) {
    return (
      <div
        data-testid="session-tabs"
        className="h-10 shrink-0 bg-[var(--color-surface)] border-b border-[var(--color-border)] flex items-center"
        data-tauri-disable-drag="true"
      >
        {barMenu}
        <div
          className="min-w-0 flex-1 self-stretch flex items-center justify-center"
          role="tablist"
          aria-label="Session tabs"
          onContextMenu={handleBarContextMenu}
        >
          <span className="text-[var(--color-textMuted)] text-sm select-none">
            No session selected
          </span>
        </div>
        {trailingActions && (
          <div
            data-testid="session-tabs-actions"
            className="flex h-full shrink-0 items-center border-l border-[var(--color-border)] px-1"
          >
            {trailingActions}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div
        data-testid="session-tabs"
        className="min-w-0 shrink-0 bg-[var(--color-surface)] border-b border-[var(--color-border)] flex flex-col"
        data-tauri-disable-drag="true"
      >
        <div className="h-10 min-w-0 flex items-center">
          {/* Scroll left arrow */}
          {canScrollLeft && (
            <button
              onClick={() => scrollBy(-200)}
              className="flex-shrink-0 h-full px-1 text-[var(--color-textSecondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surfaceHover)] transition-colors z-10"
              aria-label="Scroll tabs left"
            >
              <ChevronLeft size={14} />
            </button>
          )}

          {/* Scrollable tab area */}
          <div
            ref={scrollRef}
            data-testid="session-tabs-scroll"
            className="min-w-0 flex-1 flex items-center h-full overflow-x-auto"
            role="tablist"
            aria-label="Session tabs"
            onContextMenu={handleBarContextMenu}
          >
            {/* Ungrouped tabs first */}
            {orderedTabs.ungrouped.map((session) => renderTab(session))}

            {/* Grouped tabs */}
            {orderedTabs.grouped.map(({ group, sessions: groupSessions }) => (
              <React.Fragment key={`group-${group.id}`}>
                {renderGroupLabel(group, groupSessions.length)}
                {!group.collapsed &&
                  groupSessions.map((session) =>
                    renderTab(session, group.color),
                  )}
              </React.Fragment>
            ))}
          </div>

          {/* Scroll right arrow */}
          {canScrollRight && (
            <button
              onClick={() => scrollBy(200)}
              className="flex-shrink-0 h-full px-1 text-[var(--color-textSecondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surfaceHover)] transition-colors z-10"
              aria-label="Scroll tabs right"
            >
              <ChevronRight size={14} />
            </button>
          )}

          {/* Overflow dropdown */}
          {hasOverflow && (
            <div className="relative flex-shrink-0 h-full flex items-center border-l border-[var(--color-border)]">
              <button
                onClick={() => setOverflowMenuOpen((prev) => !prev)}
                className={`h-full px-1.5 text-[var(--color-textSecondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surfaceHover)] transition-colors ${overflowMenuOpen ? "bg-[var(--color-surfaceHover)] text-[var(--color-text)]" : ""}`}
                aria-label="Show all tabs"
                data-tooltip="All tabs"
              >
                <MoreHorizontal size={14} />
              </button>
              {overflowMenuOpen && (
                <div
                  className="sor-menu-surface absolute top-full right-0 mt-1 min-w-[220px] max-h-[400px] overflow-y-auto z-50"
                  role="menu"
                  aria-label="All session tabs"
                  data-testid="session-tabs-overflow-menu"
                >
                  {sessions.map((session) => {
                    const { icon: Icon, key: iconKey } = getSessionIcon(
                      session,
                      state.connections,
                    );
                    const isActive = session.id === activeSessionId;
                    const closeState = sessionCloseStates[session.id];
                    return (
                      <button
                        key={session.id}
                        role="menuitem"
                        disabled={Boolean(closeState)}
                        aria-busy={closeState?.phase === "closing" || undefined}
                        onMouseDown={(event) => {
                          if (
                            !closeState &&
                            handleMiddleClick(session.id, event)
                          ) {
                            setOverflowMenuOpen(false);
                          }
                        }}
                        onClick={() => {
                          if (closeState) return;
                          onSessionSelect(session.id);
                          setOverflowMenuOpen(false);
                        }}
                        className={`sor-menu-item w-full ${isActive ? "bg-primary/10 text-primary" : ""} ${closeState ? "opacity-50" : ""}`}
                      >
                        {closeState ? (
                          closeState.phase === "closing" ? (
                            <LoaderCircle
                              size={14}
                              className="flex-shrink-0 animate-spin"
                            />
                          ) : (
                            <TriangleAlert
                              size={14}
                              className="flex-shrink-0 text-warning"
                            />
                          )
                        ) : (
                          <Icon
                            size={14}
                            className="flex-shrink-0"
                            data-session-icon={iconKey}
                          />
                        )}
                        <span className="truncate">
                          {session.name || session.protocol}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {trailingActions && (
            <div
              data-testid="session-tabs-actions"
              className="flex h-full shrink-0 items-center border-l border-[var(--color-border)] px-1"
            >
              {trailingActions}
            </div>
          )}
        </div>

        {/* Scroll track handle */}
        {hasOverflow && (
          <div
            ref={trackRef}
            className="h-[3px] w-full cursor-pointer"
            onMouseDown={handleTrackMouseDown}
          >
            <div
              className="h-full bg-primary/40 hover:bg-primary/60 rounded-full transition-colors"
              style={{
                marginLeft: `${scrollThumb.left}%`,
                width: `${scrollThumb.width}%`,
              }}
            />
          </div>
        )}
      </div>

      {barMenu}

      {/* Tab context menu */}
      <MenuSurface
        isOpen={isTabContextMenuOpen}
        onClose={closeContextMenu}
        position={isTabContextMenuOpen ? contextMenu : null}
        className="min-w-[180px]"
        dataTestId="session-tab-context-menu"
        ariaLabel="Session tab actions"
      >
        {contextMenu &&
          contextMenuTargetSession &&
          (() => {
            const sessionId = contextMenu.sessionId;
            const sessionIndex = sessions.findIndex((s) => s.id === sessionId);
            const targetSession = contextMenuTargetSession;
            const isFirst = sessionIndex === 0;
            const isLast = sessionIndex === sessions.length - 1;
            const hasTabsToRight = sessionIndex < sessions.length - 1;
            const hasTabsToLeft = sessionIndex > 0;
            const hasOtherTabs = sessions.length > 1;
            const conn = targetSession
              ? state.connections.find(
                  (c) => c.id === targetSession.connectionId,
                )
              : null;
            const folder = conn?.parentId
              ? state.connections.find((c) => c.id === conn.parentId)
              : undefined;
            const connectionSessions = conn
              ? getSessionsForConnection(conn.id)
              : [];
            const folderSessions = folder ? getSessionsInFolder(folder.id) : [];
            const isPinned = (targetSession as any)?.pinned ?? false;
            const isInGroup = !!targetSession?.tabGroupId;
            const isTool = targetSession
              ? isToolProtocol(targetSession.protocol)
              : false;
            const isWinTool = targetSession
              ? isWinmgmtProtocol(targetSession.protocol)
              : false;
            const isRealConnection = !isTool && !isWinTool;
            const closeState = sessionCloseStates[sessionId];

            const act = (fn: () => void) => {
              fn();
              closeContextMenu();
            };

            if (closeState) {
              const isUnresponsive = closeState.phase === "unresponsive";
              return (
                <>
                  <div className="border-b border-[var(--color-border)] px-3 py-2">
                    <div className="font-medium text-[var(--color-textSecondary)]">
                      {targetSession.name}
                    </div>
                    <div
                      role="status"
                      aria-live="polite"
                      className={`mt-1 flex items-start gap-1.5 text-xs ${isUnresponsive ? "text-warning" : "text-[var(--color-textMuted)]"}`}
                    >
                      {isUnresponsive ? (
                        <TriangleAlert
                          size={14}
                          className="mt-0.5 flex-shrink-0"
                        />
                      ) : (
                        <LoaderCircle
                          size={14}
                          className="mt-0.5 flex-shrink-0 animate-spin"
                        />
                      )}
                      <span>{closeState.message}</span>
                    </div>
                  </div>
                  {isUnresponsive ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() =>
                          act(() => onSessionRetryClose?.(sessionId))
                        }
                        disabled={!onSessionRetryClose}
                        className="sor-menu-item"
                      >
                        <RefreshCw size={14} className="mr-2" /> Check Existing
                        Cleanup Again
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() =>
                          act(() => onSessionForceClose?.(sessionId))
                        }
                        disabled={!onSessionForceClose}
                        className="sor-menu-item sor-menu-item-danger"
                      >
                        <XCircle size={14} className="mr-2" /> Force Close Tab
                        (Cleanup Unconfirmed)
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      disabled
                      className="sor-menu-item opacity-50"
                    >
                      <LoaderCircle size={14} className="mr-2 animate-spin" />
                      Closing…
                    </button>
                  )}
                </>
              );
            }

            return (
              <>
                {/* ── Tab info (non-interactive) ────────── */}
                <div className="px-3 py-1.5 text-[10px] text-[var(--color-textMuted)] border-b border-[var(--color-border)] select-text">
                  <div className="font-medium text-[var(--color-textSecondary)]">
                    {targetSession?.name}
                  </div>
                  {isRealConnection && targetSession?.hostname && (
                    <div className="font-mono">
                      {targetSession.hostname}
                      {conn?.port ? `:${conn.port}` : ""}
                    </div>
                  )}
                  {isRealConnection && targetSession?.status && (
                    <div>Status: {targetSession.status}</div>
                  )}
                  {!isRealConnection && (
                    <div>{isTool ? "Tool" : "Windows Management"}</div>
                  )}
                </div>

                <div
                  role="group"
                  aria-label="Tab color"
                  className="space-y-1.5 px-3 py-2"
                >
                  <div className="flex items-center gap-1 text-[10px] text-[var(--color-textMuted)]">
                    <Palette size={12} aria-hidden="true" /> Tab color
                  </div>
                  <div className="grid grid-cols-6 gap-1.5">
                    {tabColors.map(({ name, value }) => (
                      <button
                        key={value}
                        type="button"
                        role="menuitemradio"
                        aria-label={name}
                        aria-checked={targetSession.tabColor === value}
                        title={name}
                        onClick={() =>
                          act(() =>
                            dispatch({
                              type: "UPDATE_SESSION",
                              payload: { id: sessionId, tabColor: value },
                            }),
                          )
                        }
                        className="flex size-6 items-center justify-center rounded-full border border-[var(--color-border)] transition-transform hover:scale-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                        style={{ backgroundColor: value }}
                      >
                        {targetSession.tabColor === value && (
                          <span
                            aria-hidden="true"
                            className="size-2 rounded-full bg-white ring-1 ring-black/70"
                          />
                        )}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={!targetSession.tabColor}
                    className="sor-menu-item"
                    onClick={() =>
                      act(() =>
                        dispatch({
                          type: "UPDATE_SESSION",
                          payload: { id: sessionId, tabColor: undefined },
                        }),
                      )
                    }
                  >
                    Use inherited color
                  </button>
                </div>
                <div className="sor-menu-divider" />

                {/* ── Tab group actions ──────────────────────── */}
                <div
                  className="sor-menu-submenu"
                  data-submenu-open={groupSubmenuOpen ? "true" : "false"}
                  onMouseLeave={() => setGroupSubmenuOpen(false)}
                  onBlurCapture={(event) => {
                    const next = event.relatedTarget as Node | null;
                    if (!event.currentTarget.contains(next)) {
                      setGroupSubmenuOpen(false);
                    }
                  }}
                >
                  <button
                    id={groupSubmenuTriggerId}
                    ref={groupSubmenuTriggerRef}
                    className="sor-menu-item"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={groupSubmenuOpen}
                    aria-controls={groupSubmenuPanelId}
                    onMouseEnter={() => setGroupSubmenuOpen(true)}
                    onKeyDown={(event) =>
                      handleSubmenuTriggerKeyDown(
                        event,
                        setGroupSubmenuOpen,
                        groupSubmenuPanelRef,
                      )
                    }
                  >
                    <Layers size={14} className="mr-2" />
                    <span className="flex-1">Tab groups</span>
                    <ChevronRight size={12} className="ml-2" />
                  </button>
                  <div
                    id={groupSubmenuPanelId}
                    ref={groupSubmenuPanelRef}
                    className="sor-menu-submenu-panel"
                    role="menu"
                    tabIndex={-1}
                    aria-label="Tab groups submenu"
                    aria-labelledby={groupSubmenuTriggerId}
                    onKeyDown={(event) =>
                      handleSubmenuPanelKeyDown(
                        event,
                        setGroupSubmenuOpen,
                        groupSubmenuTriggerRef,
                      )
                    }
                  >
                    {tabGroups.map((g) => (
                      <button
                        key={g.id}
                        role="menuitem"
                        onClick={() => handleAddToGroup(sessionId, g.id)}
                        className="sor-menu-item"
                      >
                        <span
                          className="w-3 h-3 rounded-full flex-shrink-0 mr-2"
                          style={{ backgroundColor: g.color }}
                        />
                        {g.name}
                      </button>
                    ))}
                    {tabGroups.length > 0 && (
                      <div className="sor-menu-divider" />
                    )}
                    {isInGroup && (
                      <button
                        role="menuitem"
                        onClick={() => handleRemoveFromGroup(sessionId)}
                        className="sor-menu-item"
                      >
                        <FolderMinus size={14} className="mr-2" />
                        Remove from Group
                      </button>
                    )}
                    <button
                      role="menuitem"
                      onClick={() => handleCreateNewGroup(sessionId)}
                      className="sor-menu-item"
                    >
                      <FolderPlus size={14} className="mr-2" /> New Group...
                    </button>
                  </div>
                </div>

                <div className="sor-menu-divider" />

                {/* ── Edit actions ────────────────────────────── */}
                <button
                  onClick={() => handleStartRename(sessionId)}
                  className="sor-menu-item"
                >
                  <Pencil size={14} className="mr-2" /> Rename Tab
                </button>
                {isRealConnection && (
                  <>
                    <button
                      onClick={() =>
                        act(() => {
                          if (targetSession?.hostname) {
                            navigator.clipboard
                              .writeText(targetSession.hostname)
                              .catch(() => {});
                          }
                        })
                      }
                      className="sor-menu-item"
                    >
                      <ClipboardCopy size={14} className="mr-2" /> Copy Hostname
                    </button>
                    <button
                      onClick={() =>
                        act(() => {
                          const info = [
                            targetSession?.name,
                            `${targetSession?.protocol ?? ""}://${targetSession?.hostname ?? ""}${conn?.port ? ":" + conn.port : ""}`,
                            `Status: ${targetSession?.status ?? "unknown"}`,
                            conn?.username ? `User: ${conn.username}` : "",
                          ]
                            .filter(Boolean)
                            .join("\n");
                          navigator.clipboard.writeText(info).catch(() => {});
                        })
                      }
                      className="sor-menu-item"
                    >
                      <Info size={14} className="mr-2" /> Copy Connection Info
                    </button>
                    <button
                      onClick={() =>
                        act(() => {
                          if (targetSession?.connectionId) {
                            window.dispatchEvent(
                              new CustomEvent("reveal-connection", {
                                detail: {
                                  connectionId: targetSession.connectionId,
                                },
                              }),
                            );
                          }
                        })
                      }
                      className="sor-menu-item"
                    >
                      <Eye size={14} className="mr-2" /> Reveal in Sidebar
                    </button>
                  </>
                )}

                <div className="sor-menu-divider" />

                {/* ── Session actions (connections only) ────────── */}
                {isRealConnection && conn && onSessionReconnect && (
                  <button
                    onClick={() => act(() => onSessionReconnect(sessionId))}
                    className="sor-menu-item"
                  >
                    <RefreshCw size={14} className="mr-2" /> Reconnect
                  </button>
                )}
                {isRealConnection && onSessionDuplicate && (
                  <button
                    onClick={() => act(() => onSessionDuplicate(sessionId))}
                    className="sor-menu-item"
                  >
                    <Copy size={14} className="mr-2" /> Duplicate connection in
                    new tab
                  </button>
                )}
                <button
                  onClick={() =>
                    act(() => {
                      dispatch({
                        type: "UPDATE_SESSION",
                        payload: {
                          ...targetSession!,
                          pinned: !isPinned,
                        } as any,
                      });
                    })
                  }
                  className="sor-menu-item"
                >
                  {isPinned ? (
                    <>
                      <PinOff size={14} className="mr-2" /> Unpin Tab
                    </>
                  ) : (
                    <>
                      <Pin size={14} className="mr-2" /> Pin Tab
                    </>
                  )}
                </button>

                <div className="sor-menu-divider" />

                {/* ── Window / layout ─────────────────────────── */}
                <MenuSubmenu
                  label="Move / layout"
                  icon={<LayoutGrid size={14} className="mr-2" />}
                >
                  <button
                    onClick={() => act(() => onSessionDetach(sessionId))}
                    className="sor-menu-item"
                    data-testid="session-tab-detach"
                    disabled={
                      targetSession?.protocol === RDP_INTERNALS_PROTOCOL ||
                      targetSession?.protocol === WEB_POPUP_PROTOCOL
                    }
                    title={
                      targetSession?.protocol === WEB_POPUP_PROTOCOL
                        ? WEB_POPUP_WINDOW_MESSAGE
                        : targetSession?.protocol === RDP_INTERNALS_PROTOCOL
                          ? RDP_INTERNALS_WINDOW_MESSAGE
                          : undefined
                    }
                  >
                    <ExternalLink size={14} className="mr-2" /> Detach to New
                    Window
                  </button>
                  {detachedWindows.length > 0 &&
                    targetSession?.protocol !== WEB_POPUP_PROTOCOL &&
                    targetSession?.protocol !== RDP_INTERNALS_PROTOCOL && (
                      <div
                        className="sor-menu-submenu"
                        data-submenu-open={sendToSubmenuOpen ? "true" : "false"}
                        onMouseLeave={() => setSendToSubmenuOpen(false)}
                        onBlurCapture={(event) => {
                          const next = event.relatedTarget as Node | null;
                          if (!event.currentTarget.contains(next)) {
                            setSendToSubmenuOpen(false);
                          }
                        }}
                      >
                        <button
                          id={sendToSubmenuTriggerId}
                          ref={sendToSubmenuTriggerRef}
                          className="sor-menu-item"
                          role="menuitem"
                          aria-haspopup="menu"
                          aria-expanded={sendToSubmenuOpen}
                          aria-controls={sendToSubmenuPanelId}
                          onMouseEnter={() => setSendToSubmenuOpen(true)}
                          onKeyDown={(event) =>
                            handleSubmenuTriggerKeyDown(
                              event,
                              setSendToSubmenuOpen,
                              sendToSubmenuPanelRef,
                            )
                          }
                        >
                          <Send size={14} className="mr-2" />
                          <span className="flex-1">Send to Window</span>
                          <ChevronRight size={12} className="ml-2" />
                        </button>
                        <div
                          id={sendToSubmenuPanelId}
                          ref={sendToSubmenuPanelRef}
                          className="sor-menu-submenu-panel"
                          role="menu"
                          tabIndex={-1}
                          aria-label="Send to window submenu"
                          aria-labelledby={sendToSubmenuTriggerId}
                          onKeyDown={(event) =>
                            handleSubmenuPanelKeyDown(
                              event,
                              setSendToSubmenuOpen,
                              sendToSubmenuTriggerRef,
                            )
                          }
                        >
                          {detachedWindows.map((w) => (
                            <button
                              key={w.label}
                              role="menuitem"
                              onClick={() =>
                                act(() => {
                                  import("@tauri-apps/api/event").then(
                                    ({ emit }) => {
                                      emit("wm:command", {
                                        type: "MOVE_SESSION",
                                        sessionId,
                                        targetWindow: w.label,
                                        sourceWindow: "main",
                                      });
                                    },
                                  );
                                })
                              }
                              className="sor-menu-item"
                            >
                              <Monitor size={14} className="mr-2" />
                              {w.title}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  <button
                    onClick={() => act(() => onSessionSelect(sessionId))}
                    className="sor-menu-item"
                  >
                    <Maximize2 size={14} className="mr-2" /> Focus Tab
                  </button>
                  <button
                    onClick={() =>
                      act(() => {
                        window.dispatchEvent(
                          new CustomEvent("split-session", {
                            detail: { sessionId, direction: "right" },
                          }),
                        );
                      })
                    }
                    className="sor-menu-item"
                  >
                    <Columns size={14} className="mr-2" /> Split Right
                  </button>
                  <button
                    onClick={() =>
                      act(() => {
                        window.dispatchEvent(
                          new CustomEvent("split-session", {
                            detail: { sessionId, direction: "down" },
                          }),
                        );
                      })
                    }
                    className="sor-menu-item"
                  >
                    <Rows size={14} className="mr-2" /> Split Down
                  </button>
                  {tilingActive && totalTiles > 0 && onAssignSessionToSlot && (
                    <div
                      className="sor-menu-submenu"
                      data-submenu-open={tileSubmenuOpen ? "true" : "false"}
                      onMouseLeave={() => setTileSubmenuOpen(false)}
                      onBlurCapture={(event) => {
                        const next = event.relatedTarget as Node | null;
                        if (!event.currentTarget.contains(next)) {
                          setTileSubmenuOpen(false);
                        }
                      }}
                    >
                      <button
                        id={tileSubmenuTriggerId}
                        ref={tileSubmenuTriggerRef}
                        className="sor-menu-item"
                        role="menuitem"
                        aria-haspopup="menu"
                        aria-expanded={tileSubmenuOpen}
                        aria-controls={tileSubmenuPanelId}
                        onMouseEnter={() => setTileSubmenuOpen(true)}
                        onKeyDown={(event) =>
                          handleSubmenuTriggerKeyDown(
                            event,
                            setTileSubmenuOpen,
                            tileSubmenuPanelRef,
                          )
                        }
                      >
                        <LayoutGrid size={14} className="mr-2" />
                        <span className="flex-1">Move to tile</span>
                        <ChevronRight size={12} className="ml-2" />
                      </button>
                      <div
                        id={tileSubmenuPanelId}
                        ref={tileSubmenuPanelRef}
                        className="sor-menu-submenu-panel"
                        role="menu"
                        tabIndex={-1}
                        aria-label="Move to tile submenu"
                        aria-labelledby={tileSubmenuTriggerId}
                        onKeyDown={(event) =>
                          handleSubmenuPanelKeyDown(
                            event,
                            setTileSubmenuOpen,
                            tileSubmenuTriggerRef,
                          )
                        }
                      >
                        {tabLayout?.sessions.map((slot, slotIdx) => {
                          const occupying = state.sessions.find(
                            (s) => s.id === slot.sessionId,
                          );
                          const isCurrentSlot = slot.sessionId === sessionId;
                          return (
                            <button
                              key={`tile-slot-${slotIdx}`}
                              role="menuitem"
                              onClick={() => {
                                onAssignSessionToSlot(sessionId, slotIdx);
                                closeContextMenu();
                              }}
                              disabled={isCurrentSlot}
                              className={`sor-menu-item ${isCurrentSlot ? "opacity-50 pointer-events-none" : ""}`}
                              data-testid={`move-to-tile-${slotIdx}`}
                            >
                              <span className="text-[10px] mr-2 text-[var(--color-textMuted)] w-5">
                                {slotIdx + 1}/{totalTiles}
                              </span>
                              <span className="truncate flex-1">
                                {occupying?.name ?? "(empty)"}
                              </span>
                              {isCurrentSlot && (
                                <span className="text-[10px] ml-2 text-[var(--color-textMuted)]">
                                  current
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <button
                    onClick={() => handleMoveTab(sessionId, "left")}
                    className={`sor-menu-item ${isFirst ? "opacity-40 pointer-events-none" : ""}`}
                    disabled={isFirst}
                  >
                    <ArrowLeft size={14} className="mr-2" /> Move to Left
                  </button>
                  <button
                    onClick={() => handleMoveTab(sessionId, "right")}
                    className={`sor-menu-item ${isLast ? "opacity-40 pointer-events-none" : ""}`}
                    disabled={isLast}
                  >
                    <ArrowRight size={14} className="mr-2" /> Move to Right
                  </button>

                  <div className="sor-menu-divider" />

                  {/* ── Close actions ───────────────────────────── */}
                </MenuSubmenu>
                <MenuSubmenu
                  label="Close tabs"
                  icon={<XCircle size={14} className="mr-2" />}
                >
                  <button
                    onClick={() => act(() => onSessionClose(sessionId))}
                    className="sor-menu-item sor-menu-item-danger"
                  >
                    <X size={14} className="mr-2" /> Close Tab
                  </button>
                  <button
                    onClick={() => handleCloseOtherTabs(sessionId)}
                    className={`sor-menu-item sor-menu-item-danger ${!hasOtherTabs ? "opacity-40 pointer-events-none" : ""}`}
                    disabled={!hasOtherTabs}
                  >
                    <XCircle size={14} className="mr-2" /> Close Other Tabs
                  </button>
                  <button
                    onClick={() => handleCloseTabsToRight(sessionId)}
                    className={`sor-menu-item sor-menu-item-danger ${!hasTabsToRight ? "opacity-40 pointer-events-none" : ""}`}
                    disabled={!hasTabsToRight}
                  >
                    <ArrowRightFromLine size={14} className="mr-2" /> Close Tabs
                    to Right
                  </button>
                  <button
                    onClick={() => {
                      void closeMany(sessions.slice(0, sessionIndex));
                      closeContextMenu();
                    }}
                    className={`sor-menu-item sor-menu-item-danger ${!hasTabsToLeft ? "opacity-40 pointer-events-none" : ""}`}
                    disabled={!hasTabsToLeft}
                  >
                    <ArrowLeftFromLine size={14} className="mr-2" /> Close Tabs
                    to Left
                  </button>
                  {conn && (
                    <button
                      onClick={() => handleCloseSessions(connectionSessions)}
                      className="sor-menu-item sor-menu-item-danger"
                    >
                      <Link2Off size={14} className="mr-2" /> Close All from
                      This Connection ({connectionSessions.length})
                    </button>
                  )}
                  {folder && (
                    <button
                      onClick={() => handleCloseSessions(folderSessions)}
                      className="sor-menu-item sor-menu-item-danger"
                      title={`Close every tab from the folder "${folder.name}"`}
                    >
                      <FolderX size={14} className="mr-2" /> Close All in Folder
                      ({folderSessions.length})
                    </button>
                  )}
                  <button
                    onClick={() => handleCloseSessions(deadSessions)}
                    className={`sor-menu-item sor-menu-item-danger ${deadSessions.length === 0 ? "opacity-40 pointer-events-none" : ""}`}
                    disabled={deadSessions.length === 0}
                    title="Close every tab whose connection is disconnected or failed"
                  >
                    <Unplug size={14} className="mr-2" /> Close All Dead
                    Connections ({deadSessions.length})
                  </button>
                  <button
                    onClick={handleCloseAllTabs}
                    className="sor-menu-item sor-menu-item-danger"
                  >
                    <XCircle size={14} className="mr-2" /> Close All Tabs
                  </button>
                </MenuSubmenu>
              </>
            );
          })()}
      </MenuSurface>

      {/* Group label context menu */}
      <MenuSurface
        isOpen={groupContextMenu !== null}
        onClose={closeGroupContextMenu}
        position={groupContextMenu}
        className="min-w-[180px]"
        dataTestId="group-context-menu"
      >
        {groupContextMenu &&
          (() => {
            const group = tabGroups.find(
              (g) => g.id === groupContextMenu.groupId,
            );
            if (!group) return null;

            return (
              <>
                {/* Group info header */}
                <div className="px-3 py-1.5 text-[10px] text-[var(--color-textMuted)] border-b border-[var(--color-border)] flex items-center gap-1.5">
                  <span
                    className="w-2.5 h-2.5 rounded-full"
                    style={{ backgroundColor: group.color }}
                  />
                  <span className="font-medium text-[var(--color-textSecondary)]">
                    {group.name}
                  </span>
                </div>

                <button
                  onClick={() => handleStartGroupRename(group.id)}
                  className="sor-menu-item"
                >
                  <Pencil size={14} className="mr-2" /> Rename
                </button>

                {/* Change color with swatches */}
                <div className="px-3 py-2">
                  <div className="text-[10px] text-[var(--color-textMuted)] mb-1.5 flex items-center gap-1">
                    <Palette size={10} /> Change Color
                  </div>
                  <div className="flex gap-1.5 flex-wrap">
                    {GROUP_COLORS.map((c) => (
                      <button
                        key={c.value}
                        onClick={() =>
                          handleChangeGroupColor(group.id, c.value)
                        }
                        className={`w-5 h-5 rounded-full border-2 transition-transform hover:scale-110 ${
                          group.color === c.value
                            ? "border-white"
                            : "border-transparent"
                        }`}
                        style={{ backgroundColor: c.value }}
                        title={c.name}
                      />
                    ))}
                  </div>
                </div>

                <div className="sor-menu-divider" />

                <button
                  onClick={() => handleUngroupAll(group.id)}
                  className="sor-menu-item"
                >
                  <FolderMinus size={14} className="mr-2" /> Ungroup All
                </button>
                <button
                  onClick={() => handleCloseAllInGroup(group.id)}
                  className="sor-menu-item sor-menu-item-danger"
                >
                  <X size={14} className="mr-2" /> Close All in Group
                </button>
              </>
            );
          })()}
      </MenuSurface>

      {/* New Group mini-dialog */}
      {newGroupDialog && (
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/30"
          onClick={handleCancelNewGroup}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="New Tab Group"
            className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg shadow-xl p-4 min-w-[280px]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-sm font-medium text-[var(--color-text)] mb-3">
              New Tab Group
            </div>

            {/* Group name input */}
            <input
              ref={newGroupInputRef}
              type="text"
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              onKeyDown={handleNewGroupKeyDown}
              placeholder="Group name"
              className="w-full text-sm bg-[var(--color-surface)] border border-[var(--color-border)] rounded px-2 py-1.5 mb-3 outline-none focus:border-[var(--color-primary)] text-[var(--color-text)]"
            />

            {/* Color swatches */}
            <div className="text-[10px] text-[var(--color-textMuted)] mb-1.5">
              Color
            </div>
            <div className="flex gap-2 mb-4">
              {GROUP_COLORS.map((c) => (
                <button
                  key={c.value}
                  onClick={() => setNewGroupColor(c.value)}
                  className={`w-6 h-6 rounded-full border-2 transition-transform hover:scale-110 ${
                    newGroupColor === c.value
                      ? "border-white scale-110"
                      : "border-transparent"
                  }`}
                  style={{ backgroundColor: c.value }}
                  title={c.name}
                />
              ))}
            </div>

            {/* Actions */}
            <div className="flex justify-end gap-2">
              <button
                onClick={handleCancelNewGroup}
                className="px-3 py-1 text-sm text-[var(--color-textSecondary)] hover:text-[var(--color-text)] rounded transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmNewGroup}
                disabled={!newGroupName.trim()}
                className="px-3 py-1 text-sm bg-[var(--color-primary)] text-[var(--color-text)] rounded disabled:opacity-40 hover:opacity-90 transition-opacity"
              >
                Create
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
