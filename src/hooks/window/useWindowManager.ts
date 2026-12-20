/**
 * Centralized Window Manager — runs ONLY in the main window.
 *
 * Owns the canonical registry of which sessions belong to which window.
 * Detached windows send `wm:command` events; the manager processes them,
 * updates session state via dispatch, and pushes `wm:sync` back with the
 * detached window's current session data.
 */

import { useCallback, useContext, useEffect, useRef } from "react";
import { ToastContext } from "../../contexts/ToastContext";
import {
  RDP_INTERNALS_PROTOCOL,
  RDP_INTERNALS_WINDOW_MESSAGE,
  WEB_POPUP_PROTOCOL,
  WEB_POPUP_WINDOW_MESSAGE,
  CREDENTIAL_VAULT_PROTOCOL,
  CREDENTIAL_VAULT_WINDOW_MESSAGE,
} from "../../components/app/toolSession";
import { isTauri } from "@tauri-apps/api/core";
import { emitTo, listen as listenToEvent } from "@tauri-apps/api/event";
import {
  ConnectionSession,
  Connection,
  TabGroup,
} from "../../types/connection/connection";
import {
  ConnectionAction,
  ConnectionContext,
  type DatabaseAvailability,
} from "../../contexts/ConnectionContextTypes";
import {
  nativeDisplayStore,
  isNativeOriginBrowserSession,
  NATIVE_DISPLAY_COMMAND_EVENT,
} from "../../utils/session/nativeBrowserDisplay";
import { selectDetachedSessionConnections } from "../../utils/session/detachedSessionConnections";
import { DatabaseManager } from "../../utils/connection/databaseManager";
import {
  WindowId,
  WindowEntry,
  WindowRegistry,
  WindowCommand,
  WindowSessionSync,
  SessionLifecyclePatch,
  WINDOW_SESSION_CLOSE_RESULT_EVENT,
} from "../../types/windowManager";
import {
  advanceSessionLifecycleAuthority,
  applySessionLifecyclePatch,
} from "../../utils/session/sessionLifecycle";

const WINDOW_SYNC_REVISION_STORAGE_KEY =
  "sort-of-remote-ng:wm-sync-revision-high-water:v1";
const WINDOW_SYNC_REVISION_BLOCK_SIZE = 4_096;

export interface WindowSyncRevisionStore {
  readHighWater: () => string | null;
  writeHighWater: (value: string) => void;
}

const browserWindowSyncRevisionStore: WindowSyncRevisionStore = {
  readHighWater: () => {
    if (typeof window === "undefined") {
      throw new Error("wm:sync revision storage is unavailable");
    }
    return window.localStorage.getItem(WINDOW_SYNC_REVISION_STORAGE_KEY);
  },
  writeHighWater: (value) => {
    if (typeof window === "undefined") {
      throw new Error("wm:sync revision storage is unavailable");
    }
    window.localStorage.setItem(WINDOW_SYNC_REVISION_STORAGE_KEY, value);
  },
};

const parseWindowSyncRevisionHighWater = (raw: string | null): number => {
  if (raw === null) return 0;
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error("wm:sync revision high-water mark is malformed");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("wm:sync revision high-water mark is out of range");
  }
  return value;
};

/**
 * Creates a restart-safe, monotonically increasing revision allocator.
 *
 * Each main runtime reserves a block by persisting its end before returning
 * the first revision, so ordinary emissions do not synchronously write. This
 * relies on the application-enforced invariant that only one main-window
 * sender runs at a time. Sequential runtime restarts are supported; concurrent
 * competing main runtimes are not.
 */
export const createWindowSyncRevisionClock = (
  store: WindowSyncRevisionStore = browserWindowSyncRevisionStore,
  blockSize = WINDOW_SYNC_REVISION_BLOCK_SIZE,
): (() => number) => {
  let nextRevision = 0;
  let reservedThrough = 0;

  const reserveBlock = () => {
    if (!Number.isSafeInteger(blockSize) || blockSize <= 0) {
      throw new RangeError("wm:sync revision block size must be positive");
    }

    const persistedHighWater = parseWindowSyncRevisionHighWater(
      store.readHighWater(),
    );
    // Never move backwards within a live runtime if storage is externally
    // cleared or rolled back between block reservations.
    const reservationBase = Math.max(persistedHighWater, reservedThrough);
    if (reservationBase > Number.MAX_SAFE_INTEGER - blockSize) {
      throw new RangeError("wm:sync revision exceeded safe integer range");
    }

    const blockEnd = reservationBase + blockSize;
    const serializedBlockEnd = String(blockEnd);
    store.writeHighWater(serializedBlockEnd);
    if (store.readHighWater() !== serializedBlockEnd) {
      throw new Error("wm:sync revision reservation could not be verified");
    }

    nextRevision = reservationBase + 1;
    reservedThrough = blockEnd;
  };

  return () => {
    if (nextRevision === 0) reserveBlock();

    const revision = nextRevision;
    nextRevision = revision === reservedThrough ? 0 : Math.max(revision + 1, 1);
    return revision;
  };
};

