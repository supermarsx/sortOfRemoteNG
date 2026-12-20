import React, {
  useReducer,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { markUserClose } from "../utils/session/closeIntent";
import {
  DatabaseManager,
  type DatabaseDataTarget,
} from "../utils/connection/databaseManager";
import { registerCloudSyncDatabaseBarrier } from "../utils/services/cloudSyncDatabaseBarrier";
import {
  assertArchiveDependencyRefresh,
  mergeArchiveDependencyRows,
} from "../utils/connection/archiveDependencyRefresh";
import {
  applyBrowserSessionProjection,
  browserSessionProjectionKey,
} from "../utils/connection/browserSessionProjection";
import {
  useBrowserSessionProjection,
  type BrowserSessionProjectionOwner,
} from "../hooks/connection/useBrowserSessionProjection";
import { notifyBrowserSessionProjectionChange } from "../utils/services/browserSessionProjectionEvents";
import { StorageData } from "../utils/storage/storage";
import { activateConnectionNotes } from "../utils/storage/connectionNotesVault";
import { generateId } from "../utils/core/id";
import { uniqueSessionsById } from "../utils/session/uniqueSessions";
import {
  archiveConnections,
  emptyRecycleBin,
  expiredRecycleBinIds,
  normalizeRecycleBin,
  normalizeRecycleBinPolicy,
  recycleBinRows,
  restoreRecycledConnections,
  selectedRecycleBinIds,
  RECYCLE_BIN_PURGE_WARNING,
} from "../utils/connection/recycleBin";
import type {
  ConnectionRecycleBinApi,
  DatabaseRecycleBin,
  RecycleBinOutcome,
  RecycleBinPolicy,
  RecycleBinReview,
  RecycleBinScope,
} from "../types/connection/recycleBin";
import { SettingsManager } from "../utils/settings/settingsManager";
import type {
  DatabaseAutomationApi,
  DatabaseAutomationScope,
} from "../types/recording/automationLibrary";
import { watchLibraryUpdates } from "../utils/recording/libraryUpdates";
import { normalizeDatabaseAutomationLibrary } from "../utils/recording/automationLibraryValidation";
import type {
  DatabaseDocumentStore,
  DocumentScope,
} from "../types/documents/document";
import { normalizeDatabaseDocuments } from "../utils/documents/validation";
import { verifyDocumentAttachments } from "../utils/documents/documentAttachments";
import type { DatabaseSettingsApi } from "../types/settings/databaseSettings";
import {
  normalizeDatabaseSettings,
  assertDocumentTypesAllowedForChange,
} from "../utils/documents/documentTypePolicy";
import type {
  DatabaseCredentialScope,
  DatabaseCredentialSnapshot,
  DatabaseCredentialVault,
  DatabaseCredentialVaultApi,
} from "../types/security/databaseCredentialVault";
import {
  applyDatabaseCredentialChanges,
  databaseCredentialMetadata,
  normalizeConnectionCredentialSource,
  normalizeDatabaseCredentialVault,
  selectDatabaseCredentialFacets,
  VaultReviewExpiredError,
} from "../utils/security/databaseCredentialVault";
import { runtimeCredentialTargetKey } from "../utils/security/runtimeCredentialVault";
import { AutomationLibraryAccessError } from "../utils/recording/automationLibraryAccess";
import {
  normalizeDatabaseVaultArchive,
  prepareVaultArchiveConnection,
  prepareVaultArchiveImport,
} from "../utils/security/vaultArchive";
import { getInvoke } from "../utils/tauri/invoke";
import {
  ConnectionState,
  ConnectionAction,
  ConnectionContext,
  type ConnectionContextType,
  type DatabaseAvailability,
  type DispatchAndFlushOptions,
} from "./ConnectionContextTypes";
import { Connection, ConnectionSession } from "../types/connection/connection";
import {
  diffConnection,
  formatConnectionDiff,
} from "../utils/connection/diffConnection";
import { normalizeAdvancedProtocolConnection } from "../utils/connection/normalizeAdvancedProtocolConnection";
import {
  normalizeHttpAutomation,
  normalizeSshQuickActions,
} from "../utils/connection/sessionQuickActions";
import { applyTrustedRedirectChanges } from "../utils/security/trustedRedirectManagement";
import { clearDeletedConnectionBrowserData } from "../utils/connection/clearDeletedConnectionBrowserData";
import { resolveDefaultTabGroup } from "../utils/session/resolveDefaultTabGroup";
import { createValueStore, type ValueStore } from "./valueStore";
import { ConnectionStoreContext } from "./connectionStoreContext";
import { getQuickConnectConnection } from "../utils/session/runtimeConnectionRegistry";
import {
  mergeLocalSessionUpdate,
  reconcileSessionLifecycleSnapshot,
} from "../utils/session/sessionLifecycle";

const initialState: ConnectionState = {
  connections: [],
  sessions: [],
  selectedConnection: null,
  selectedConnectionIds: new Set(),
  filter: {
    searchTerm: "",
    protocols: [],
    tags: [],
    colorTags: [],
    showRecent: false,
    showFavorites: false,
    sortBy: "custom",
    sortDirection: "asc",
  },
  isLoading: false,
  sidebarCollapsed: false,
  tabGroups: [],
};

/** Both active loads and restored archives use the same runtime boundary. */
function normalizeLoadedConnection(connection: Connection): Connection {
  // Connection timestamps are persisted strings, not runtime Dates. Preserve
  // their exact evidence: parsing an unzoned legacy value assigns this device's
  // timezone, and replacing missing/invalid values with now invents an edit.
  // Even canonicalizing an explicit offset here changes the content hash on an
  // unrelated save. New edits use UTC; loading/restoring must not rewrite dates.
  return normalizeAdvancedProtocolConnection(connection);
}

/** Flatten the connection tree into an ordered list of IDs for range-select. */
function flattenConnectionIds(connections: Connection[]): string[] {
  const result: string[] = [];
  const roots = connections.filter((c) => !c.parentId);
  const childrenOf = (parentId: string) =>
    connections.filter((c) => c.parentId === parentId);
  const walk = (items: Connection[]) => {
    for (const item of items) {
      result.push(item.id);
      if (item.isGroup) walk(childrenOf(item.id));
    }
  };
  walk(roots);
  return result;
}

export interface SessionSnapshotReconciliationDiagnostics {
  indexedSessions: number;
  lookupSessions: number;
  matchedSessions: number;
}

/**
 * Reconciles a full session snapshot in O(current + incoming) time while
 * preserving the incoming snapshot's ordering and lifecycle merge semantics.
 */
// Exported for deterministic reducer scalability coverage.
// eslint-disable-next-line react-refresh/only-export-components, react/only-export-components
export const reconcileSessionSnapshot = (
  currentSessions: readonly ConnectionSession[],
  incomingSessions: readonly ConnectionSession[],
  onDiagnostics?: (
    diagnostics: SessionSnapshotReconciliationDiagnostics,
  ) => void,
): ConnectionSession[] => {
  const currentById = new Map<string, ConnectionSession>();
  let indexedSessions = 0;
  for (const session of currentSessions) {
    indexedSessions++;
    // Session ids are unique in application state. Keeping the first entry also
    // exactly matches the previous Array.find behavior for malformed snapshots.
    if (!currentById.has(session.id)) currentById.set(session.id, session);
  }
  let lookupSessions = 0;
  let matchedSessions = 0;
  const reconciled = incomingSessions.map((incoming) => {
    lookupSessions++;
    const current = currentById.get(incoming.id);
    if (!current) return incoming;
    matchedSessions++;
    const reconciled = reconcileSessionLifecycleSnapshot(current, incoming);
    // A previously ownerless tool may have been explicitly bound in its
    // owning window. Carry that first authoritative owner across window moves;
    // a nonempty existing owner remains immutable even in newer snapshots.
    const ownerDatabaseId = current.ownerDatabaseId || incoming.ownerDatabaseId;
    return reconciled.ownerDatabaseId === ownerDatabaseId
      ? reconciled
      : { ...reconciled, ownerDatabaseId };
  });
  onDiagnostics?.({
    indexedSessions,
    lookupSessions,
    matchedSessions,
  });
  return reconciled;
};

// Exported for deterministic reducer regression coverage.
// eslint-disable-next-line react-refresh/only-export-components, react/only-export-components
export const connectionReducer = (
  state: ConnectionState,
  action: ConnectionAction,
): ConnectionState => {
  switch (action.type) {
    case "SET_CONNECTIONS":
      // Replace all connections with a new list
      return {
        ...state,
        connections: action.payload.map((connection) =>
          normalizeAdvancedProtocolConnection(connection),
        ),
      };
    case "ADD_CONNECTION":
      // Append a new connection to the list
      return {
        ...state,
        connections: [
          ...state.connections,
          normalizeAdvancedProtocolConnection(action.payload),
        ],
      };
    case "UPDATE_CONNECTION": {
      // Update an existing connection by id
      const normalizedConnection = normalizeAdvancedProtocolConnection(
        action.payload,
      );
      return {
        ...state,
        connections: state.connections.map((conn) =>
          conn.id === normalizedConnection.id ? normalizedConnection : conn,
        ),
      };
    }
    case "CONFIRM_CONNECTION_NAMES": {
      const changes = new Map(
        action.payload.changes.map((change) => [change.id, change]),
      );
      let renamed = false;
      const sessions = state.sessions.map((session) => {
        if (session.ownerDatabaseId !== action.payload.databaseId)
          return session;
        const change = changes.get(session.connectionId);
        if (
          !change ||
          session.name !== change.previous ||
          session.name === change.name
        )
          return session;
        renamed = true;
        return { ...session, name: change.name };
      });
      return renamed ? { ...state, sessions } : state;
    }
    case "UPDATE_HTTP_TRUSTED_REDIRECTS":
      return {
        ...state,
        connections: applyTrustedRedirectChanges(
          state.connections,
          action.payload.changes,
        ),
      };
    case "DELETE_CONNECTION":
    case "RECYCLE_CONNECTIONS": {
      const operation =
        action.type === "RECYCLE_CONNECTIONS"
          ? action.payload
          : {
              ids: [action.payload],
              now: Date.now(),
              operationId: `legacy-${Date.now()}`,
            };
      const next = archiveConnections(
        state.connections,
        state.recycleBinData ?? emptyRecycleBin(),
        operation.ids,
        operation.now,
        operation.operationId,
      );
      if (!next.archived) return state;
      const liveIds = new Set(
        next.connections.map((connection) => connection.id),
      );
      return {
        ...state,
        connections: next.connections,
        recycleBinData: next.bin,
        selectedConnection:
          state.selectedConnection && liveIds.has(state.selectedConnection.id)
            ? state.selectedConnection
            : null,
        selectedConnectionIds: new Set(
          [...state.selectedConnectionIds].filter((id) => liveIds.has(id)),
        ),
      };
    }
    case "SET_RECYCLE_BIN":
      return { ...state, recycleBinData: action.payload };
    case "APPLY_RECYCLE_BIN": {
      const live = new Map(
        action.payload.connections.map((connection) => [
          connection.id,
          connection,
        ]),
      );
      return {
        ...state,
        connections: action.payload.connections,
        recycleBinData: action.payload.bin,
        selectedConnection: state.selectedConnection
          ? (live.get(state.selectedConnection.id) ?? null)
          : null,
        selectedConnectionIds: new Set(
          [...state.selectedConnectionIds].filter((id) => live.has(id)),
        ),
      };
    }
    case "SELECT_CONNECTION":
      // Track the currently selected connection (clears multi-select)
      return {
        ...state,
        selectedConnection: action.payload,
        selectedConnectionIds: action.payload
          ? new Set([action.payload.id])
          : new Set(),
      };
    case "TOGGLE_SELECT_CONNECTION": {
      const { id, ctrl, shift } = action.payload;
      const conn = state.connections.find((c) => c.id === id) ?? null;
      if (shift && state.selectedConnection) {
        // Range select: select all connections between the anchor and target
        // Build a flat ordered list of visible connection IDs
        const flatIds = flattenConnectionIds(state.connections);
        const anchorIdx = flatIds.indexOf(state.selectedConnection.id);
        const targetIdx = flatIds.indexOf(id);
        if (anchorIdx !== -1 && targetIdx !== -1) {
          const start = Math.min(anchorIdx, targetIdx);
          const end = Math.max(anchorIdx, targetIdx);
          const rangeIds = new Set(flatIds.slice(start, end + 1));
          // Merge with existing selection if Ctrl is also held
          const merged = ctrl
            ? new Set([...state.selectedConnectionIds, ...rangeIds])
            : rangeIds;
          return { ...state, selectedConnectionIds: merged };
        }
        return state;
      }
      if (ctrl) {
        // Toggle individual
        const next = new Set(state.selectedConnectionIds);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return {
          ...state,
          selectedConnection: conn,
          selectedConnectionIds: next,
        };
      }
      // Plain click — single select
      return {
        ...state,
        selectedConnection: conn,
        selectedConnectionIds: conn ? new Set([conn.id]) : new Set(),
      };
    }
    case "CLEAR_SELECTION":
      return {
        ...state,
        selectedConnection: null,
        selectedConnectionIds: new Set(),
      };
    case "SET_FILTER":
      // Update connection list filters
      return { ...state, filter: { ...state.filter, ...action.payload } };
    case "ADD_SESSION": {
      // Explicit session > connection > nearest ancestor folder. Missing group
      // references are skipped, and existing tabs/child records remain untouched.
      const tabGroupId = resolveDefaultTabGroup(
        action.payload.connectionId,
        state.connections,
        state.tabGroups,
        action.payload.tabGroupId,
      );
      const session =
        tabGroupId === action.payload.tabGroupId
          ? action.payload
          : { ...action.payload, tabGroupId };
      // Idempotent upsert: racing restore/adopt/reconnect paths may dispatch
      // ADD_SESSION for an id that is already present. Merge in place rather
      // than creating a second entry (duplicate React keys / double render).
      const existingIndex = state.sessions.findIndex(
        (item) => item.id === session.id,
      );
      if (existingIndex >= 0) {
        const current = state.sessions[existingIndex];
        const sessions = state.sessions.slice();
        sessions[existingIndex] = {
          ...mergeLocalSessionUpdate(current, session),
          ownerDatabaseId: current.ownerDatabaseId || session.ownerDatabaseId,
        };
        return { ...state, sessions };
      }
      return { ...state, sessions: [...state.sessions, session] };
    }
    case "UPDATE_SESSION":
      return {
        ...state,
        sessions: state.sessions.map((session) =>
          session.id === action.payload.id
            ? {
                ...mergeLocalSessionUpdate(session, action.payload),
                ownerDatabaseId: session.ownerDatabaseId,
              }
            : session,
        ),
      };
    case "BIND_TOOL_DATABASE_OWNER":
      return {
        ...state,
        sessions: state.sessions.map((session) =>
          session.id === action.payload.sessionId &&
          session.protocol.startsWith("tool:") &&
          !(
            session.protocol === "tool:documents" &&
            session.documentsWorkspace?.scope === "app"
          ) &&
          !session.ownerDatabaseId
            ? { ...session, ownerDatabaseId: action.payload.databaseId }
            : session,
        ),
      };
    case "REMOVE_SESSION":
      // Drop a session from the list
      return {
        ...state,
        sessions: state.sessions.filter(
          (session) => session.id !== action.payload,
        ),
      };
    case "SET_SESSIONS":
      // Full main-window snapshots may arrive after a detached viewer already
      // acquired a newer native actor/VPN binding. Reconcile by lifecycle
      // revision instead of last-write-wins replacement.
      return {
        ...state,
        sessions: uniqueSessionsById(
          reconcileSessionSnapshot(state.sessions, action.payload),
        ),
      };
    case "REORDER_SESSIONS":
      // Reorder sessions by moving from one index to another
      const { fromIndex, toIndex } = action.payload;
      const sessions = [...state.sessions];
      const [movedSession] = sessions.splice(fromIndex, 1);
      sessions.splice(toIndex, 0, movedSession);
      return { ...state, sessions };
    case "SET_LOADING":
      // Toggle loading indicator
      return { ...state, isLoading: action.payload };
    case "TOGGLE_SIDEBAR":
      // Collapse or expand the sidebar
      return { ...state, sidebarCollapsed: !state.sidebarCollapsed };
    case "SET_SIDEBAR_COLLAPSED":
      return { ...state, sidebarCollapsed: action.payload };
    case "ADD_TAB_GROUP":
      return { ...state, tabGroups: [...state.tabGroups, action.payload] };
    case "UPDATE_TAB_GROUP":
      return {
        ...state,
        tabGroups: state.tabGroups.map((g) =>
          g.id === action.payload.id ? action.payload : g,
        ),
      };
    case "REMOVE_TAB_GROUP":
      return {
        ...state,
        tabGroups: state.tabGroups.filter((g) => g.id !== action.payload),
        sessions: state.sessions.map((s) =>
          s.tabGroupId === action.payload ? { ...s, tabGroupId: undefined } : s,
        ),
      };
    case "SET_TAB_GROUPS":
      return { ...state, tabGroups: action.payload };
    default:
      return state;
  }
};

/**
 * Provides connection state and helper actions to descendant components.
 */
export const ConnectionProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [state, baseDispatch] = useReducer(connectionReducer, initialState);
  const databaseManager = useMemo(() => DatabaseManager.getInstance(), []);
  const settingsManager = useMemo(() => SettingsManager.getInstance(), []);
  // Track whether data has been loaded to prevent overwriting on initial mount
  const hasLoadedRef = useRef(false);
  // Detached viewers may start with session snapshots, but once an owning
  // database is unloaded no late snapshot/edit may restore its private rows.
  const databaseRowsRevokedRef = useRef(false);
  // Track if this is the first render to skip auto-save on mount
  const isInitialMountRef = useRef(true);
  const mountedRef = useRef(true);
  // The database that owns the connection rows currently rendered by this
  // provider. This deliberately does not follow DatabaseManager.currentDatabase
  // during an in-flight switch.
  const activeDatabaseTargetRef = useRef<DatabaseDataTarget | null>(null);
  const loadGenerationRef = useRef(0);
  const reloadUnlockedDatabaseRef = useRef<(databaseId: string) => void>(
    () => {},
  );
  const saveGenerationRef = useRef(0);
  const durableConnectionsRef = useRef<readonly Connection[]>([]);
  const revisionWaitersRef = useRef(
    new Set<{
      generation: number;
      revision: number;
      resolve: () => void;
      reject: (error: unknown) => void;
    }>(),
  );
  const settleRevisionWaiters = useCallback((error?: unknown) => {
    for (const waiter of revisionWaitersRef.current) {
      if (waiter.generation !== saveGenerationRef.current) {
        revisionWaitersRef.current.delete(waiter);
        waiter.reject(
          new Error(
            "The owning database changed before this save was confirmed.",
          ),
        );
      } else if (waiter.revision <= persistedRevisionRef.current) {
        revisionWaitersRef.current.delete(waiter);
        waiter.resolve();
      } else if (error !== undefined) {
        revisionWaitersRef.current.delete(waiter);
        waiter.reject(error);
      }
    }
  }, []);

  // Stable live snapshot used by logging and persistence callbacks.
  const stateRef = useRef(state);
  const connectionsRef = useRef(state.connections);
  const recycleBinRef = useRef(state.recycleBinData ?? emptyRecycleBin());
  const loadedStorageRef = useRef<StorageData | null>(null);
  const browserProjectionRefreshRef = useRef<Promise<{
    changed: boolean;
  }> | null>(null);
  const automationBusyRef = useRef(false);
  const cloudSyncBusyRef = useRef(false);
  // Editor saves wait for an upload fence instead of being dropped by it.
  const cloudSyncReleaseWaitersRef = useRef(new Set<() => void>());
  const releaseCloudSyncFence = useCallback(() => {
    cloudSyncBusyRef.current = false;
    const waiters = [...cloudSyncReleaseWaitersRef.current];
    cloudSyncReleaseWaitersRef.current.clear();
    for (const wake of waiters) wake();
  }, []);
  // Set by the dispatch wrapper when a fence discards a row mutation, so
  // an awaited save can never report a dropped edit as saved.
  const lastDispatchFencedRef = useRef(false);
  const dependencyRepairRef = useRef<Promise<void> | null>(null);
  const automationFaultRef = useRef(false);
  const documentsBusyRef = useRef(false);
  const documentsFaultRef = useRef(false);
  const databaseSettingsBusyRef = useRef(false);
  const databaseSettingsFaultRef = useRef(false);
  const [databaseSettingsChangeRevision, setDatabaseSettingsChangeRevision] =
    useState(0);
  const vaultBusyRef = useRef(false);
  const vaultFaultRef = useRef(false);
  const vaultReviewsRef = useRef(
    new Map<
      string,
      {
        scope: DatabaseCredentialScope;
        data: DatabaseCredentialVault;
        target: DatabaseDataTarget;
        connectionRevision: number;
      }
    >(),
  );
  const [vaultChangeRevision, setVaultChangeRevision] = useState(0);
  const [documentsChangeRevision, setDocumentsChangeRevision] = useState(0);
  const [automationChangeRevision, setAutomationChangeRevision] = useState(0);
  const updates = useRef<ReturnType<typeof watchLibraryUpdates>>(undefined);
  useEffect(() => {
    const subscription = watchLibraryUpdates(() =>
      setAutomationChangeRevision((value) => value + 1),
    );
    updates.current = subscription;
    return () => {
      updates.current = undefined;
      subscription?.close();
    };
  }, []);
  const recycleReviewsRef = useRef(
    new Map<
      string,
      { review: RecycleBinReview; ids: string[]; deadline: number }
    >(),
  );
  const recycleBusyRef = useRef(false);
  const [recycleBusy, setRecycleBusy] = useState(false);
  const [recycleAccessGeneration, setRecycleAccessGeneration] = useState(0);
  const recycleLoadingRef = useRef(false);
  const [recycleLoading, setRecycleLoading] = useState(false);
  const [persistence, setPersistence] = useState({
    dirty: false,
    saving: false,
    error: null as string | null,
  });
  const dirtyRevisionRef = useRef(0);
  const persistedRevisionRef = useRef(0);
  const pendingSnapshotRef = useRef<{
    revision: number;
    data: StorageData;
    target: DatabaseDataTarget;
  } | null>(null);
  const availabilityGenerationRef = useRef(0);
  const [databaseAvailability, setDatabaseAvailability] =
    useState<DatabaseAvailability>(() => {
      const databaseId = databaseManager.getCurrentDatabase()?.id;
      return {
        status: databaseId ? "loading" : "none",
        databaseId,
        generation: 0,
      };
    });
  const databaseAvailabilityRef = useRef(databaseAvailability);
  databaseAvailabilityRef.current = databaseAvailability;
  const publishDatabaseAvailability = useCallback(
    (requestedStatus?: "loading" | "error") => {
      const databaseId = databaseManager.getCurrentDatabase()?.id;
      let status: DatabaseAvailability["status"] = "none";
      if (databaseId) {
        const access = databaseManager.getDatabaseAccessState?.(databaseId);
        if (access && access.status !== "ready") status = "suspended";
        else if (requestedStatus) status = requestedStatus;
        else if (
          hasLoadedRef.current &&
          !recycleLoadingRef.current &&
          activeDatabaseTargetRef.current?.databaseId === databaseId
        ) {
          try {
            activeDatabaseTargetRef.current.assertAccessible?.();
            status = "ready";
          } catch {
            status = "suspended";
          }
        } else status = "loading";
      }
      const available: DatabaseAvailability = {
        status,
        databaseId,
        generation: ++availabilityGenerationRef.current,
      };
      databaseAvailabilityRef.current = available;
      setDatabaseAvailability(available);
    },
    [databaseManager],
  );

  stateRef.current = state;
  connectionsRef.current = state.connections;
  recycleBinRef.current = state.recycleBinData ?? emptyRecycleBin();

  useEffect(
    () =>
      databaseManager.onDatabaseAccessChange?.((access) => {
        if (access.databaseId !== databaseManager.getCurrentDatabase()?.id)
          return;
        recycleReviewsRef.current.clear();
        vaultReviewsRef.current.clear();
        loadGenerationRef.current += 1;
        // Suspension masks the bin and invalidates reviews without discarding the
        // provider's recoverable dirty data. Global close/switch clears it below.
        setRecycleAccessGeneration((generation) => generation + 1);
        publishDatabaseAvailability();
        if (access.status === "ready" && access.reason === "unlocked")
          reloadUnlockedDatabaseRef.current(access.databaseId);
      }),
    [databaseManager, publishDatabaseAvailability],
  );

  const clearDatabaseRows = useCallback(() => {
    databaseRowsRevokedRef.current = true;
    const lostUnsaved = dirtyRevisionRef.current > persistedRevisionRef.current;
    loadGenerationRef.current += 1;
    saveGenerationRef.current += 1;
    settleRevisionWaiters();
    durableConnectionsRef.current = [];
    setRecycleAccessGeneration((generation) => generation + 1);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    saveLoopRef.current = null;
    activeDatabaseTargetRef.current = null;
    pendingSnapshotRef.current = null;
    hasLoadedRef.current = false;
    recycleLoadingRef.current = false;
    setRecycleLoading(false);
    dirtyRevisionRef.current = 0;
    persistedRevisionRef.current = 0;
    tabGroupSavePendingRef.current = false;
    connectionsRef.current = [];
    tabGroupsRef.current = [];
    recycleBinRef.current = emptyRecycleBin();
    loadedStorageRef.current = null;
    automationFaultRef.current = false;
    documentsFaultRef.current = false;
    databaseSettingsFaultRef.current = false;
    vaultFaultRef.current = false;
    vaultReviewsRef.current.clear();
    recycleReviewsRef.current.clear();
    stateRef.current = {
      ...stateRef.current,
      connections: [],
      tabGroups: [],
      selectedConnection: null,
      selectedConnectionIds: new Set(),
      recycleBinData: recycleBinRef.current,
    };
    baseDispatch({ type: "SET_CONNECTIONS", payload: [] });
    baseDispatch({ type: "SET_TAB_GROUPS", payload: [] });
    baseDispatch({ type: "CLEAR_SELECTION" });
    baseDispatch({ type: "SELECT_CONNECTION", payload: null });
    baseDispatch({ type: "SET_RECYCLE_BIN", payload: recycleBinRef.current });
    setPersistence({
      dirty: false,
      saving: false,
      error: lostUnsaved
        ? "Database closed before pending changes could be saved. Decrypted pending data was cleared; it was not persisted."
        : null,
    });
    publishDatabaseAvailability();
  }, [publishDatabaseAvailability, settleRevisionWaiters]);

  useLayoutEffect(() => {
    const unsubscribe = databaseManager.onCurrentDatabaseChange((change) => {
      // Event payloads can outlive their selection (including reentrant
      // close listeners). The manager is the authority for the visible tree.
      const database = databaseManager.getCurrentDatabase();
      // An unrelated database being created/unlocked is not a new lease for
      // the current tree or its open tool drafts.
      if (
        database &&
        database.id === databaseAvailabilityRef.current.databaseId &&
        change.databaseId !== database.id
      )
        return;
      if (
        !database &&
        !activeDatabaseTargetRef.current &&
        !hasLoadedRef.current &&
        !recycleLoadingRef.current
      ) {
        // Detached windows can carry session-only connection snapshots. They
        // never make the tree available and are not an unloaded owner payload.
        publishDatabaseAvailability();
        return;
      }
      const changedOwner =
        !!database &&
        !!activeDatabaseTargetRef.current &&
        database.id !== activeDatabaseTargetRef.current.databaseId;
      if (changedOwner || !database) {
        clearDatabaseRows();
        return;
      }
      if (
        change.reason !== "security-change" ||
        database.id !== activeDatabaseTargetRef.current?.databaseId
      ) {
        publishDatabaseAvailability();
        return;
      }
      const target = databaseManager.captureCurrentDatabaseDataTarget();
      if (!target || target.databaseId !== database.id) return;
      activeDatabaseTargetRef.current = target;
      // Keep any failed/dirty snapshot and its revision, but stop routing its
      // retry through a revoked credential capture after a committed change.
      if (pendingSnapshotRef.current?.target.databaseId === target.databaseId) {
        pendingSnapshotRef.current = {
          ...pendingSnapshotRef.current,
          target,
        };
      }
      publishDatabaseAvailability();
    });
    // Close/open can happen between the initial render and subscription.
    if (
      databaseManager.getCurrentDatabase()?.id !==
      databaseAvailabilityRef.current.databaseId
    )
      clearDatabaseRows();
    return unsubscribe;
  }, [databaseManager, publishDatabaseAvailability, clearDatabaseRows]);

  const markPersistenceDirty = useCallback(() => {
    dirtyRevisionRef.current += 1;
    setPersistence((current) => ({
      ...current,
      dirty: true,
    }));
  }, []);

  const getCurrentConnections = useCallback(
    (scope: {
      databaseId: string;
      generation: number;
    }): readonly Connection[] => {
      const available = databaseAvailabilityRef.current;
      const target = activeDatabaseTargetRef.current;
      if (
        !hasLoadedRef.current ||
        available.status !== "ready" ||
        available.databaseId !== scope.databaseId ||
        available.generation !== scope.generation ||
        databaseManager.getCurrentDatabase()?.id !== scope.databaseId ||
        target?.databaseId !== scope.databaseId ||
        !target.assertAccessible
      )
        throw new Error(
          "Open and unlock the original database before changing trusted redirect destinations.",
        );
      target.assertAccessible();
      const access = databaseManager.getDatabaseAccessState?.(scope.databaseId);
      if (access && access.status !== "ready")
        throw new Error(
          "Open and unlock the original database before changing trusted redirect destinations.",
        );
      return stateRef.current.connections;
    },
    [databaseManager],
  );

  // Wrap dispatch to add action logging.
  // Logging is wrapped in try-catch so a logging failure never blocks state updates.
  const dispatch = useCallback(
    (action: ConnectionAction) => {
      if (action.type === "UPDATE_HTTP_TRUSTED_REDIRECTS") {
        getCurrentConnections(action.payload);
      }
      if (action.type === "BIND_TOOL_DATABASE_OWNER") {
        const available = databaseAvailabilityRef.current;
        if (
          available.status !== "ready" ||
          available.databaseId !== action.payload.databaseId ||
          available.generation !== action.payload.generation ||
          databaseManager.getCurrentDatabase()?.id !==
            action.payload.databaseId ||
          activeDatabaseTargetRef.current?.databaseId !==
            action.payload.databaseId
        )
          return;
        try {
          activeDatabaseTargetRef.current.assertAccessible?.();
          const access = databaseManager.getDatabaseAccessState?.(
            action.payload.databaseId,
          );
          if (access && access.status !== "ready") return;
        } catch {
          return;
        }
      }
      if (
        action.type === "ADD_SESSION" &&
        !action.payload.ownerDatabaseId &&
        !(
          action.payload.protocol === "tool:documents" &&
          action.payload.documentsWorkspace?.scope === "app"
        )
      ) {
        // Capture ownership at creation, not when a lazy viewer later mounts.
        // Window hydration uses SET_SESSIONS and retains the source owner.
        const session = action.payload;
        const quickConnection = getQuickConnectConnection(session.connectionId);
        const isQuickConnect =
          !session.reattachOnly &&
          quickConnection &&
          !quickConnection.isGroup &&
          quickConnection.protocol === session.protocol &&
          quickConnection.hostname === session.hostname &&
          !stateRef.current.connections.some(
            (connection) => connection.id === session.connectionId,
          );
        // Explicit temporary provenance has no database owner. A generic
        // runtime row, saved-ID collision, or restored session is not exempt.
        if (!isQuickConnect) {
          action = {
            ...action,
            payload: {
              ...session,
              ownerDatabaseId: activeDatabaseTargetRef.current?.databaseId,
            },
          };
        }
      }
      if (action.type === "DELETE_CONNECTION") {
        action = {
          type: "RECYCLE_CONNECTIONS",
          payload: {
            ids: [action.payload],
            now: Date.now(),
            operationId: generateId(),
          },
        };
      }
      if (
        action.type === "RECYCLE_CONNECTIONS" &&
        (!hasLoadedRef.current ||
          !activeDatabaseTargetRef.current ||
          databaseManager.getCurrentDatabase()?.id !==
            activeDatabaseTargetRef.current.databaseId)
      )
        throw new Error(
          "Open and unlock the owning database before deleting connections.",
        );
      if (action.type === "RECYCLE_CONNECTIONS")
        activeDatabaseTargetRef.current?.assertAccessible?.();
      const currentState = stateRef.current;
      const nextState = connectionReducer(currentState, action);
      lastDispatchFencedRef.current = false;
      if (
        (databaseRowsRevokedRef.current ||
          (cloudSyncBusyRef.current && !dependencyRepairRef.current)) &&
        (nextState.connections !== currentState.connections ||
          nextState.tabGroups !== currentState.tabGroups ||
          nextState.recycleBinData !== currentState.recycleBinData ||
          nextState.selectedConnection !== currentState.selectedConnection ||
          nextState.selectedConnectionIds !==
            currentState.selectedConnectionIds)
      ) {
        lastDispatchFencedRef.current = true;
        return;
      }
      try {
        switch (action.type) {
          case "SET_CONNECTIONS": {
            const previousIds = new Set(
              connectionsRef.current.map((connection) => connection.id),
            );
            const nextIds = new Set(
              action.payload.map((connection) => connection.id),
            );
            for (const connectionId of nextIds) {
              if (!previousIds.has(connectionId)) {
                try {
                  activateConnectionNotes(connectionId);
                } catch {
                  // State replacement still proceeds; note persistence fails
                  // closed if its bounded lifecycle registry is unavailable.
                }
              }
            }
            // SET_CONNECTIONS also hydrates filtered detached-window snapshots.
            // Absence here is never deletion and must never remove shared notes.
            break;
          }
          case "ADD_TAB_GROUP":
          case "UPDATE_TAB_GROUP":
          case "REMOVE_TAB_GROUP": {
            // Force a save right after a tab group mutation — belt and
            // suspenders so persistence does not rely on the state-deps
            // useEffect alone (which can be subtly bypassed by HMR or
            // double-dispatch quirks).
            tabGroupSavePendingRef.current = true;
            break;
          }
          case "ADD_CONNECTION": {
            const conn = action.payload;
            try {
              activateConnectionNotes(conn.id);
            } catch {
              // Connection creation is authoritative. Notes remain unavailable
              // until bounded lifecycle capacity becomes available.
            }
            settingsManager.logAction(
              "info",
              conn.isGroup ? "Folder created" : "Connection created",
              conn.id,
              `Name: "${conn.name}"${conn.hostname ? `, Host: ${conn.hostname}` : ""}${conn.protocol ? `, Protocol: ${conn.protocol}` : ""}`,
            );
            break;
          }
          case "UPDATE_CONNECTION": {
            const conn = action.payload;
            // P9: diff the previous snapshot against the incoming one
            // and log the field-level deltas (with secrets masked) so
            // the audit trail shows what actually changed, not just
            // that something did.
            const prev = connectionsRef.current.find((c) => c.id === conn.id);
            const deltas = diffConnection(prev, conn);
            const detail =
              deltas.length === 0
                ? `Name: "${conn.name}" — no field changes (save with no edits)`
                : `Name: "${conn.name}" — ${formatConnectionDiff(deltas)}`;
            settingsManager.logAction(
              "info",
              conn.isGroup ? "Folder edited" : "Connection edited",
              conn.id,
              detail,
            );
            break;
          }
          case "RECYCLE_CONNECTIONS": {
            settingsManager.logAction(
              "info",
              "Connections moved to Recycle Bin",
              undefined,
              `${action.payload.ids.length} selected connection IDs; pending database save.`,
            );
            break;
          }
          case "ADD_SESSION": {
            const session = action.payload;
            settingsManager.logAction(
              "info",
              "Session opened",
              session.connectionId,
              `Session "${session.name}" opened via ${session.protocol}`,
            );
            break;
          }
          case "REMOVE_SESSION": {
            // Removal is the authoritative "session is over" signal that lets
            // protocol hooks disconnect on unmount (vs. plain remounts).
            markUserClose(action.payload);
            settingsManager.logAction(
              "info",
              "Session removed",
              undefined,
              `Session ID: ${action.payload}`,
            );
            break;
          }
          case "REORDER_SESSIONS": {
            settingsManager.logAction(
              "debug",
              "Sessions reordered",
              undefined,
              `Moved from index ${action.payload.fromIndex} to ${action.payload.toIndex}`,
            );
            break;
          }
        }
      } catch (logErr) {
        console.error("Action logging failed:", logErr);
      }

      stateRef.current = nextState;
      connectionsRef.current = nextState.connections;
      tabGroupsRef.current = nextState.tabGroups;
      recycleBinRef.current = nextState.recycleBinData ?? emptyRecycleBin();

      if (
        hasLoadedRef.current &&
        activeDatabaseTargetRef.current &&
        databaseManager.getCurrentDatabase() &&
        (nextState.connections !== currentState.connections ||
          nextState.tabGroups !== currentState.tabGroups ||
          nextState.recycleBinData !== currentState.recycleBinData)
      ) {
        markPersistenceDirty();
      }

      baseDispatch(action);
    },
    [
      databaseManager,
      getCurrentConnections,
      markPersistenceDirty,
      settingsManager,
    ],
  );

  // Use refs so saveData has a stable identity and doesn't cause effect re-runs
  const tabGroupsRef = useRef(state.tabGroups);
  tabGroupsRef.current = state.tabGroups;
  // Marker set by the dispatch wrapper whenever a tab-group action runs.
  // The auto-save effect below treats it as a forced trigger so changes
  // to state.tabGroups always reach disk even if the dependency-array
  // path is bypassed.
  const tabGroupSavePendingRef = useRef(false);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveLoopRef = useRef<Promise<void> | null>(null);

  const buildStorageSnapshot = useCallback(
    (): StorageData => ({
      ...loadedStorageRef.current,
      connections: connectionsRef.current,
      settings: loadedStorageRef.current?.settings ?? {},
      timestamp: Date.now(),
      tabGroups: tabGroupsRef.current,
      recycleBin: recycleBinRef.current,
    }),
    [],
  );

  const flushPendingSave = useCallback(async (): Promise<void> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (dependencyRepairRef.current) await dependencyRepairRef.current;

    // A projection refresh never flushes drafts. Saves wait until its narrow
    // baseline advance and pending-snapshot patch have completed instead.
    if (browserProjectionRefreshRef.current)
      await browserProjectionRefreshRef.current;
    if (saveLoopRef.current) return saveLoopRef.current;
    if (databaseSettingsFaultRef.current)
      throw new Error(
        "A database settings write could not be verified. Reload the database before any further edit; existing data was not reset.",
      );
    if (
      !hasLoadedRef.current ||
      !activeDatabaseTargetRef.current ||
      dirtyRevisionRef.current <= persistedRevisionRef.current
    ) {
      return;
    }

    if (
      automationFaultRef.current ||
      documentsFaultRef.current ||
      vaultFaultRef.current
    )
      throw new Error(
        "A database library write could not be verified. Reload the database before saving; pending connection edits were retained.",
      );

    const generation = saveGenerationRef.current;
    const saveLoop = (async () => {
      while (dirtyRevisionRef.current > persistedRevisionRef.current) {
        const targetRevision = dirtyRevisionRef.current;
        const retainedSnapshot = pendingSnapshotRef.current;
        const snapshot =
          retainedSnapshot?.revision === targetRevision
            ? retainedSnapshot
            : (() => {
                const target = activeDatabaseTargetRef.current;
                if (!target) {
                  throw new Error(
                    "Cannot persist connection data without an owning collection",
                  );
                }
                return {
                  revision: targetRevision,
                  data: buildStorageSnapshot(),
                  target,
                };
              })();
        pendingSnapshotRef.current = snapshot;

        if (mountedRef.current) {
          setPersistence({
            dirty: true,
            saving: true,
            error: null,
          });
        }

        try {
          await snapshot.target.save(snapshot.data);
          if (generation === saveGenerationRef.current)
            snapshot.target.assertAccessible?.();
        } catch (error) {
          if (generation !== saveGenerationRef.current) throw error;
          const message =
            error instanceof Error ? error.message : String(error);
          if (mountedRef.current) {
            setPersistence({
              dirty: true,
              saving: false,
              error: message,
            });
          }
          settleRevisionWaiters(error);
          console.error("Failed to save data:", error);
          throw error;
        }

        if (generation !== saveGenerationRef.current) return;

        const previousNames = new Map(
          durableConnectionsRef.current.map((row) => [row.id, row.name]),
        );
        const changes = snapshot.data.connections.flatMap((connection) => {
          const previous = previousNames.get(connection.id);
          return previous !== undefined && previous !== connection.name
            ? [
                {
                  id: connection.id,
                  previous,
                  name: connection.name,
                },
              ]
            : [];
        });
        durableConnectionsRef.current = snapshot.data.connections;
        if (changes.length) {
          const action: ConnectionAction = {
            type: "CONFIRM_CONNECTION_NAMES",
            payload: {
              databaseId: snapshot.target.databaseId,
              changes,
            },
          };
          stateRef.current = connectionReducer(stateRef.current, action);
          baseDispatch(action);
        }
        persistedRevisionRef.current = targetRevision;
        settleRevisionWaiters();
        if (pendingSnapshotRef.current === snapshot) {
          pendingSnapshotRef.current = null;
        }

        const isDirty = dirtyRevisionRef.current > persistedRevisionRef.current;
        if (mountedRef.current) {
          setPersistence({
            dirty: isDirty,
            saving: isDirty,
            error: null,
          });
        }
      }
    })();

    saveLoopRef.current = saveLoop;
    try {
      await saveLoop;
    } finally {
      if (saveLoopRef.current === saveLoop) {
        saveLoopRef.current = null;
      }
    }
  }, [buildStorageSnapshot, settleRevisionWaiters]);

  // Every DatabaseManager selection path (including import/restore callers)
  // must cross the same durable barrier before the mutable current database
  // can advance.
  useEffect(
    () => databaseManager.registerBeforeDatabaseTransition(flushPendingSave),
    [databaseManager, flushPendingSave],
  );

  const saveData = useCallback(async () => {
    if (!hasLoadedRef.current || !databaseManager.getCurrentDatabase()) {
      return;
    }

    markPersistenceDirty();
    await flushPendingSave();
  }, [databaseManager, flushPendingSave, markPersistenceDirty]);

  const dispatchAndFlush = useCallback(
    async (
      action: ConnectionAction,
      options?: DispatchAndFlushOptions,
    ): Promise<void> => {
      let target = activeDatabaseTargetRef.current;
      for (;;) {
        target = activeDatabaseTargetRef.current;
        if (
          !hasLoadedRef.current ||
          !target ||
          databaseManager.getCurrentDatabase()?.id !== target.databaseId
        )
          throw new Error(
            "The owning database is not loaded. Reopen this editor after the database is ready.",
          );
        if (databaseRowsRevokedRef.current)
          throw new Error(
            "The database is being reloaded, so this edit was not applied. Save again after it finishes.",
          );
        // A cloud upload freezes rows only while it captures its snapshot.
        // Queue behind it: dispatching now would silently drop the edit.
        if (!cloudSyncBusyRef.current || dependencyRepairRef.current) break;
        await new Promise<void>((resolve) =>
          cloudSyncReleaseWaitersRef.current.add(resolve),
        );
      }
      target.assertAccessible?.();
      dispatch(action);
      if (lastDispatchFencedRef.current)
        throw new Error(
          "A database operation blocked this edit, so it was not applied. Save again.",
        );
      // The in-memory rows (sidebar, sessions) now carry the edit; durable
      // persistence continues below and still settles the returned promise.
      const notifyApplied = () => {
        try {
          options?.onApplied?.();
        } catch (error) {
          console.error("Applied-edit callback failed:", error);
        }
      };
      const revision = dirtyRevisionRef.current;
      if (revision <= persistedRevisionRef.current) {
        notifyApplied();
        return;
      }
      let waiter!: {
        generation: number;
        revision: number;
        resolve: () => void;
        reject: (error: unknown) => void;
      };
      const committed = new Promise<void>((resolve, reject) => {
        waiter = {
          generation: saveGenerationRef.current,
          revision,
          resolve,
          reject,
        };
        revisionWaitersRef.current.add(waiter);
      });
      // Hand control back (dialog close, Connect) before the flush starts its
      // synchronous snapshot work.
      notifyApplied();
      // The full loop still drains for database transitions. This caller owns
      // only its captured revision, not later edits queued during its write.
      void flushPendingSave().catch((error) => {
        if (revisionWaitersRef.current.delete(waiter)) waiter.reject(error);
      });
      await committed;
    },
    [databaseManager, dispatch, flushPendingSave],
  );

  const loadData = useCallback(
    async (expectedDatabaseId?: string) => {
      if (!databaseManager.getCurrentDatabase()) {
        clearDatabaseRows();
        return false;
      }
      if (
        expectedDatabaseId &&
        databaseManager.getCurrentDatabase()?.id !== expectedDatabaseId
      )
        return false;
      const generation = ++loadGenerationRef.current;
      recycleLoadingRef.current = true;
      setRecycleLoading(true);
      recycleReviewsRef.current.clear();
      vaultReviewsRef.current.clear();
      publishDatabaseAvailability("loading");
      try {
        // Never replace the rendered rows while their owning database still has
        // a dirty generation. This also covers callers that changed the manager
        // selection without going through App.handleDatabaseSelect.
        await flushPendingSave();

        if (generation !== loadGenerationRef.current) return false;

        const target = databaseManager.captureCurrentDatabaseDataTarget();
        if (!target) {
          throw new Error("No collection selected");
        }
        if (expectedDatabaseId && target.databaseId !== expectedDatabaseId) {
          return false;
        }

        const data = await target.load();
        if (
          generation !== loadGenerationRef.current ||
          databaseManager.getCurrentDatabase()?.id !== target.databaseId
        ) {
          return false;
        }

        // Edits can still arrive while an encrypted or recovered collection is
        // loading. Flush the old owner once more immediately before publishing.
        await flushPendingSave();
        if (
          generation !== loadGenerationRef.current ||
          databaseManager.getCurrentDatabase()?.id !== target.databaseId
        ) {
          return false;
        }

        if (!data || !Array.isArray(data.connections))
          throw new Error(
            "Invalid database data; Recycle Bin remains unavailable until a successful reload.",
          );
        {
          const recycleBin = normalizeRecycleBin(data.recycleBin);
          const connections = data.connections.map(normalizeLoadedConnection);
          const tabGroups = Array.isArray(data.tabGroups) ? data.tabGroups : [];
          stateRef.current = {
            ...stateRef.current,
            connections,
            tabGroups,
            recycleBinData: recycleBin,
          };
          connectionsRef.current = connections;
          tabGroupsRef.current = tabGroups;
          recycleBinRef.current = recycleBin;
          loadedStorageRef.current = data;
          durableConnectionsRef.current = connections;
          automationFaultRef.current = false;
          documentsFaultRef.current = false;
          databaseSettingsFaultRef.current = false;
          setDatabaseSettingsChangeRevision((value) => value + 1);
          vaultFaultRef.current = false;
          vaultReviewsRef.current.clear();
          setVaultChangeRevision((value) => value + 1);
          setDocumentsChangeRevision((value) => value + 1);
          setAutomationChangeRevision((value) => value + 1);
          recycleReviewsRef.current.clear();
          baseDispatch({ type: "SET_CONNECTIONS", payload: connections });
          baseDispatch({ type: "SET_TAB_GROUPS", payload: tabGroups });
          baseDispatch({ type: "SET_RECYCLE_BIN", payload: recycleBin });
        }
        // Mark as loaded after successfully loading data
        activeDatabaseTargetRef.current = target;
        databaseRowsRevokedRef.current = false;
        hasLoadedRef.current = true;
        recycleLoadingRef.current = false;
        setRecycleLoading(false);
        dirtyRevisionRef.current = 0;
        persistedRevisionRef.current = 0;
        pendingSnapshotRef.current = null;
        setPersistence({
          dirty: false,
          saving: false,
          error: null,
        });
        publishDatabaseAvailability();
        return true;
      } catch (error) {
        if (
          generation !== loadGenerationRef.current ||
          (expectedDatabaseId !== undefined &&
            databaseManager.getCurrentDatabase()?.id !== expectedDatabaseId)
        ) {
          return false;
        }
        publishDatabaseAvailability("error");
        console.error("Failed to load data:", error);
        throw error;
      }
    },
    [
      databaseManager,
      flushPendingSave,
      publishDatabaseAvailability,
      clearDatabaseRows,
    ],
  );
  reloadUnlockedDatabaseRef.current = (databaseId) => {
    void loadData(databaseId).catch(() => {
      // loadData already publishes the owning database's explicit error state.
    });
  };

  const captureBrowserSessionProjection = useCallback(
    (databaseId?: string): BrowserSessionProjectionOwner | null => {
      const target = activeDatabaseTargetRef.current;
      if (
        !target?.refreshBrowserSessionProjection ||
        !hasLoadedRef.current ||
        !loadedStorageRef.current ||
        databaseRowsRevokedRef.current ||
        recycleLoadingRef.current ||
        (databaseId !== undefined && target.databaseId !== databaseId) ||
        databaseManager.getCurrentDatabase()?.id !== target.databaseId
      )
        return null;
      const proof = databaseManager.captureOriginBrowserOwnerProof(
        target.databaseId,
      );
      const generation = loadGenerationRef.current;
      const assertCurrent = () => {
        proof.assertCurrent();
        target.assertAccessible?.();
        if (
          !mountedRef.current ||
          !hasLoadedRef.current ||
          databaseRowsRevokedRef.current ||
          recycleLoadingRef.current ||
          loadGenerationRef.current !== generation ||
          activeDatabaseTargetRef.current !== target ||
          databaseManager.getCurrentDatabase()?.id !== target.databaseId
        )
          throw new Error("Browser projection owner changed.");
      };
      assertCurrent();
      return {
        databaseId: target.databaseId,
        assertCurrent,
        isBusy: () =>
          Boolean(
            cloudSyncBusyRef.current ||
            automationBusyRef.current ||
            documentsBusyRef.current ||
            databaseSettingsBusyRef.current ||
            vaultBusyRef.current ||
            recycleBusyRef.current ||
            saveLoopRef.current ||
            browserProjectionRefreshRef.current,
          ),
        currentDescriptor: () => loadedStorageRef.current?.browserSessions,
        refresh: async () => {
          assertCurrent();
          if (browserProjectionRefreshRef.current) {
            await browserProjectionRefreshRef.current;
            assertCurrent();
            return { changed: false };
          }
          const work = (async () => {
            // A save already in flight owns its snapshot until it settles.
            if (saveLoopRef.current) await saveLoopRef.current;
            assertCurrent();
            const projection = await target.refreshBrowserSessionProjection!();
            assertCurrent();
            const loaded = loadedStorageRef.current;
            if (!loaded) throw new Error("Browser projection is unavailable.");
            const changed =
              browserSessionProjectionKey(loaded.browserSessions) !==
              browserSessionProjectionKey(projection.browserSessions);
            loadedStorageRef.current = applyBrowserSessionProjection(
              loaded,
              projection,
            );
            const pending = pendingSnapshotRef.current;
            if (pending?.target === target)
              pendingSnapshotRef.current = {
                ...pending,
                data: applyBrowserSessionProjection(pending.data, projection),
              };
            // Do not dispatch rows or alter dirty/persisted user revisions.
            return { changed };
          })();
          browserProjectionRefreshRef.current = work;
          try {
            return await work;
          } finally {
            if (browserProjectionRefreshRef.current === work)
              browserProjectionRefreshRef.current = null;
          }
        },
      };
    },
    [databaseManager],
  );
  useBrowserSessionProjection(
    databaseAvailability.status === "ready"
      ? databaseAvailability.generation
      : undefined,
    captureBrowserSessionProjection,
  );

  useLayoutEffect(
    () =>
      registerCloudSyncDatabaseBarrier(async (ids, restore, intent) => {
        const owner = databaseManager.getCurrentDatabase()?.id;
        if (!owner || !ids.includes(owner)) return async () => {};
        if (
          cloudSyncBusyRef.current ||
          recycleLoadingRef.current ||
          automationBusyRef.current ||
          documentsBusyRef.current ||
          databaseSettingsBusyRef.current ||
          vaultBusyRef.current ||
          recycleBusyRef.current
        )
          throw new Error(
            "A database operation is pending. Retry cloud sync after it finishes.",
          );
        cloudSyncBusyRef.current = true;
        // Uploads only freeze mutations while capturing a coherent snapshot.
        // They do not revoke the database lease: publishing "loading" here
        // unmounts session clients and cancels in-flight credential resolution.
        // A restore does replace private rows and must still fence all readers.
        const target = activeDatabaseTargetRef.current;
        const generation = loadGenerationRef.current;
        const stillOwnsBarrier = () =>
          mountedRef.current &&
          databaseManager.getCurrentDatabase()?.id === owner &&
          activeDatabaseTargetRef.current === target &&
          loadGenerationRef.current === generation;
        let settleRepair: (() => void) | undefined;
        let repairWait: Promise<void> | undefined;
        if (restore) {
          databaseRowsRevokedRef.current = true;
          recycleLoadingRef.current = true;
          setRecycleLoading(true);
          publishDatabaseAvailability("loading");
        }
        const release = async () => {
          try {
            if (!stillOwnsBarrier()) return;
            if (intent?.kind === "dependency-repair") {
              try {
                target?.assertAccessible?.();
                if (intent.uncertain)
                  throw new Error("Dependency repair outcome is uncertain.");
                if (intent.receipt) {
                  const { before, after } = intent.receipt;
                  assertArchiveDependencyRefresh(owner, before, after);
                  const rows = mergeArchiveDependencyRows(
                    before,
                    after,
                    connectionsRef.current,
                  );
                  const pending = pendingSnapshotRef.current;
                  const pendingRows =
                    pending?.target === target
                      ? mergeArchiveDependencyRows(
                          before,
                          after,
                          pending.data.connections,
                        )
                      : undefined;
                  if (!target?.adoptDependencyRepair)
                    throw new Error(
                      "Dependency repair refresh is unavailable.",
                    );
                  const committed = target.adoptDependencyRepair(before, after);
                  // Only the proven fields advance. Session state and access generations stay live.
                  loadedStorageRef.current = {
                    ...loadedStorageRef.current!,
                    automationLibrary: committed.automationLibrary,
                    recordMetadata: committed.recordMetadata,
                  };
                  connectionsRef.current = rows;
                  stateRef.current = { ...stateRef.current, connections: rows };
                  if (pending?.target === target && pendingRows)
                    pendingSnapshotRef.current = {
                      ...pending,
                      data: {
                        ...pending.data,
                        connections: pendingRows,
                        automationLibrary: committed.automationLibrary,
                        recordMetadata: committed.recordMetadata,
                      },
                    };
                  baseDispatch({ type: "SET_CONNECTIONS", payload: rows });
                  setAutomationChangeRevision((value) => value + 1);
                }
              } catch {
                automationFaultRef.current = true;
                setPersistence((current) => ({
                  ...current,
                  saving: false,
                  error:
                    "Dependency copies may have been saved, but the editor could not refresh safely. Reload before saving.",
                }));
                throw new Error(
                  "Dependency repair refresh could not be verified. Reload before saving.",
                );
              }
            } else if (restore) {
              if (!(await loadData(owner)))
                throw new Error("Cloud restore refresh was superseded.");
            } else {
              // Capture can reconcile native cookie descriptors/record history.
              // Refresh the captured writer without reloading user-editable rows.
              const projectionOwner = captureBrowserSessionProjection(owner);
              if (projectionOwner) {
                const result = await projectionOwner.refresh();
                projectionOwner.assertCurrent();
                if (result.changed)
                  notifyBrowserSessionProjectionChange({
                    databaseId: owner,
                    changeId: generateId(),
                    assertCurrent: projectionOwner.assertCurrent,
                  });
              }
            }
          } finally {
            if (dependencyRepairRef.current === repairWait)
              dependencyRepairRef.current = null;
            settleRepair?.();
            releaseCloudSyncFence();
          }
        };
        try {
          await flushPendingSave();
          if (!stillOwnsBarrier())
            throw new Error("Database changed while preparing cloud sync.");
          if (intent?.kind === "dependency-repair") {
            repairWait = new Promise<void>((resolve) => {
              settleRepair = resolve;
            });
            dependencyRepairRef.current = repairWait;
          }
          return release;
        } catch (error) {
          releaseCloudSyncFence();
          if (restore && stillOwnsBarrier()) {
            databaseRowsRevokedRef.current = false;
            recycleLoadingRef.current = false;
            setRecycleLoading(false);
            publishDatabaseAvailability();
          }
          throw error;
        }
      }),
    [
      databaseManager,
      flushPendingSave,
      loadData,
      publishDatabaseAvailability,
      captureBrowserSessionProjection,
      releaseCloudSyncFence,
    ],
  );

  const captureRecycleScope = useCallback((): RecycleBinScope => {
    const target = activeDatabaseTargetRef.current;
    if (
      recycleLoadingRef.current ||
      !hasLoadedRef.current ||
      !target ||
      databaseManager.getCurrentDatabase()?.id !== target.databaseId
    )
      throw new Error(
        "Open and unlock the owning database to use its Recycle Bin.",
      );
    target.assertAccessible?.();
    const access = databaseManager.getDatabaseAccessState?.(target.databaseId);
    if (access && access.status !== "ready")
      throw new Error(
        "Database access is suspended. Unlock before using its Recycle Bin.",
      );
    return {
      databaseId: target.databaseId,
      generation: loadGenerationRef.current,
      revision: recycleBinRef.current.revision,
    };
  }, [databaseManager]);
  const assertRecycleScope = useCallback(
    (expected: RecycleBinScope, checkRevision = true) => {
      const current = captureRecycleScope();
      if (
        current.databaseId !== expected.databaseId ||
        current.generation !== expected.generation ||
        (checkRevision && current.revision !== expected.revision)
      )
        throw new Error(
          "Recycle Bin or database changed. Refresh and review the action again.",
        );
    },
    [captureRecycleScope],
  );

  const runRecycleMutation = useCallback(
    async (
      scope: RecycleBinScope,
      operation: (
        connections: Connection[],
        bin: DatabaseRecycleBin,
        now: number,
        operationId: string,
      ) => {
        connections: Connection[];
        bin: DatabaseRecycleBin;
        archived?: number;
        restored?: number;
        purged?: number;
        skipped?: number;
      },
    ): Promise<RecycleBinOutcome> => {
      scope = { ...scope };
      if (
        cloudSyncBusyRef.current ||
        recycleBusyRef.current ||
        databaseSettingsBusyRef.current ||
        documentsBusyRef.current ||
        vaultBusyRef.current
      )
        throw new Error("A Recycle Bin operation is already in progress.");
      assertRecycleScope(scope);
      recycleBusyRef.current = true;
      setRecycleBusy(true);
      try {
        await flushPendingSave();
        assertRecycleScope(scope);
        const before = stateRef.current.connections;
        const result = operation(
          before,
          recycleBinRef.current,
          Date.now(),
          generateId(),
        );
        if (
          result.connections !== stateRef.current.connections ||
          result.bin !== recycleBinRef.current
        ) {
          dispatch({ type: "APPLY_RECYCLE_BIN", payload: result });
          await flushPendingSave();
        }
        assertRecycleScope(scope, false);
        recycleReviewsRef.current.clear();
        // Best effort, never awaited: deleted web connections' cookies and page cache.
        if (result.archived)
          clearDeletedConnectionBrowserData(before, result.connections);
        return {
          committed: true,
          archived: result.archived ?? 0,
          restored: result.restored ?? 0,
          purged: result.purged ?? 0,
          skipped: result.skipped ?? 0,
          warnings: [
            ...(result.purged ? [RECYCLE_BIN_PURGE_WARNING] : []),
            ...(result.skipped
              ? [
                  "Some entries were not restored because they expired or their connection IDs already exist. Conflicting archive entries were retained.",
                ]
              : []),
          ],
        };
      } finally {
        recycleBusyRef.current = false;
        if (mountedRef.current) setRecycleBusy(false);
      }
    },
    [assertRecycleScope, dispatch, flushPendingSave],
  );

  const archive = useCallback<ConnectionRecycleBinApi["archive"]>(
    (ids, options) => {
      const scope = options?.expectedScope
        ? { ...options.expectedScope }
        : captureRecycleScope();
      assertRecycleScope(scope);
      const selected = [...ids];
      const keepChildren = options?.keepChildren === true;
      return runRecycleMutation(scope, (connections, bin, now, operationId) =>
        archiveConnections(
          connections,
          bin,
          selected,
          now,
          operationId,
          keepChildren,
        ),
      );
    },
    [assertRecycleScope, captureRecycleScope, runRecycleMutation],
  );
  const restore = useCallback<ConnectionRecycleBinApi["restore"]>(
    (ids, scope) => {
      const selected = [...ids];
      return runRecycleMutation(scope, (connections, bin, now, operationId) => {
        const restored = restoreRecycledConnections(
          connections,
          bin,
          selected,
          now,
          operationId,
        );
        if (!restored.restored) return restored;
        const liveIds = new Set(connections.map((connection) => connection.id));
        return {
          ...restored,
          connections: restored.connections.map((connection) =>
            liveIds.has(connection.id)
              ? connection
              : normalizeLoadedConnection(connection),
          ),
        };
      });
    },
    [runRecycleMutation],
  );

  const makeRecycleReview = useCallback(
    async (
      kind: "purge" | "retention",
      scope: RecycleBinScope,
      ids: readonly string[] | null,
      proposedPolicy?: RecycleBinPolicy,
    ): Promise<RecycleBinReview> => {
      scope = { ...scope };
      const policy = proposedPolicy
        ? normalizeRecycleBinPolicy(proposedPolicy)
        : undefined;
      if (
        recycleBusyRef.current ||
        databaseSettingsBusyRef.current ||
        documentsBusyRef.current ||
        vaultBusyRef.current
      )
        throw new Error("A Recycle Bin operation is already in progress.");
      assertRecycleScope(scope);
      await flushPendingSave();
      assertRecycleScope(scope);
      const selected =
        kind === "retention"
          ? expiredRecycleBinIds(recycleBinRef.current, Date.now(), policy)
          : [...selectedRecycleBinIds(recycleBinRef.current, ids)];
      const review: RecycleBinReview = {
        token: generateId(),
        kind,
        scope: { ...scope },
        entryCount: selected.length,
        expiresAt: Date.now() + 120_000,
        ...(policy ? { policy } : {}),
      };
      // Bounded, one-use, monotonic expiry. UI cannot supply arbitrary purge paths.
      while (recycleReviewsRef.current.size >= 8)
        recycleReviewsRef.current.delete(
          recycleReviewsRef.current.keys().next().value!,
        );
      recycleReviewsRef.current.set(review.token, {
        review: structuredClone(review),
        ids: selected,
        deadline: performance.now() + 120_000,
      });
      return review;
    },
    [assertRecycleScope, flushPendingSave],
  );
  const reviewPurge = useCallback<ConnectionRecycleBinApi["reviewPurge"]>(
    (ids, scope) =>
      makeRecycleReview("purge", scope, ids === null ? null : [...ids]),
    [makeRecycleReview],
  );
  const reviewRetention = useCallback<
    ConnectionRecycleBinApi["reviewRetention"]
  >(
    (policy, scope) => makeRecycleReview("retention", scope, null, policy),
    [makeRecycleReview],
  );
  const cancelReview = useCallback((token: string) => {
    recycleReviewsRef.current.delete(token);
  }, []);
  const commitReview = useCallback<ConnectionRecycleBinApi["commitReview"]>(
    async (token) => {
      const pending = recycleReviewsRef.current.get(token);
      recycleReviewsRef.current.delete(token);
      if (!pending || performance.now() >= pending.deadline)
        throw new Error(
          "Recycle Bin review expired or was cancelled. Review the action again.",
        );
      return runRecycleMutation(
        pending.review.scope,
        (connections, bin, now, operationId) => {
          if (performance.now() >= pending.deadline)
            throw new Error(
              "Recycle Bin review expired. Review the action again.",
            );
          if (pending.review.kind === "retention") {
            const currentIds = expiredRecycleBinIds(
              bin,
              now,
              pending.review.policy,
            ).sort();
            const reviewedIds = [...pending.ids].sort();
            if (
              currentIds.length !== reviewedIds.length ||
              currentIds.some((id, index) => id !== reviewedIds[index])
            )
              throw new Error(
                "More entries expired since the retention preview. Review the updated count again.",
              );
          }
          const selected = new Set(pending.ids);
          return {
            connections,
            bin: {
              ...bin,
              revision: operationId,
              policy: pending.review.policy ?? bin.policy,
              entries: bin.entries.filter((entry) => !selected.has(entry.id)),
            },
            purged: selected.size,
          };
        },
      );
    },
    [runRecycleMutation],
  );

  // Only the loaded, unlocked owner is eligible. No inactive databases or vaults
  // are scanned. Failed writes retain the recoverable dirty database snapshot.
  useEffect(() => {
    if (
      !state.recycleBinData?.entries.length ||
      state.recycleBinData.policy.mode === "forever"
    )
      return;
    const expire = () => {
      if (
        recycleBusyRef.current ||
        databaseSettingsBusyRef.current ||
        documentsBusyRef.current ||
        vaultBusyRef.current
      )
        return;
      let scope: RecycleBinScope;
      try {
        scope = captureRecycleScope();
      } catch {
        return;
      }
      if (!expiredRecycleBinIds(recycleBinRef.current, Date.now()).length)
        return;
      void runRecycleMutation(scope, (connections, bin, now, operationId) => {
        const expiredIds = new Set(expiredRecycleBinIds(bin, now));
        return {
          connections,
          bin: expiredIds.size
            ? {
                ...bin,
                revision: operationId,
                entries: bin.entries.filter(
                  (entry) => !expiredIds.has(entry.id),
                ),
              }
            : bin,
          purged: expiredIds.size,
        };
      }).catch(() => {
        /* The durable writer retains failed state for retry. */
      });
    };
    expire();
    const timer = setInterval(expire, 3_600_000);
    return () => clearInterval(timer);
  }, [captureRecycleScope, runRecycleMutation, state.recycleBinData]);

  const recycleBin = useMemo<ConnectionRecycleBinApi>(() => {
    // The external access event advances this invalidation epoch even when the
    // private payload stays unchanged. It must invalidate this redacted view.
    void recycleAccessGeneration;
    let scope: RecycleBinScope | null = null;
    try {
      if (!recycleLoading) scope = captureRecycleScope();
    } catch {
      /* Closed/locked/loading. */
    }
    const bin = state.recycleBinData ?? emptyRecycleBin();
    return {
      snapshot: scope
        ? {
            scope,
            policy: { ...bin.policy },
            entries: recycleBinRows(bin, state.connections),
          }
        : null,
      busy: recycleBusy,
      archive,
      restore,
      reviewPurge,
      reviewRetention,
      commitReview,
      cancelReview,
    };
  }, [
    state.recycleBinData,
    state.connections,
    recycleBusy,
    recycleAccessGeneration,
    recycleLoading,
    captureRecycleScope,
    archive,
    restore,
    reviewPurge,
    reviewRetention,
    commitReview,
    cancelReview,
  ]);

  const assertAutomationScope = useCallback(
    (expected: DatabaseAutomationScope) => {
      let current: RecycleBinScope;
      try {
        current = captureRecycleScope();
      } catch {
        throw new AutomationLibraryAccessError({
          code: "database-unavailable",
          message:
            "Open and unlock the exact owning database to access its automation library.",
          retryable: true,
        });
      }
      if (
        current.databaseId !== expected.databaseId ||
        current.generation !== expected.generation
      )
        throw new AutomationLibraryAccessError({
          code: "access-changed",
          message:
            "The owning database changed. Reload and review its library before continuing.",
          retryable: true,
        });
    },
    [captureRecycleScope],
  );
  const automationLibrary = useMemo<DatabaseAutomationApi>(() => {
    void recycleAccessGeneration;
    let scope: DatabaseAutomationScope | null = null;
    try {
      if (!recycleLoading) {
        const current = captureRecycleScope();
        scope = {
          databaseId: current.databaseId,
          generation: current.generation,
        };
      }
    } catch {
      /* Locked/closed/loading libraries remain private. */
    }
    const requireDesktop = async () => {
      if (!(await getInvoke()))
        throw new AutomationLibraryAccessError({
          code: "desktop-required",
          message:
            "Database automation libraries require the desktop app. No side store or browser fallback was created.",
          retryable: true,
        });
    };
    return {
      scope,
      changeRevision: automationChangeRevision,
      async read(expectedScope) {
        expectedScope = { ...expectedScope };
        assertAutomationScope(expectedScope);
        if (automationFaultRef.current)
          throw new Error(
            "The database library write could not be verified. Reload the database before reading or retrying; the prior preview was not replaced.",
          );
        await requireDesktop();
        assertAutomationScope(expectedScope);
        await flushPendingSave();
        assertAutomationScope(expectedScope);
        const target = activeDatabaseTargetRef.current;
        if (!target?.verifyCurrent)
          throw new Error(
            "Database content verification is unavailable. Reopen the updated desktop app before using this library.",
          );
        await target.verifyCurrent();
        assertAutomationScope(expectedScope);
        return normalizeDatabaseAutomationLibrary(
          loadedStorageRef.current?.automationLibrary,
        );
      },
      async readWebsite(expectedScope) {
        expectedScope = { ...expectedScope };
        assertAutomationScope(expectedScope);
        await requireDesktop();
        assertAutomationScope(expectedScope);
        const target = activeDatabaseTargetRef.current;
        if (!target?.readCurrent)
          throw new Error(
            "Database library refresh is unavailable. Reopen the updated desktop app before using this library.",
          );
        // A library review is read-only: neither flush local drafts nor load a
        // new whole-database writer baseline. Either would risk replacing other
        // fields changed in another window with our stale provider snapshot.
        const data = await target.readCurrent();
        assertAutomationScope(expectedScope);
        if (target !== activeDatabaseTargetRef.current || !data)
          throw new Error("The owning database changed. Reload its library.");
        // Refreshing action payloads must not retain consent revoked elsewhere.
        // Connection policy changes need a full database reload so the rendered
        // connection and execution permissions agree with persisted state.
        const policies = (connections: Connection[]) =>
          connections
            .filter((connection) =>
              ["http", "https"].includes(connection.protocol),
            )
            .map((connection) => ({
              id: connection.id,
              automation: normalizeHttpAutomation(connection.httpAutomation),
            }))
            .sort((left, right) => left.id.localeCompare(right.id));
        if (
          JSON.stringify(policies(data.connections)) !==
          JSON.stringify(policies(connectionsRef.current))
        )
          throw new Error(
            "Website connection settings changed in another window. Reload the owning database and review its website permissions before running an action.",
          );
        return normalizeDatabaseAutomationLibrary(data.automationLibrary);
      },
      async readSsh(expectedScope, connectionId) {
        expectedScope = { ...expectedScope };
        assertAutomationScope(expectedScope);
        await requireDesktop();
        assertAutomationScope(expectedScope);
        const target = activeDatabaseTargetRef.current;
        if (!target?.readCurrent)
          throw new Error(
            "Database library refresh is unavailable. Reopen the updated desktop app before using this library.",
          );
        // A library refresh must not flush stale drafts or change either the
        // provider's captured writer baseline or the manager's write baseline.
        const data = await target.readCurrent();
        assertAutomationScope(expectedScope);
        if (target !== activeDatabaseTargetRef.current || !data)
          throw new Error("The owning database changed. Reload its library.");
        const saved = data.connections.find((item) => item.id === connectionId);
        const live = connectionsRef.current.find(
          (item) => item.id === connectionId,
        );
        if (
          !saved ||
          !live ||
          saved.isGroup ||
          live.isGroup ||
          saved.protocol !== "ssh" ||
          live.protocol !== "ssh" ||
          JSON.stringify(normalizeSshQuickActions(saved.sshQuickActions)) !==
            JSON.stringify(normalizeSshQuickActions(live.sshQuickActions))
        )
          throw new AutomationLibraryAccessError({
            code: "conflict",
            message:
              "SSH connection settings changed in another window. Reload the owning database and review its favorites before running an action.",
            retryable: true,
          });
        return normalizeDatabaseAutomationLibrary(data.automationLibrary);
      },
      async compareAndSwap(expectedScope, expected, replacement) {
        expectedScope = { ...expectedScope };
        const reviewed = normalizeDatabaseAutomationLibrary(expected);
        const proposed = normalizeDatabaseAutomationLibrary(replacement);
        if (proposed.revision !== reviewed.revision + 1)
          throw new Error("Invalid automation library revision.");
        assertAutomationScope(expectedScope);
        if (automationFaultRef.current)
          throw new Error(
            "The database library write could not be verified. Reload before applying another edit.",
          );
        if (
          cloudSyncBusyRef.current ||
          automationBusyRef.current ||
          databaseSettingsBusyRef.current ||
          documentsBusyRef.current ||
          vaultBusyRef.current
        )
          throw new Error(
            "Another automation library write is pending. Reload before retrying.",
          );
        automationBusyRef.current = true;
        try {
          await requireDesktop();
          assertAutomationScope(expectedScope);
          await flushPendingSave();
          assertAutomationScope(expectedScope);
          const current = normalizeDatabaseAutomationLibrary(
            loadedStorageRef.current?.automationLibrary,
          );
          if (JSON.stringify(current) !== JSON.stringify(reviewed))
            throw new AutomationLibraryAccessError({
              code: "conflict",
              message:
                "The database library changed. Reload and review before saving.",
              retryable: true,
            });
          const proposedSnapshot = {
            ...buildStorageSnapshot(),
            automationLibrary: proposed,
          };
          const target = activeDatabaseTargetRef.current!;
          // Serialize with connection autosave, but do not publish or mark the
          // private edit dirty until the native durable write has succeeded.
          const write = (async () => {
            try {
              await target.save(proposedSnapshot);
              assertAutomationScope(expectedScope);
              loadedStorageRef.current = {
                ...loadedStorageRef.current!,
                automationLibrary: proposed,
              };
              setAutomationChangeRevision((value) => value + 1);
              updates.current?.databaseSaved();
            } catch (error) {
              if (
                expectedScope.generation === loadGenerationRef.current &&
                target === activeDatabaseTargetRef.current
              )
                automationFaultRef.current = true;
              throw error;
            }
          })();
          saveLoopRef.current = write;
          try {
            await write;
          } finally {
            if (saveLoopRef.current === write) saveLoopRef.current = null;
          }
          // Edits made while the native write was pending keep their own dirty
          // revision and now save against the advanced content baseline.
          if (dirtyRevisionRef.current > persistedRevisionRef.current)
            await flushPendingSave();
        } finally {
          automationBusyRef.current = false;
        }
      },
    };
  }, [
    recycleAccessGeneration,
    recycleLoading,
    captureRecycleScope,
    assertAutomationScope,
    flushPendingSave,
    buildStorageSnapshot,
    automationChangeRevision,
  ]);

  const databaseSettings = useMemo<DatabaseSettingsApi>(() => {
    void recycleAccessGeneration;
    let scope: DatabaseSettingsApi["scope"] = null;
    try {
      if (!recycleLoading && databaseManager.getCurrentDatabase()) {
        const current = captureRecycleScope();
        scope = {
          databaseId: current.databaseId,
          generation: current.generation,
        };
      }
    } catch {
      /* Closed/loading/suspended databases publish no preference receipt. */
    }
    const assertScope = (
      expected: NonNullable<DatabaseSettingsApi["scope"]>,
    ) => {
      if (!mountedRef.current)
        throw new Error("Database settings are no longer open.");
      assertAutomationScope(expected);
      if (databaseSettingsFaultRef.current)
        throw new Error(
          "The database settings write could not be verified. Reload the database before retrying.",
        );
      activeDatabaseTargetRef.current?.assertAccessible?.();
    };
    const requireTarget = async (
      expected: NonNullable<DatabaseSettingsApi["scope"]>,
    ) => {
      assertScope(expected);
      if (!(await getInvoke()))
        throw new Error(
          "Current database settings require the native desktop app. No application-wide or browser fallback was written.",
        );
      assertScope(expected);
      const target = activeDatabaseTargetRef.current;
      if (!target?.assertAccessible || !target.verifyCurrent)
        throw new Error("Reopen the database before changing its settings.");
      target.assertAccessible();
      return target;
    };
    return {
      scope,
      changeRevision: databaseSettingsChangeRevision,
      async read(requested) {
        const expected = { ...requested };
        await requireTarget(expected);
        await flushPendingSave();
        const target = await requireTarget(expected);
        await target.verifyCurrent!();
        assertScope(expected);
        if (target !== activeDatabaseTargetRef.current)
          throw new Error("The owning database changed. Reload its settings.");
        return normalizeDatabaseSettings(
          loadedStorageRef.current?.databaseSettings,
        );
      },
      async compareAndSwap(requested, expectedData, replacement) {
        const expected = { ...requested };
        const reviewed = normalizeDatabaseSettings(expectedData);
        const proposed = normalizeDatabaseSettings(replacement);
        assertScope(expected);
        if (
          cloudSyncBusyRef.current ||
          databaseSettingsBusyRef.current ||
          documentsBusyRef.current ||
          automationBusyRef.current ||
          vaultBusyRef.current ||
          recycleBusyRef.current
        )
          throw new Error(
            "Another database edit is pending. Wait and reload its settings before saving.",
          );
        databaseSettingsBusyRef.current = true;
        try {
          await requireTarget(expected);
          await flushPendingSave();
          const target = await requireTarget(expected);
          await target.verifyCurrent!();
          assertScope(expected);
          const current = normalizeDatabaseSettings(
            loadedStorageRef.current?.databaseSettings,
          );
          if (JSON.stringify(current) !== JSON.stringify(reviewed))
            throw new Error(
              "Database settings changed since this review. Reload before saving.",
            );
          // Includes current documents unchanged, even when their types are now disabled.
          const snapshot = {
            ...buildStorageSnapshot(),
            databaseSettings: proposed,
          };
          const write = (async () => {
            try {
              await target.save(snapshot);
              assertScope(expected);
              loadedStorageRef.current = {
                ...loadedStorageRef.current!,
                databaseSettings: proposed,
              };
              setDatabaseSettingsChangeRevision((value) => value + 1);
            } catch (error) {
              if (
                expected.generation === loadGenerationRef.current &&
                target === activeDatabaseTargetRef.current
              )
                databaseSettingsFaultRef.current = true;
              throw error;
            }
          })();
          saveLoopRef.current = write;
          try {
            await write;
          } finally {
            if (saveLoopRef.current === write) saveLoopRef.current = null;
          }
          if (dirtyRevisionRef.current > persistedRevisionRef.current)
            await flushPendingSave();
        } finally {
          databaseSettingsBusyRef.current = false;
        }
      },
    };
  }, [
    recycleAccessGeneration,
    recycleLoading,
    databaseManager,
    captureRecycleScope,
    assertAutomationScope,
    flushPendingSave,
    buildStorageSnapshot,
    databaseSettingsChangeRevision,
  ]);

  // Debounced auto-save: coalesces rapid connection changes into a single write.
  const documents = useMemo<DatabaseDocumentStore>(() => {
    void recycleAccessGeneration;
    let scope: DocumentScope | null = null;
    try {
      if (!recycleLoading && databaseManager.getCurrentDatabase()) {
        const current = captureRecycleScope();
        scope = {
          databaseId: current.databaseId,
          generation: current.generation,
        };
      }
    } catch {
      /* No metadata or payload is exposed from a suspended owner. */
    }
    const assertScope = (expected: DocumentScope) => {
      if (!mountedRef.current)
        throw new Error("The document workspace is no longer open.");
      let current;
      try {
        current = captureRecycleScope();
      } catch {
        throw new Error(
          "Open and unlock the owning protected database to access documents.",
        );
      }
      if (
        current.databaseId !== expected.databaseId ||
        current.generation !== expected.generation
      )
        throw new Error(
          "The owning document database changed. Reload before continuing.",
        );
      if (documentsFaultRef.current)
        throw new Error(
          "A document write could not be verified. Reload the database before retrying; keep your private draft.",
        );
      activeDatabaseTargetRef.current?.assertAccessible?.();
    };
    const requireProtected = async (expected: DocumentScope) => {
      assertScope(expected);
      if (!(await getInvoke()))
        throw new Error(
          "Documents require the native desktop app and encrypted database storage. No browser or plaintext fallback was created.",
        );
      assertScope(expected);
      const target = activeDatabaseTargetRef.current;
      if (!target?.assertAccessible || !target.verifyCurrent)
        throw new Error(
          "Reopen the updated protected database before using documents.",
        );
      let status;
      try {
        status = await databaseManager.getDatabaseProtectionStatus(
          expected.databaseId,
        );
      } catch {
        assertScope(expected);
        throw new Error(
          "Database protection could not be verified. Unlock applicable global at-rest encryption in Settings → Security or managed protection in Settings → Current Database, then reopen the owning database and retry. No document data was exposed.",
        );
      }
      assertScope(expected);
      const owner = databaseManager.getCurrentDatabase();
      if (
        status.kind !== "managed" &&
        status.globalEncryptionProtected !== true
      )
        throw new Error(
          "Documents need one verified protection layer: unlock managed protection in Settings → Current Database, or enable global Connections encryption in Settings → Security and encrypt this database's existing file. Unlocking a global key alone does not protect an unencrypted file.",
        );
      if (
        typeof status.securityRevision !== "string" ||
        status.securityRevision !== (owner?.securityRevision ?? "") ||
        (status.kind === "managed" &&
          (!status.unlocked || !status.securityRevision)) ||
        target !== activeDatabaseTargetRef.current
      )
        throw new Error(
          "The protected database lease changed. Unlock and reload before using documents.",
        );
      target.assertAccessible();
      return target;
    };
    return {
      scope,
      changeRevision: documentsChangeRevision,
      async read(expectedScope) {
        const expected = { ...expectedScope };
        await requireProtected(expected);
        await flushPendingSave();
        const target = await requireProtected(expected);
        await target.verifyCurrent!();
        assertScope(expected);
        const result = normalizeDatabaseDocuments(
          loadedStorageRef.current?.documents,
        );
        await verifyDocumentAttachments(result);
        assertScope(expected);
        if (target !== (await requireProtected(expected)))
          throw new Error(
            "The document database changed. Reload before continuing.",
          );
        return result;
      },
      async compareAndSwap(expectedScope, expectedData, replacement) {
        const expected = { ...expectedScope };
        const reviewed = normalizeDatabaseDocuments(expectedData);
        const proposed = normalizeDatabaseDocuments(replacement);
        if (proposed.revision !== reviewed.revision + 1)
          throw new Error("Invalid document revision.");
        assertScope(expected);
        if (
          cloudSyncBusyRef.current ||
          documentsBusyRef.current ||
          databaseSettingsBusyRef.current ||
          automationBusyRef.current ||
          vaultBusyRef.current ||
          recycleBusyRef.current
        )
          throw new Error(
            "Another private database edit is pending. Wait, reload and review before saving documents.",
          );
        documentsBusyRef.current = true;
        try {
          await requireProtected(expected);
          await flushPendingSave();
          let target = await requireProtected(expected);
          const current = normalizeDatabaseDocuments(
            loadedStorageRef.current?.documents,
          );
          if (JSON.stringify(current) !== JSON.stringify(reviewed))
            throw new Error(
              "Documents changed since this review. Reload before saving.",
            );
          assertDocumentTypesAllowedForChange(
            normalizeDatabaseSettings(
              loadedStorageRef.current?.databaseSettings,
            ),
            current,
            proposed,
          );
          await verifyDocumentAttachments(proposed, current);
          assertScope(expected);
          target = await requireProtected(expected);
          // Changes while attachment verification awaited must join the same queue.
          await flushPendingSave();
          assertScope(expected);
          const snapshot = { ...buildStorageSnapshot(), documents: proposed };
          const write = (async () => {
            try {
              await target.save(snapshot);
              assertScope(expected);
              loadedStorageRef.current = {
                ...loadedStorageRef.current!,
                documents: proposed,
              };
              setDocumentsChangeRevision((value) => value + 1);
            } catch (error) {
              if (
                expected.generation === loadGenerationRef.current &&
                target === activeDatabaseTargetRef.current
              )
                documentsFaultRef.current = true;
              throw error;
            }
          })();
          saveLoopRef.current = write;
          try {
            await write;
          } finally {
            if (saveLoopRef.current === write) saveLoopRef.current = null;
          }
          if (dirtyRevisionRef.current > persistedRevisionRef.current)
            await flushPendingSave();
        } finally {
          documentsBusyRef.current = false;
        }
      },
    };
  }, [
    recycleAccessGeneration,
    recycleLoading,
    databaseManager,
    captureRecycleScope,
    flushPendingSave,
    buildStorageSnapshot,
    documentsChangeRevision,
  ]);

  const credentialVault = useMemo<DatabaseCredentialVaultApi>(() => {
    void recycleAccessGeneration;
    let scope: DatabaseCredentialScope | null = null;
    try {
      if (!recycleLoading && databaseManager.getCurrentDatabase()) {
        const current = captureRecycleScope();
        scope = {
          databaseId: current.databaseId,
          generation: current.generation,
        };
      }
    } catch {
      /* No metadata from a suspended owner. */
    }
    const assertScope = (expected: DatabaseCredentialScope) => {
      if (!mountedRef.current)
        throw new Error("The credential vault is no longer open.");
      let current;
      try {
        current = captureRecycleScope();
      } catch {
        throw new Error(
          "Open and unlock the owning protected database to access its credential vault.",
        );
      }
      if (
        current.databaseId !== expected.databaseId ||
        current.generation !== expected.generation
      )
        throw new Error(
          "The owning credential database changed. Reload and review the vault.",
        );
      if (vaultFaultRef.current)
        throw new Error(
          "A credential vault write could not be verified. Reload the database before retrying; keep your private draft.",
        );
      activeDatabaseTargetRef.current?.assertAccessible?.();
    };
    const requireManaged = async (expected: DatabaseCredentialScope) => {
      assertScope(expected);
      if (!(await getInvoke()))
        throw new Error(
          "The credential vault requires the native desktop app and encrypted database storage. No plaintext fallback was created.",
        );
      assertScope(expected);
      const target = activeDatabaseTargetRef.current;
      if (!target?.assertAccessible || !target.verifyCurrent)
        throw new Error(
          "Reopen the updated protected database before using its credential vault.",
        );
      const status = await databaseManager.getDatabaseProtectionStatus(
        expected.databaseId,
      );
      assertScope(expected);
      if (
        status.kind !== "managed" &&
        status.globalEncryptionProtected !== true
      )
        throw new Error(
          "Protect this database in Settings → Security → Current database, or enable global Connections encryption and encrypt its existing file. Merely unlocking the global key is not sufficient.",
        );
      if (
        typeof status.securityRevision !== "string" ||
        status.securityRevision !==
          (databaseManager.getCurrentDatabase()?.securityRevision ?? "") ||
        (status.kind === "managed" &&
          (!status.unlocked || !status.securityRevision)) ||
        target !== activeDatabaseTargetRef.current
      )
        throw new Error(
          "The protected database lease changed. Unlock and reload before using its credential vault.",
        );
      target.assertAccessible();
      return target;
    };
    const reviewed = (snapshot: DatabaseCredentialSnapshot) => {
      const receipt = vaultReviewsRef.current.get(snapshot.receipt);
      if (
        !receipt ||
        snapshot.scope?.databaseId !== receipt.scope.databaseId ||
        snapshot.scope?.generation !== receipt.scope.generation ||
        snapshot.revision !== receipt.data.revision ||
        receipt.target !== activeDatabaseTargetRef.current
      )
        throw new VaultReviewExpiredError();
      assertScope(receipt.scope);
      const current = normalizeDatabaseCredentialVault(
        loadedStorageRef.current?.credentialVault,
      );
      if (JSON.stringify(current) !== JSON.stringify(receipt.data))
        throw new Error(
          "The credential vault changed since this review. Reload before continuing.",
        );
      return receipt;
    };
    const verifyOwner = async <T,>(
      expected: DatabaseCredentialScope,
      read: (target: DatabaseDataTarget) => Promise<T>,
    ) => {
      await requireManaged(expected);
      await flushPendingSave();
      const target = await requireManaged(expected);
      const data = await read(target);
      assertScope(expected);
      if (target !== activeDatabaseTargetRef.current)
        throw new Error(
          "The credential vault lease changed. Reload before continuing.",
        );
      // An ordinary connection autosave may have started during native checks.
      // Join it before taking the private snapshot or disclosing a credential.
      await flushPendingSave();
      assertScope(expected);
      if (target !== activeDatabaseTargetRef.current)
        throw new Error(
          "The credential vault lease changed. Reload before continuing.",
        );
      return { target, data };
    };
    const verify = async (expected: DatabaseCredentialScope) =>
      (await verifyOwner(expected, (target) => target.verifyCurrent!())).target;
    return {
      scope,
      changeRevision: vaultChangeRevision,
      async list(expectedScope) {
        const expected = { ...expectedScope };
        const target = await verify(expected);
        let data = normalizeDatabaseCredentialVault(
          loadedStorageRef.current?.credentialVault,
        );
        // All current reviews share one immutable baseline rather than retaining
        // up to 32 independent copies of a potentially large secret collection.
        const existing = vaultReviewsRef.current.values().next().value;
        if (
          existing &&
          existing.target === target &&
          existing.scope.databaseId === expected.databaseId &&
          existing.scope.generation === expected.generation &&
          JSON.stringify(existing.data) === JSON.stringify(data)
        )
          data = existing.data;
        // Bounded, provider-private reviews; never expose the secret-bearing baseline.
        while (vaultReviewsRef.current.size >= 32)
          vaultReviewsRef.current.delete(
            vaultReviewsRef.current.keys().next().value!,
          );
        const receipt = crypto.randomUUID();
        vaultReviewsRef.current.set(receipt, {
          scope: expected,
          data,
          target,
          connectionRevision: dirtyRevisionRef.current,
        });
        return {
          scope: { ...expected },
          revision: data.revision,
          receipt,
          entries: data.entries.map(databaseCredentialMetadata),
        };
      },
      async resolve(snapshot, id, facets) {
        const captured = { ...snapshot, scope: { ...snapshot.scope } };
        const requested = [...facets];
        const prior = reviewed(captured);
        await verify(prior.scope);
        const current = reviewed(captured);
        const entry = current.data.entries.find((item) => item.id === id);
        if (!entry)
          throw new Error(
            "The selected vault credential is unavailable. Select a credential from this database.",
          );
        return selectDatabaseCredentialFacets(entry, requested);
      },
      async resolveConnectionCopy(scope, connection, facet) {
        const id = connection.id;
        const key = runtimeCredentialTargetKey(connection);
        const { data } = await verifyOwner({ ...scope }, async (target) => {
          if (!target.readVerifiedCurrent)
            throw new Error("The verified database read is unavailable.");
          return target.readVerifiedCurrent();
        });
        const matches = data.connections.filter((row) => row.id === id);
        const saved = connectionsRef.current.filter((row) => row.id === id);
        if (
          matches.length !== 1 ||
          saved.length !== 1 ||
          runtimeCredentialTargetKey(matches[0]) !== key ||
          runtimeCredentialTargetKey(saved[0]) !== key
        )
          throw new Error(
            "The connection changed before its credential was read.",
          );
        const source = normalizeConnectionCredentialSource(
          matches[0].credentialSource,
        );
        if (source?.kind !== "vault")
          throw new Error("The connection's vault reference changed.");
        const persisted = normalizeDatabaseCredentialVault(
          data.credentialVault,
        );
        const current = normalizeDatabaseCredentialVault(
          loadedStorageRef.current?.credentialVault,
        );
        const entry = current.entries.find(
          (row) => row.id === source.credentialId,
        );
        if (
          !entry ||
          current.revision !== persisted.revision ||
          JSON.stringify(entry) !==
            JSON.stringify(
              persisted.entries.find((row) => row.id === source.credentialId),
            )
        )
          throw new Error("The selected vault credential changed.");
        return selectDatabaseCredentialFacets(entry, [facet]);
      },
      async archiveConnections(snapshot) {
        const captured = { ...snapshot, scope: { ...snapshot.scope } };
        const prior = reviewed(captured);
        await verify(prior.scope);
        reviewed(captured);
        if (prior.connectionRevision !== dirtyRevisionRef.current)
          throw new Error(
            "Connections changed. Reload the vault before reviewing an export.",
          );
        return connectionsRef.current.flatMap((connection) =>
          !connection.isGroup && connection.credentialSource?.kind === "vault"
            ? [
                {
                  id: connection.id,
                  name: connection.name,
                  protocol: connection.protocol,
                  hostname: connection.hostname,
                  credentialId: connection.credentialSource.credentialId,
                },
              ]
            : [],
        );
      },
      async exportArchive(snapshot, credentialIds, connectionIds) {
        const captured = { ...snapshot, scope: { ...snapshot.scope } };
        const credentials = new Set(credentialIds),
          connections = new Set(connectionIds);
        if (
          credentials.size !== credentialIds.length ||
          connections.size !== connectionIds.length
        )
          throw new Error("Review each export item only once.");
        const prior = reviewed(captured);
        await verify(prior.scope);
        const current = reviewed(captured);
        if (prior.connectionRevision !== dirtyRevisionRef.current)
          throw new Error(
            "Connections changed. Reload the vault before exporting.",
          );
        const selected = connectionsRef.current.filter((row) =>
          connections.has(row.id),
        );
        const entries = current.data.entries.filter((row) =>
          credentials.has(row.id),
        );
        if (
          selected.length !== connections.size ||
          entries.length !== credentials.size
        )
          throw new Error(
            "Some export items are unavailable. Reload and review the selection.",
          );
        return normalizeDatabaseVaultArchive({
          format: "sorng-vault-archive",
          version: 1,
          createdAt: new Date().toISOString(),
          credentials: entries,
          connections: selected.map(prepareVaultArchiveConnection),
        });
      },
      async importArchive(snapshot, archive) {
        const captured = { ...snapshot, scope: { ...snapshot.scope } };
        const incoming = normalizeDatabaseVaultArchive(archive);
        const prior = reviewed(captured);
        if (
          cloudSyncBusyRef.current ||
          vaultBusyRef.current ||
          databaseSettingsBusyRef.current ||
          documentsBusyRef.current ||
          automationBusyRef.current ||
          recycleBusyRef.current
        )
          throw new Error(
            "Another private database edit is pending. Wait and review the import again.",
          );
        vaultBusyRef.current = true;
        try {
          const target = await verify(prior.scope);
          const current = reviewed(captured);
          const before = buildStorageSnapshot();
          const proposed = prepareVaultArchiveImport(
            before.connections,
            current.data,
            incoming,
          );
          const added = proposed.connections
            .slice(before.connections.length)
            .map(normalizeLoadedConnection);
          const data = {
            ...before,
            connections: [...before.connections, ...added],
            credentialVault: proposed.credentialVault,
          };
          const write = (async () => {
            try {
              await target.save(data);
              assertScope(prior.scope);
              if (target !== activeDatabaseTargetRef.current)
                throw new Error("The owning database changed during import.");
              // save() verifies durable readback. Publish both halves together;
              // any concurrent ordinary connection edits remain in the live tree.
              const ids = new Set(connectionsRef.current.map((row) => row.id));
              if (added.some((row) => ids.has(row.id)))
                throw new Error(
                  "A concurrent connection ID conflicts with the imported archive.",
                );
              loadedStorageRef.current = {
                ...loadedStorageRef.current!,
                credentialVault: proposed.credentialVault,
              };
              const merged = [...connectionsRef.current, ...added];
              connectionsRef.current = merged;
              stateRef.current = { ...stateRef.current, connections: merged };
              for (const row of added) {
                try {
                  activateConnectionNotes(row.id);
                } catch {
                  /* Notes remain independently guarded. */
                }
              }
              baseDispatch({ type: "SET_CONNECTIONS", payload: merged });
              vaultReviewsRef.current.clear();
              setVaultChangeRevision((value) => value + 1);
            } catch {
              if (
                prior.scope.generation === loadGenerationRef.current &&
                target === activeDatabaseTargetRef.current
              )
                vaultFaultRef.current = true;
              vaultReviewsRef.current.clear();
              throw new Error(
                "Vault import could not be verified. Reload the database before retrying; no automatic retry was made.",
              );
            }
          })();
          saveLoopRef.current = write;
          try {
            await write;
          } finally {
            if (saveLoopRef.current === write) saveLoopRef.current = null;
          }
          let warning: string | undefined;
          if (dirtyRevisionRef.current > persistedRevisionRef.current) {
            try {
              await flushPendingSave();
            } catch {
              // The archive pair was already committed and published above.
              // Keep the ordinary save fault/draft intact without inviting a
              // duplicate import as a retry for that separate failed autosave.
              warning =
                "The archive was imported, but pending connection edits could not be saved. Keep your draft and resolve the database save error; do not repeat this import.";
            }
          }
          return {
            credentialCount: proposed.credentialCount,
            connectionCount: proposed.connectionCount,
            ...(warning ? { warning } : {}),
          };
        } finally {
          vaultBusyRef.current = false;
        }
      },
      async compareAndSwap(snapshot, changes) {
        const captured = { ...snapshot, scope: { ...snapshot.scope } };
        const prior = reviewed(captured);
        const proposed = applyDatabaseCredentialChanges(prior.data, changes);
        if (
          cloudSyncBusyRef.current ||
          vaultBusyRef.current ||
          databaseSettingsBusyRef.current ||
          documentsBusyRef.current ||
          automationBusyRef.current ||
          recycleBusyRef.current
        )
          throw new Error(
            "Another private database edit is pending. Wait, reload and review before saving credentials.",
          );
        vaultBusyRef.current = true;
        try {
          const target = await verify(prior.scope);
          reviewed(captured);
          const data = { ...buildStorageSnapshot(), credentialVault: proposed };
          const write = (async () => {
            try {
              await target.save(data);
              assertScope(prior.scope);
              if (target !== activeDatabaseTargetRef.current)
                throw new Error(
                  "The credential vault lease changed during save. Reload before continuing.",
                );
              loadedStorageRef.current = {
                ...loadedStorageRef.current!,
                credentialVault: proposed,
              };
              vaultReviewsRef.current.clear();
              setVaultChangeRevision((value) => value + 1);
            } catch {
              if (
                prior.scope.generation === loadGenerationRef.current &&
                target === activeDatabaseTargetRef.current
              )
                vaultFaultRef.current = true;
              vaultReviewsRef.current.clear();
              throw new Error(
                "The credential vault save could not be verified. Reload the database and review before retrying; no automatic retry was made.",
              );
            }
          })();
          saveLoopRef.current = write;
          try {
            await write;
          } finally {
            if (saveLoopRef.current === write) saveLoopRef.current = null;
          }
          if (dirtyRevisionRef.current > persistedRevisionRef.current)
            await flushPendingSave();
        } finally {
          vaultBusyRef.current = false;
        }
      },
    };
  }, [
    recycleAccessGeneration,
    recycleLoading,
    databaseManager,
    captureRecycleScope,
    flushPendingSave,
    buildStorageSnapshot,
    vaultChangeRevision,
  ]);

  const debouncedSave = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void flushPendingSave().catch(() => {
        // flushPendingSave records, logs, and retains the failed snapshot.
      });
    }, 500);
  }, [flushPendingSave]);

  // React cleanup cannot be awaited, so start the same durable flush used by
  // the awaited native close path instead of discarding the debounce.
  useEffect(() => {
    mountedRef.current = true;
    const vaultReviews = vaultReviewsRef.current;
    return () => {
      mountedRef.current = false;
      vaultReviews.clear();
      void flushPendingSave().catch(() => {
        // The failed snapshot remains retained for an explicit retry.
      });
    };
  }, [flushPendingSave]);

  // Auto-save whenever connections or tab groups change.
  // BUT only after data has been loaded to prevent overwriting on mount/HMR.
  useEffect(() => {
    // Skip auto-save on initial mount
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      tabGroupSavePendingRef.current = false;
      return;
    }

    if (!hasLoadedRef.current || !databaseManager.getCurrentDatabase()) {
      // Drop the pending marker so it doesn't accidentally fire later
      // when a database isn't open.
      tabGroupSavePendingRef.current = false;
      return;
    }

    if (dirtyRevisionRef.current > persistedRevisionRef.current) {
      debouncedSave();
    }
    tabGroupSavePendingRef.current = false;
    // debouncedSave is stable (depends only on the database manager) — safe to omit from lint
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps
  }, [
    state.connections,
    state.tabGroups,
    state.recycleBinData,
    databaseManager,
  ]);

  const contextValue = useMemo(
    () => ({
      state,
      dispatch,
      dispatchAndFlush,
      persistence,
      saveData,
      flushPendingSave,
      loadData,
      getCurrentConnections,
      recycleBin,
      automationLibrary,
      documents,
      databaseSettings,
      credentialVault,
      databaseAvailability,
    }),
    [
      state,
      dispatch,
      dispatchAndFlush,
      persistence,
      saveData,
      flushPendingSave,
      loadData,
      getCurrentConnections,
      recycleBin,
      automationLibrary,
      documents,
      databaseSettings,
      credentialVault,
      databaseAvailability,
    ],
  );

  // Mirror the value into a selector store so slice consumers
  // (`useConnectionsSelector`) skip renders for unrelated connection changes.
  const connectionStoreRef = useRef<ValueStore<ConnectionContextType> | null>(
    null,
  );
  if (!connectionStoreRef.current)
    connectionStoreRef.current = createValueStore(contextValue);
  const connectionStore = connectionStoreRef.current;
  useLayoutEffect(() => {
    connectionStore.set(contextValue);
  }, [connectionStore, contextValue]);

  return (
    <ConnectionStoreContext.Provider value={connectionStore}>
      <ConnectionContext.Provider value={contextValue}>
        {children}
      </ConnectionContext.Provider>
    </ConnectionStoreContext.Provider>
  );
};