// Module scope keeps an allocated block intact across hook remounts. Storage
// access remains lazy, so importing or rendering during SSR has no side effect.
const nextWindowSyncRevision = createWindowSyncRevisionClock();

interface UseWindowManagerParams {
  sessions: ConnectionSession[];
  connections: Connection[];
  tabGroups: TabGroup[];
  dispatch: React.Dispatch<ConnectionAction>;
  setActiveSessionId: (id: string | undefined) => void;
  handleSessionClose: (
    sessionId: string,
    authoritativeSession?: ConnectionSession,
  ) => Promise<boolean | void>;
  /** Called when a drop from main lands on empty space — should create a new detached window. */
  handleSessionDetach?: (sessionId: string) => void;
}

export function useWindowManager({
  sessions,
  connections,
  tabGroups,
  dispatch,
  setActiveSessionId,
  handleSessionClose,
  handleSessionDetach,
}: UseWindowManagerParams) {
  const databaseAvailability =
    useContext(ConnectionContext)?.databaseAvailability;
  const databaseAvailabilityRef = useRef(databaseAvailability);
  databaseAvailabilityRef.current = databaseAvailability;
  const delegatedGrantsRef = useRef(
    new Map<
      WindowId,
      {
        availability: DatabaseAvailability;
        handoffId: string;
        pending: ReturnType<DatabaseManager["delegateManagedDatabaseToWindow"]>;
      }
    >(),
  );
  const sessionsRef = useRef(sessions);
  const contentRevisionsRef = useRef(new Map<string, number>());
  sessionsRef.current = sessions;
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  const tabGroupsRef = useRef(tabGroups);
  tabGroupsRef.current = tabGroups;
  const detachRef = useRef(handleSessionDetach);
  detachRef.current = handleSessionDetach;

  const toastContext = useContext(ToastContext);
  const toastRef = useRef(toastContext);
  toastRef.current = toastContext;
  const refuseVaultMove = useCallback(() => {
    if (toastRef.current)
      toastRef.current.toast.warning(CREDENTIAL_VAULT_WINDOW_MESSAGE);
    else
      window.dispatchEvent(
        new CustomEvent("sorng:detach-refused", {
          detail: { reason: CREDENTIAL_VAULT_WINDOW_MESSAGE },
        }),
      );
  }, []);
  const registry = useRef<WindowRegistry>({
    windows: new Map<WindowId, WindowEntry>([
      [
        "main",
        {
          windowId: "main",
          sessionIds: [],
          activeSessionId: undefined,
          createdAt: Date.now(),
        },
      ],
    ]),
    sessionOwnership: new Map(),
  });

  // ── Keep main window's session list in sync with registry ──────────

  useEffect(() => {
    const mainRows = sessions.filter((row) => !row.layout?.isDetached);
    const mainEntry = registry.current.windows.get("main");
    if (mainEntry) mainEntry.sessionIds = mainRows.map((row) => row.id);
    for (const { id, layout } of mainRows) {
      // A native return or failed creation restores layout directly. Retire
      // the old registration before another sync can send the tab back.
      const owner = registry.current.sessionOwnership.get(id);
      if (owner && owner !== "main" && layout?.isDetached === false) {
        const previous = registry.current.windows.get(owner);
        if (previous) {
          previous.sessionIds = previous.sessionIds.filter((sid) => sid !== id);
          if (!previous.sessionIds.length) {
            registry.current.windows.delete(owner);
            delegatedGrantsRef.current.delete(owner);
          }
        }
      }
      registry.current.sessionOwnership.set(id, "main");
    }

    // Also track detached sessions
    sessions
      .filter((s) => s.layout?.isDetached && s.layout?.windowId)
      .forEach((s) => {
        const wid = s.layout!.windowId! as WindowId;
        registry.current.sessionOwnership.set(s.id, wid);
        const entry = registry.current.windows.get(wid);
        if (entry && !entry.sessionIds.includes(s.id)) {
          entry.sessionIds.push(s.id);
        }
      });
  }, [sessions]);

  // ── Push session data to a detached window ─────────────────────────

  const syncWindow = useCallback(async (windowId: WindowId) => {
    if (windowId === "main") return;
    const entry = registry.current.windows.get(windowId);
    if (!entry) {
      delegatedGrantsRef.current.delete(windowId);
      return;
    }
    const handoffId = entry.handoffId;

    const rows = sessionsRef.current;
    const index =
      entry.sessionIds.length > 1
        ? new Map(rows.map((row) => [row.id, row]))
        : null;
    const windowSessions = entry.sessionIds
      .map((id) => (index ? index.get(id) : rows.find((s) => s.id === id)))
      .filter(Boolean) as ConnectionSession[];

    const windowConns = selectDetachedSessionConnections(
      // Display-only pages keep their database, credentials and native owner
      // in main. A toolbar and geometry slot need no separate database grant.
      windowSessions.filter(
        (row) => nativeDisplayStore.get(row.id)?.target !== windowId,
      ),
      connectionsRef.current,
      databaseAvailabilityRef.current,
    );

    // Include tab groups that are relevant to this window's sessions
    const windowGroupIds = new Set(
      windowSessions.map((s) => s.tabGroupId).filter(Boolean),
    );
    const windowTabGroups = tabGroupsRef.current.filter((g) =>
      windowGroupIds.has(g.id),
    );

    try {
      // Reserve ordering before native delegation yields; an old completion
      // must never outrank a newer lock, database switch or session move.
      const syncRevision = nextWindowSyncRevision();
      const availability = databaseAvailabilityRef.current;
      let databaseGrant: WindowSessionSync["databaseGrant"] = null;
      let localDatabaseOwner: WindowSessionSync["localDatabaseOwner"] = null;
      if (
        availability?.databaseId &&
        !contentRevisionsRef.current.has(availability.databaseId)
      ) {
        // A remounted main sender must invalidate the old receiver's content
        // hint even if native delegation returns the same live grant.
        contentRevisionsRef.current.set(
          availability.databaseId,
          nextWindowSyncRevision(),
        );
      }
      const databaseContentRevision = availability?.databaseId
        ? {
            databaseId: availability.databaseId,
            revision:
              contentRevisionsRef.current.get(availability.databaseId) ?? 0,
          }
        : undefined;
      if (
        handoffId &&
        windowConns.length &&
        availability?.status === "ready" &&
        availability.databaseId
      ) {
        const database = DatabaseManager.getInstance().getCurrentDatabase();
        if (
          database?.id === availability.databaseId &&
          !database.protectionFormat
        ) {
          localDatabaseOwner = {
            databaseId: database.id,
            securityRevision: database.securityRevision ?? "",
            kind: database.isEncrypted ? "legacy-password" : "plain",
          };
          delegatedGrantsRef.current.delete(windowId);
        } else {
          try {
            let cached = delegatedGrantsRef.current.get(windowId);
            if (
              !cached ||
              cached.availability !== availability ||
              cached.handoffId !== handoffId
            ) {
              cached = {
                availability,
                handoffId,
                pending:
                  DatabaseManager.getInstance().delegateManagedDatabaseToWindow(
                    availability.databaseId,
                    windowId,
                    handoffId,
                  ),
              };
              delegatedGrantsRef.current.set(windowId, cached);
            }
            let grant;
            try {
              grant = await cached.pending;
            } catch (error) {
              if (delegatedGrantsRef.current.get(windowId) === cached)
                delegatedGrantsRef.current.delete(windowId);
              throw error;
            }
            if (
              databaseAvailabilityRef.current === availability &&
              registry.current.windows.get(windowId) === entry &&
              entry.handoffId === handoffId &&
              delegatedGrantsRef.current.get(windowId) === cached
            )
              databaseGrant = { databaseId: availability.databaseId, ...grant };
          } catch {
            // No substitute grant or source token is sent on a raced lock/close.
          }
        }
      } else delegatedGrantsRef.current.delete(windowId);
      const payload: WindowSessionSync = {
        windowId,
        handoffId,
        syncRevision,
        sessions: windowSessions,
        // Plain owners are loaded in full from native storage in the receiver;
        // never send their credential-bearing rows as handoff metadata.
        connections: databaseGrant ? windowConns : [],
        databaseGrant,
        localDatabaseOwner,
        databaseContentRevision,
        tabGroups: windowTabGroups,
        activeSessionId: entry.activeSessionId,
      };
      await emitTo(windowId, "wm:sync", payload);
    } catch {
      // A missing revision reservation must fail closed before emit. Native
      // emit failures are also expected when the target window has closed.
    }
  }, []);

  // Connection renders can precede the actual save. Only successful commits
  // advance this hint; transient transport/status syncs must not reload data.
  useEffect(() => {
    const saved = (event: Event) => {
      const databaseId = (event as CustomEvent<{ databaseId?: string }>).detail
        ?.databaseId;
      const availability = databaseAvailabilityRef.current;
      if (
        !databaseId ||
        availability?.status !== "ready" ||
        availability.databaseId !== databaseId
      )
        return;
      contentRevisionsRef.current.set(databaseId, nextWindowSyncRevision());
      for (const windowId of registry.current.windows.keys()) {
        if (
          windowId !== "main" &&
          registry.current.windows
            .get(windowId)
            ?.sessionIds.some(
              (id) => nativeDisplayStore.get(id)?.target !== windowId,
            )
        )
          void syncWindow(windowId);
      }
    };
    window.addEventListener("sorng-database-data-saved", saved);
    return () => window.removeEventListener("sorng-database-data-saved", saved);
  }, [syncWindow]);

  const releaseClosedSessionOwnership = useCallback(
    async (sessionId: string, requestedSource?: WindowId) => {
      const registeredOwner = registry.current.sessionOwnership.get(sessionId);
      const sourceWindow = requestedSource ?? registeredOwner;
      if (!sourceWindow) return;

      const sourceEntry = registry.current.windows.get(sourceWindow);
      if (sourceEntry) {
        const closedIndex = sourceEntry.sessionIds.indexOf(sessionId);
        if (closedIndex >= 0) {
          sourceEntry.sessionIds = sourceEntry.sessionIds.filter(
            (id) => id !== sessionId,
          );
          if (sourceEntry.activeSessionId === sessionId) {
            sourceEntry.activeSessionId =
              sourceEntry.sessionIds[closedIndex] ??
              sourceEntry.sessionIds[closedIndex - 1];
          }
        }
      }

      if (registeredOwner === sourceWindow) {
        registry.current.sessionOwnership.delete(sessionId);
      }
      if (sourceWindow !== "main") {
        await syncWindow(sourceWindow);
      }
    },
    [syncWindow],
  );

  // ── Sync detached windows when their sessions change ───────────────

  const prevSessionsRef = useRef(sessions);
  const prevConnectionsRef = useRef(connections);
  const prevAvailabilityRef = useRef(databaseAvailability);
  useEffect(() => {
    const prev = prevSessionsRef.current;
    prevSessionsRef.current = sessions;
    const sourceChanged =
      prevConnectionsRef.current !== connections ||
      prevAvailabilityRef.current !== databaseAvailability;
    prevConnectionsRef.current = connections;
    prevAvailabilityRef.current = databaseAvailability;

    if (registry.current.windows.size <= 1) return;
    const before = new Map(prev.map((row) => [row.id, row]));
    const after = new Map(sessions.map((row) => [row.id, row]));
    for (const [windowId, entry] of registry.current.windows) {
      if (windowId === "main") continue;
      if (
        entry.sessionIds.some(
          (id) =>
            before.get(id) !== after.get(id) ||
            (sourceChanged && nativeDisplayStore.get(id)?.target !== windowId),
        )
      ) {
        void syncWindow(windowId);
      }
    }
  }, [sessions, connections, databaseAvailability, syncWindow]);

  // ── Register a new detached window in the registry ─────────────────

  const registerWindow = useCallback(
    (windowId: WindowId, sessionIds: string[]) => {
      registry.current.windows.set(windowId, {
        windowId,
        sessionIds,
        activeSessionId: sessionIds[0],
        createdAt: Date.now(),
      });
      sessionIds.forEach((id) =>
        registry.current.sessionOwnership.set(id, windowId),
      );
    },
    [],
  );

  // ── Command handlers ───────────────────────────────────────────────

  const mergeLifecyclePatch = useCallback(
    (sessionId: string, lifecycle?: SessionLifecyclePatch) => {
      const session = sessionsRef.current.find((item) => item.id === sessionId);
      if (!session || !lifecycle || nativeDisplayStore.get(sessionId))
        return session;
      const currentOwner = registry.current.sessionOwnership.get(sessionId);
      if (
        lifecycle.writerId &&
        currentOwner &&
        lifecycle.writerId !== currentOwner
      ) {
        return session;
      }
      const merged = applySessionLifecyclePatch(session, lifecycle);
      sessionsRef.current = sessionsRef.current.map((item) =>
        item.id === sessionId ? merged : item,
      );
      dispatch({ type: "UPDATE_SESSION", payload: merged });
      return merged;
    },
    [dispatch],
  );

  const handleMoveSession = useCallback(
    async (sessionId: string, targetWindow: WindowId, insertIndex?: number) => {
      if (
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.protocol === WEB_POPUP_PROTOCOL
      ) {
        console.warn(WEB_POPUP_WINDOW_MESSAGE);
        return;
      }
      const currentOwner = registry.current.sessionOwnership.get(sessionId);
      if (!currentOwner || currentOwner === targetWindow) return;
      if (
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.protocol === CREDENTIAL_VAULT_PROTOCOL
      ) {
        refuseVaultMove();
        return;
      }

      if (
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.protocol === RDP_INTERNALS_PROTOCOL
      ) {
        console.warn(RDP_INTERNALS_WINDOW_MESSAGE);
        return;
      }

      const moving = sessionsRef.current.find((row) => row.id === sessionId);
      if (!moving || !registry.current.windows.has(targetWindow)) return;
      const display = nativeDisplayStore.get(sessionId);
      if (display) {
        if (targetWindow === "main") {
          await emitTo("main", NATIVE_DISPLAY_COMMAND_EVENT, {
            sessionId,
            action: { kind: "release" },
          });
        } else {
          toastRef.current?.toast.warning(
            "Return this browser to main before moving it again.",
          );
        }
        return;
      }
      if (currentOwner === "main" && isNativeOriginBrowserSession(moving)) {
        // Native validates the session-specific window label on every move.
        detachRef.current?.(sessionId);
        return;
      }
      if (
        registry.current.windows
          .get(targetWindow)
          ?.sessionIds.some(
            (id) => nativeDisplayStore.get(id)?.target === targetWindow,
          )
      ) {
        toastRef.current?.toast.warning(
          "This window displays a native browser. Open the tab in its own window.",
        );
        return;
      }

      // Remove from source
      const sourceEntry = registry.current.windows.get(currentOwner);
      if (sourceEntry) {
        sourceEntry.sessionIds = sourceEntry.sessionIds.filter(
          (id) => id !== sessionId,
        );
      }

      // Add to target
      const targetEntry = registry.current.windows.get(targetWindow);
      if (targetEntry) {
        if (insertIndex != null) {
          targetEntry.sessionIds.splice(insertIndex, 0, sessionId);
        } else {
          targetEntry.sessionIds.push(sessionId);
        }
        targetEntry.activeSessionId = sessionId;
      }

      // Update session's layout in main state
      const isDetached = targetWindow !== "main";
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (session) {
        const transferred = advanceSessionLifecycleAuthority(
          session,
          targetWindow,
        );
        const movedSession: ConnectionSession = {
          ...transferred,
          layout: {
            ...(transferred.layout ?? {
              x: 0,
              y: 0,
              width: 800,
              height: 600,
              zIndex: 1,
            }),
            isDetached,
            windowId: isDetached ? targetWindow : undefined,
          },
        };
        sessionsRef.current = sessionsRef.current.map((item) =>
          item.id === sessionId ? movedSession : item,
        );
        dispatch({
          type: "UPDATE_SESSION",
          payload: movedSession,
        });
      }

      // Commit registry ownership only after the lifecycle writer transfer.
      registry.current.sessionOwnership.set(sessionId, targetWindow);

      // If moving to main, activate it
      if (targetWindow === "main") {
        setActiveSessionId(sessionId);
      }

      // Sync both windows
      if (currentOwner !== "main") syncWindow(currentOwner);
      if (targetWindow !== "main") syncWindow(targetWindow);

      // Close source window if it has no remaining sessions
      if (
        currentOwner !== "main" &&
        sourceEntry &&
        sourceEntry.sessionIds.length === 0
      ) {
        try {
          const { getAllWindows } = await import("@tauri-apps/api/window");
          const windows = await getAllWindows();
          const win = windows.find((w) => w.label === currentOwner);
          if (win) await win.close();
          registry.current.windows.delete(currentOwner);
          delegatedGrantsRef.current.delete(currentOwner);
        } catch {
          /* ignore */
        }
      }
    },
    [dispatch, setActiveSessionId, syncWindow, refuseVaultMove],
  );

  const handleReattachSession = useCallback(
    (
      sessionId: string,
      terminalBuffer?: string,
      lifecycle?: SessionLifecyclePatch,
      reattachOnly = false,
    ) => {
      if (nativeDisplayStore.get(sessionId)) {
        void emitTo("main", NATIVE_DISPLAY_COMMAND_EVENT, {
          sessionId,
          action: { kind: "release" },
        }).catch(() => undefined);
        return;
      }
      // Move to main + update terminal buffer
      if (
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.protocol === WEB_POPUP_PROTOCOL
      ) {
        console.warn(WEB_POPUP_WINDOW_MESSAGE);
        return;
      }
      if (
        sessionsRef.current.find((item) => item.id === sessionId)?.protocol ===
        CREDENTIAL_VAULT_PROTOCOL
      ) {
        refuseVaultMove();
        return;
      }
      const session =
        mergeLifecyclePatch(sessionId, lifecycle) ??
        sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) return;
      if (session) {
        const mainOwnedSession = advanceSessionLifecycleAuthority(
          reattachOnly ? { ...session, reattachOnly: true } : session,
          "main",
        );
        sessionsRef.current = sessionsRef.current.map((item) =>
          item.id === sessionId ? mainOwnedSession : item,
        );
        dispatch({
          type: "UPDATE_SESSION",
          payload: {
            ...mainOwnedSession,
            terminalBuffer: terminalBuffer || mainOwnedSession.terminalBuffer,
            layout: {
              ...(mainOwnedSession.layout ?? {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
                zIndex: 1,
              }),
              isDetached: false,
              windowId: undefined,
            },
          },
        });
      }

      const currentOwner = registry.current.sessionOwnership.get(sessionId);
      if (currentOwner && currentOwner !== "main") {
        const entry = registry.current.windows.get(currentOwner);
        if (entry) {
          entry.sessionIds = entry.sessionIds.filter((id) => id !== sessionId);
          syncWindow(currentOwner);

          // Close empty windows
          if (entry.sessionIds.length === 0) {
            import("@tauri-apps/api/window")
              .then(({ getAllWindows }) =>
                getAllWindows().then((ws) => {
                  const w = ws.find((x) => x.label === currentOwner);
                  w?.close().catch(() => {});
                }),
              )
              .catch(() => {});
            registry.current.windows.delete(currentOwner);
            delegatedGrantsRef.current.delete(currentOwner);
          }
        }
      }

      registry.current.sessionOwnership.set(sessionId, "main");
      const mainEntry = registry.current.windows.get("main");
      if (mainEntry && !mainEntry.sessionIds.includes(sessionId)) {
        mainEntry.sessionIds.push(sessionId);
      }
      setActiveSessionId(sessionId);
    },
    [
      dispatch,
      mergeLifecyclePatch,
      setActiveSessionId,
      syncWindow,
      refuseVaultMove,
    ],
  );

  const handleDropOnWindow = useCallback(
    async (
      sessionId: string,
      sourceWindow: WindowId,
      screenX: number,
      screenY: number,
    ) => {
      if (
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.protocol === WEB_POPUP_PROTOCOL
      ) {
        console.warn(WEB_POPUP_WINDOW_MESSAGE);
        return;
      }
      // Find which window the cursor landed on
      try {
        const { getAllWindows } = await import("@tauri-apps/api/window");
        const windows = await getAllWindows();
        for (const win of windows) {
          if (win.label === sourceWindow) continue;
          if (!registry.current.windows.has(win.label as WindowId)) continue;
          const [pos, size] = await Promise.all([
            win.outerPosition(),
            win.outerSize(),
          ]);
          if (
            screenX >= pos.x &&
            screenX <= pos.x + size.width &&
            screenY >= pos.y &&
            screenY <= pos.y + size.height
          ) {
            // Found target window
            const targetId = win.label as WindowId;
            await handleMoveSession(sessionId, targetId);
            return;
          }
        }
        // No window found at drop location
        if (sourceWindow === "main" && detachRef.current) {
          // From main to empty space → create new detached window
          detachRef.current(sessionId);
        } else if (sourceWindow === "main") {
          // No detach handler — do nothing (session stays in main)
        } else {
          // From detached to empty space → reattach to main
          handleReattachSession(sessionId);
        }
      } catch {
        handleReattachSession(sessionId);
      }
    },
    [handleMoveSession, handleReattachSession],
  );

  const handleWindowClosing = useCallback(
    async (windowId: WindowId) => {
      const entry = registry.current.windows.get(windowId);
      if (!entry) return;

      // Reattach all sessions from closing window to main
      for (const sid of [...entry.sessionIds]) {
        handleReattachSession(sid);
      }
      registry.current.windows.delete(windowId);
      delegatedGrantsRef.current.delete(windowId);
    },
    [handleReattachSession],
  );

  const handleCommand = useCallback(
    async (cmd: WindowCommand) => {
      switch (cmd.type) {
        case "WINDOW_READY": {
          const entry = registry.current.windows.get(cmd.windowId);
          if (!entry) break;
          if (
            cmd.handoffId !== undefined &&
            (typeof cmd.handoffId !== "string" ||
              !/^[A-Za-z0-9._:-]{1,256}$/.test(cmd.handoffId))
          )
            break;
          entry.handoffId = cmd.handoffId;
          // Retry may follow a receiver-side release of a failed grant.
          delegatedGrantsRef.current.delete(cmd.windowId);
          syncWindow(cmd.windowId);
          break;
        }
        case "MOVE_SESSION":
          if (
            (registry.current.sessionOwnership.get(cmd.sessionId) ?? "main") !==
            (cmd.sourceWindow ?? "main")
          ) {
            break;
          }
          await handleMoveSession(
            cmd.sessionId,
            cmd.targetWindow,
            cmd.insertIndex,
          );
          break;
        case "CLOSE_SESSION":
          {
            const currentOwner = registry.current.sessionOwnership.get(
              cmd.sessionId,
            );
            const claimedSource =
              cmd.sourceWindow ??
              (cmd.lifecycle?.writerId as WindowId | undefined);
            if (
              currentOwner &&
              claimedSource &&
              claimedSource !== currentOwner
            ) {
              if (cmd.requestId && cmd.sourceWindow) {
                try {
                  const { emitTo } = await import("@tauri-apps/api/event");
                  await emitTo(
                    cmd.sourceWindow,
                    WINDOW_SESSION_CLOSE_RESULT_EVENT,
                    {
                      requestId: cmd.requestId,
                      sessionId: cmd.sessionId,
                      success: false,
                    },
                  );
                } catch (error) {
                  console.error(
                    "Failed to reject stale detached session close:",
                    error,
                  );
                }
              }
              break;
            }
          }
          if (cmd.requestId && cmd.sourceWindow) {
            let success = false;
            try {
              success =
                (await handleSessionClose(
                  cmd.sessionId,
                  mergeLifecyclePatch(cmd.sessionId, cmd.lifecycle),
                )) === true;
              if (success) {
                await releaseClosedSessionOwnership(
                  cmd.sessionId,
                  cmd.sourceWindow,
                );
              }
            } catch (error) {
              console.error(
                "Authoritative detached session close failed:",
                error,
              );
            }
            try {
              const { emitTo } = await import("@tauri-apps/api/event");
              await emitTo(
                cmd.sourceWindow,
                WINDOW_SESSION_CLOSE_RESULT_EVENT,
                {
                  requestId: cmd.requestId,
                  sessionId: cmd.sessionId,
                  success,
                },
              );
            } catch (error) {
              console.error(
                "Failed to acknowledge detached session close:",
                error,
              );
            }
          } else {
            const success =
              (await handleSessionClose(
                cmd.sessionId,
                mergeLifecyclePatch(cmd.sessionId, cmd.lifecycle),
              )) === true;
            if (success) {
              await releaseClosedSessionOwnership(cmd.sessionId);
            }
          }
          break;
        case "REATTACH_SESSION":
          if (
            (registry.current.sessionOwnership.get(cmd.sessionId) ?? "main") !==
            (cmd.sourceWindow ??
              (cmd.lifecycle?.writerId as WindowId | undefined) ??
              "main")
          ) {
            break;
          }
          handleReattachSession(
            cmd.sessionId,
            cmd.terminalBuffer,
            cmd.lifecycle,
          );
          break;
        case "SYNC_SESSION_LIFECYCLE":
          mergeLifecyclePatch(cmd.sessionId, cmd.lifecycle);
          break;
        case "REORDER_SESSIONS": {
          const entry = registry.current.windows.get(cmd.windowId);
          if (entry) {
            entry.sessionIds = cmd.sessionIds;
            if (cmd.windowId !== "main") syncWindow(cmd.windowId);
          }
          break;
        }
        case "WINDOW_CLOSING":
          await handleWindowClosing(cmd.windowId);
          break;
        case "SET_ACTIVE_SESSION": {
          const entry = registry.current.windows.get(cmd.windowId);
          if (entry) entry.activeSessionId = cmd.sessionId;
          break;
        }
        case "DROP_ON_WINDOW":
          if (
            (registry.current.sessionOwnership.get(cmd.sessionId) ?? "main") !==
            cmd.sourceWindow
          ) {
            break;
          }
          await handleDropOnWindow(
            cmd.sessionId,
            cmd.sourceWindow,
            cmd.screenX,
            cmd.screenY,
          );
          break;
        case "RENAME_SESSION": {
          const session = sessionsRef.current.find(
            (s) => s.id === cmd.sessionId,
          );
          if (session)
            dispatch({
              type: "UPDATE_SESSION",
              payload: { ...session, name: cmd.name },
            });
          break;
        }
        case "RECONNECT_SESSION": {
          // Close then reconnect via detach handler
          const session = sessionsRef.current.find(
            (s) => s.id === cmd.sessionId,
          );
          if (session) {
            await handleSessionClose(cmd.sessionId);
            const conn = connectionsRef.current.find(
              (c) => c.id === session.connectionId,
            );
            if (conn) {
              // Dispatch a custom event that App.tsx listens for
              window.dispatchEvent(
                new CustomEvent("wm-reconnect", {
                  detail: { connectionId: conn.id },
                }),
              );
            }
          }
          break;
        }
        case "DUPLICATE_SESSION": {
          const session = sessionsRef.current.find(
            (s) => s.id === cmd.sessionId,
          );
          if (session) {
            window.dispatchEvent(
              new CustomEvent("wm-duplicate-session", {
                detail: { sessionId: cmd.sessionId },
              }),
            );
          }
          break;
        }
        case "REVEAL_IN_SIDEBAR":
          window.dispatchEvent(
            new CustomEvent("reveal-connection", {
              detail: { connectionId: cmd.connectionId },
            }),
          );
          break;
      }
    },
    [
      syncWindow,
      handleMoveSession,
      handleSessionClose,
      handleReattachSession,
      handleWindowClosing,
      handleDropOnWindow,
      mergeLifecyclePatch,
      releaseClosedSessionOwnership,
      dispatch,
    ],
  );

  // ── Listen for commands from detached windows ──────────────────────

  const handleCommandRef = useRef(handleCommand);
  handleCommandRef.current = handleCommand;

  useEffect(() => {
    if (typeof isTauri !== "function" || !isTauri()) return;
    let unlisten: (() => void) | null = null;
    let mounted = true;

    import("@tauri-apps/api/event")
      .then(({ listen }) => {
        listen<WindowCommand>("wm:command", (event) => {
          handleCommandRef.current(event.payload);
        }).then((fn) => {
          if (mounted) unlisten = fn;
          else fn();
        });
      })
      .catch(() => {});

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  // ── Listen for "connect in window" events ────────────────────────────
  // These are emitted by the connection tree context menu when the user
  // chooses "Connect in New Window" or "Connect in Window > X".

  useEffect(() => {
    if (typeof isTauri !== "function" || !isTauri()) return;
    const cleanups: Array<() => void> = [];
    let mounted = true;
    const retainCleanup = (unlisten: () => void) => {
      if (mounted) cleanups.push(unlisten);
      else unlisten();
    };

    // The connection flow supplies the exact session it created. Never poll
    // by saved connection id: a rejected request must not retain an intent
    // capable of detaching a different session opened later.
    void listenToEvent<{ sessionId: string }>(
      "connect-in-new-window",
      (event) => {
        const { sessionId } = event.payload;
        const session = sessionsRef.current.find(
          (candidate) =>
            candidate.id === sessionId && !candidate.layout?.isDetached,
        );
        if (session) detachRef.current?.(session.id);
      },
    )
      .then(retainCleanup)
      .catch(() => {});

    // Connect in specific window: move that same exact session once.
    void listenToEvent<{ sessionId: string; targetWindow: string }>(
      "connect-in-window",
      (event) => {
        const { sessionId, targetWindow } = event.payload;
        const session = sessionsRef.current.find(
          (candidate) =>
            candidate.id === sessionId && !candidate.layout?.isDetached,
        );
        if (session) {
          void handleMoveSession(session.id, targetWindow as WindowId);
        }
      },
    )
      .then(retainCleanup)
      .catch(() => {});

    return () => {
      mounted = false;
      cleanups.forEach((fn) => fn());
    };
  }, [handleMoveSession]);

  // ── Periodic orphan detection ──────────────────────────────────────

  useEffect(() => {
    if (typeof isTauri !== "function" || !isTauri()) return;
    const interval = setInterval(async () => {
      if (registry.current.windows.size <= 1) return;
      const candidates = [...registry.current.windows];
      try {
        const { getAllWindows } = await import("@tauri-apps/api/window");
        const openWindows = new Set(
          (await getAllWindows()).map((w) => w.label),
        );
        for (const [windowId, entry] of candidates) {
          if (
            windowId === "main" ||
            registry.current.windows.get(windowId) !== entry ||
            Date.now() - entry.createdAt < 2000
          )
            continue;
          if (!openWindows.has(windowId)) {
            // Window crashed or was force-closed — reattach orphans
            for (const sid of [...entry.sessionIds]) {
              if (registry.current.sessionOwnership.get(sid) === windowId)
                handleReattachSession(sid);
            }
            registry.current.windows.delete(windowId);
            delegatedGrantsRef.current.delete(windowId);
          }
        }
      } catch {
        /* ignore */
      }
    }, 10000);
    return () => clearInterval(interval);
  }, [handleReattachSession]);

  return {
    registry,
    registerWindow,
    syncWindow,
    detachRef,
    reattachSession: handleReattachSession,
  };
}
