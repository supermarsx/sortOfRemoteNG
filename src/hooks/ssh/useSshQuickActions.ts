import type { AutomationScope } from "../../types/recording/automationLibrary";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnections } from "../../contexts/useConnections";
import { useSettings } from "../../contexts/SettingsContext";
import type { ConnectionContextType } from "../../contexts/ConnectionContextTypes";
import { DatabaseManager } from "../../utils/connection/databaseManager";
import type { ConnectionSession } from "../../types/connection/connection";
import type {
  QuickActionReference,
  SshQuickActionsConfig,
} from "../../types/connection/sessionQuickActions";
import {
  normalizeSessionQuickActions,
  normalizeSshQuickActions,
  MAX_QUICK_ACTION_ITEMS,
  applyQuickActionOrder,
  quickActionReferenceKey as key,
  quickActionReferenceScope,
} from "../../utils/connection/sessionQuickActions";
import {
  getDefaultScripts,
  type ManagedScript,
} from "../../components/recording/scriptManager/shared";
import type { TerminalMacro } from "../../types/recording/macroTypes";
import {
  nativeManagedScriptsStore as managedScriptsStore,
  resolveManagedScripts,
} from "../../utils/recording/managedScriptPersistence";
import { APP_DATA_STORE_CHANGED_EVENT } from "../../utils/storage/appDataJsonStore";
import { TERMINAL_MACROS_STORE_KEY } from "../../utils/recording/terminalMacroPersistence";
import * as macroService from "../../utils/recording/macroService";
import {
  AutomationLibraryAccessError,
  automationLibraryDiagnostic,
} from "../../utils/recording/automationLibraryAccess";
import type { MacroLibraryReadAccess } from "../../utils/storage/macroLibraryReadRecovery";

/** Delay before a drag/keyboard reorder is persisted (coalesces rapid moves). */
export const REORDER_SAVE_DEBOUNCE_MS = 250;

// Display-only (names/descriptions, never bodies) library listing per owning
// database, kept across SSH tab mounts so favorites render instantly and the
// background refresh only reconciles. Dropped on any database/access change.
type Listing = { access: string; items: SshQuickActionItem[] };
const libraryCache = new Map<string, Listing>();
const emptyItems: SshQuickActionItem[] = [];
/** @internal test hook */
export const __clearSshLibraryCache = () => libraryCache.clear();
// A saved/deleted/renamed script or macro invalidates the listing at once, even
// while no SSH tab is mounted; the next mount renders nothing stale.
if (typeof window !== "undefined") {
  window.addEventListener(APP_DATA_STORE_CHANGED_EVENT, (event) => {
    const storeKey = (event as CustomEvent<{ key?: string }>).detail?.key;
    if (
      storeKey === managedScriptsStore.key ||
      storeKey === TERMINAL_MACROS_STORE_KEY
    )
      libraryCache.clear();
  });
}

type LibrarySource =
  "App-wide scripts" | "App-wide terminal macros" | "Owning database actions";

const OWNER_LIBRARY_CONFLICT =
  "Owning database actions (conflict): Open and unlock this connection's exact owning database, then reload its action library. No app-wide substitute was used.";
const OWNER_LIBRARY_LOCKED =
  "Owning database actions (locked): Unlock this connection's exact owning database, then reload its action library. No app-wide substitute was used.";

type OwnerLibraryAccess =
  | { status: "ready" | "loading"; key: string; message: null }
  | { status: "conflict"; key: string; message: string };

function resolveOwnerLibraryAccess(
  context: Pick<
    ConnectionContextType,
    "automationLibrary" | "databaseAvailability"
  >,
  ownerDatabaseId: string | undefined,
): OwnerLibraryAccess {
  const availability = context.databaseAvailability;
  const scope = context.automationLibrary?.scope;
  const key = JSON.stringify([
    ownerDatabaseId ?? null,
    availability?.databaseId ?? null,
    availability?.status ?? null,
    availability?.generation ?? null,
    scope?.databaseId ?? null,
    scope?.generation ?? null,
    context.automationLibrary?.changeRevision ?? null,
  ]);

  if (
    ownerDatabaseId &&
    availability?.databaseId === ownerDatabaseId &&
    availability.status === "loading"
  )
    return { status: "loading", key, message: null };

  if (
    !ownerDatabaseId ||
    availability?.status !== "ready" ||
    availability.databaseId !== ownerDatabaseId ||
    !scope ||
    scope.databaseId !== ownerDatabaseId
  )
    return {
      status: "conflict",
      key,
      message:
        availability?.status === "suspended" &&
        availability.databaseId === ownerDatabaseId
          ? OWNER_LIBRARY_LOCKED
          : OWNER_LIBRARY_CONFLICT,
    };

  return { status: "ready", key, message: null };
}

async function readLibrary<T>(
  source: LibrarySource,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (failure) {
    const diagnostic = automationLibraryDiagnostic(failure);
    // Database access is independent of app-wide encryption; never recommend
    // unlocking a different store or expose a native path/script in an error.
    const message =
      source === "Owning database actions"
        ? failure instanceof AutomationLibraryAccessError
          ? diagnostic.message
          : diagnostic.code === "invalid-library" ||
              diagnostic.code === "recovery-required"
            ? "This database's action library could not be validated. Review its storage recovery and retry. Existing records were retained."
            : "Open and unlock this connection's owning database, then reload its action library. No app-wide substitute was used."
        : diagnostic.message;
    throw new AutomationLibraryAccessError({
      ...diagnostic,
      message: `${source} (${diagnostic.code}): ${message}`,
    });
  }
}

interface Options {
  session: ConnectionSession;
  ready: boolean;
  active?: boolean;
  captureSession: () => () => void;
  runScript: (
    script: ManagedScript,
    assertReviewed?: () => Promise<void>,
    origin?: { library: AutomationScope },
  ) => Promise<void>;
  replayMacro: (
    macro: TerminalMacro,
    assertReviewed?: () => Promise<void>,
    origin?: { library: AutomationScope },
  ) => Promise<void>;
}
export interface SshQuickActionItem extends QuickActionReference {
  name: string;
  description: string;
  missing: boolean;
}

/** Identifier-only connection favorites; library bodies remain in their protected stores. */
export function useSshQuickActions(options: Options) {
  const context = useConnections();
  const { settings } = useSettings();
  const manager = useMemo(() => DatabaseManager.getInstance(), []);
  const ownerId = options.session.ownerDatabaseId;
  const [accessEpoch, setAccessEpoch] = useState(0);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const busyRef = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const libraryRead = useRef<AbortController | null>(null);
  const current = useRef({ context, options, settings });
  current.current = { context, options, settings };
  const enabled =
    options.session.protocol === "ssh" &&
    normalizeSessionQuickActions(settings.sessionQuickActions).sshEnabled;
  const ownerAccess = resolveOwnerLibraryAccess(context, ownerId);
  const sessionAccessKey = JSON.stringify([
    options.session.id,
    options.session.connectionId,
    ownerAccess.key,
  ]);
  const sessionAccessKeyRef = useRef(sessionAccessKey);
  sessionAccessKeyRef.current = sessionAccessKey;

  const assertOwner = useCallback(
    (expectedAccessKey?: string) => {
      if (
        !normalizeSessionQuickActions(
          current.current.settings.sessionQuickActions,
        ).sshEnabled
      )
        throw new Error("SSH quick actions are disabled in Settings.");
      if (
        current.current.options.session.ownerDatabaseId !== ownerId ||
        (expectedAccessKey !== undefined &&
          sessionAccessKeyRef.current !== expectedAccessKey)
      )
        throw new Error("SSH action library access changed. Reload favorites.");
      const liveAccess = resolveOwnerLibraryAccess(
        current.current.context,
        ownerId,
      );
      if (liveAccess.status !== "ready")
        throw new Error(
          liveAccess.message ??
            "The owning database action library is still loading.",
        );
      if (!ownerId || manager.getCurrentDatabase()?.id !== ownerId)
        throw new Error(
          "Open the owning database to use this SSH connection's favorites.",
        );
      const target = manager.captureCurrentDatabaseDataTarget();
      if (
        !target ||
        target.databaseId !== ownerId ||
        typeof target.assertAccessible !== "function"
      )
        throw new Error("Unlock the owning database before using favorites.");
      target.assertAccessible();
      const connection = current.current.context.state.connections.find(
        (item) => item.id === current.current.options.session.connectionId,
      );
      if (!connection || connection.isGroup || connection.protocol !== "ssh")
        throw new Error(
          "Favorites require a saved SSH connection in the owning database.",
        );
      return { connection, target };
    },
    [manager, ownerId],
  );

  useEffect(() => {
    mounted.current = true;
    const changed = () => {
      generation.current++;
      libraryRead.current?.abort();
      libraryCache.clear();
      setListing(null);
      setAccessEpoch((value) => value + 1);
    };
    const stopDatabase = manager.onCurrentDatabaseChange(changed);
    const stopAccess = manager.onDatabaseAccessChange?.(changed);
    const invalidate = () => {
      generation.current++;
      libraryRead.current?.abort();
    };
    return () => {
      mounted.current = false;
      invalidate();
      stopDatabase();
      stopAccess?.();
    };
  }, [manager]);

  const configuration = useMemo(() => {
    // Access events invalidate the view even if the private connection did not change.
    void accessEpoch;
    void context.state.connections;
    try {
      if (!enabled) return { references: [], unavailable: null };
      if (ownerAccess.status === "loading")
        return { references: [], unavailable: null };
      if (ownerAccess.status === "conflict")
        return { references: [], unavailable: ownerAccess.message };
      const { connection } = assertOwner(sessionAccessKey);
      const config = normalizeSshQuickActions(connection.sshQuickActions);
      return {
        references: config.items,
        folders: config.folders,
        unavailable: null,
      };
    } catch (failure) {
      return {
        references: [],
        unavailable:
          failure instanceof Error
            ? failure.message
            : "Favorites unavailable. Reopen the connection settings to repair the configuration.",
      };
    }
  }, [
    accessEpoch,
    enabled,
    assertOwner,
    context.state.connections,
    ownerAccess.message,
    ownerAccess.status,
    sessionAccessKey,
  ]);

  const cached = ownerId ? libraryCache.get(ownerId) : undefined;
  const snapshot = listing?.access === ownerAccess.key ? listing : cached;
  const library =
    enabled &&
    options.active !== false &&
    !configuration.unavailable &&
    ownerAccess.status === "ready" &&
    snapshot?.access === ownerAccess.key
      ? snapshot.items
      : emptyItems;

  const hasConnection = context.state.connections.some(
    (item) => item.id === options.session.connectionId,
  );
  const readDatabase = useCallback(
    async (databaseId: string, expectedAccessKey: string) => {
      const { connection } = assertOwner(expectedAccessKey);
      const api = current.current.context.automationLibrary;
      const scope = api?.scope;
      if (
        !api ||
        !scope ||
        scope.databaseId !== databaseId ||
        databaseId !== ownerId
      )
        throw new Error(
          "Open and unlock this favorite's exact owning database. No app-wide substitute was used.",
        );
      const capturedScope = { ...scope };
      if (!api.readSsh)
        throw new AutomationLibraryAccessError({
          code: "backend-unavailable",
          message:
            "SSH library refresh is unavailable. Restart the updated desktop app and reopen the owning database before retrying.",
          retryable: true,
        });
      const stored = await api.readSsh(capturedScope, connection.id);
      assertOwner(expectedAccessKey);
      const latestScope = current.current.context.automationLibrary?.scope;
      if (
        sessionAccessKeyRef.current !== expectedAccessKey ||
        !latestScope ||
        latestScope.databaseId !== capturedScope.databaseId ||
        latestScope.generation !== capturedScope.generation
      )
        throw new Error("Database library access changed. Reload favorites.");
      return stored;
    },
    [assertOwner, ownerId],
  );
  const resolveAction = useCallback(
    async (reference: QuickActionReference, expectedAccessKey: string) => {
      const scope = quickActionReferenceScope(reference);
      if (scope.kind === "database") {
        const stored = await readDatabase(scope.databaseId, expectedAccessKey);
        return reference.kind === "script"
          ? [
              ...stored.terminalScripts.customScripts,
              ...stored.terminalScripts.modifiedDefaults,
            ].find((item) => item.id === reference.id)
          : stored.terminalMacros.find((item) => item.id === reference.id);
      }
      // App-wide favorites still belong to this saved connection. Revalidate
      // its current persisted configuration before reviewing or executing one.
      await readDatabase(ownerId!, expectedAccessKey);
      return reference.kind === "script"
        ? resolveManagedScripts(
            getDefaultScripts(),
            (await managedScriptsStore.load()).value,
          ).find((item) => item.id === reference.id)
        : (await macroService.loadMacros()).find(
            (item) => item.id === reference.id,
          );
    },
    [ownerId, readDatabase],
  );
  const refresh = useCallback(async () => {
    void hasConnection;
    const capturedAccessKey = sessionAccessKey;
    if (capturedAccessKey !== sessionAccessKeyRef.current) return;
    const captured = ++generation.current;
    libraryRead.current?.abort();
    if (!mounted.current) return;
    if (!enabled || options.active === false) {
      setListing(null);
      setLoading(false);
      return;
    }
    if (ownerAccess.status === "loading") {
      setListing(null);
      setError(null);
      setLoading(true);
      return;
    }
    if (ownerAccess.status === "conflict") {
      setListing(null);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    libraryRead.current = controller;
    setLoading(true);
    try {
      const { target } = assertOwner(capturedAccessKey);
      const session = current.current.options.session;
      const access: MacroLibraryReadAccess = {
        signal: controller.signal,
        assertCurrent: () => {
          if (
            controller.signal.aborted ||
            !mounted.current ||
            captured !== generation.current ||
            capturedAccessKey !== sessionAccessKeyRef.current ||
            current.current.options.active === false ||
            current.current.options.session.id !== session.id ||
            current.current.options.session.connectionId !==
              session.connectionId ||
            current.current.options.session.ownerDatabaseId !== ownerId
          )
            throw new Error(
              "Library access changed. Reload before continuing.",
            );
          target.assertAccessible?.();
          assertOwner(capturedAccessKey);
        },
      };
      access.assertCurrent();
      const [scripts, macros, database] = await Promise.all([
        readLibrary("App-wide scripts", () => managedScriptsStore.load(access)),
        readLibrary("App-wide terminal macros", () =>
          macroService.loadMacros(access),
        ),
        readLibrary("Owning database actions", () =>
          readDatabase(ownerId!, capturedAccessKey),
        ),
      ]);
      if (
        captured !== generation.current ||
        capturedAccessKey !== sessionAccessKeyRef.current
      )
        return;
      access.assertCurrent();
      const items: SshQuickActionItem[] = [
        ...resolveManagedScripts(getDefaultScripts(), scripts.value).map(
          (script) => ({
            kind: "script" as const,
            id: script.id,
            name: script.name,
            description: script.description,
            missing: false,
          }),
        ),
        ...macros.map((macro) => ({
          kind: "macro" as const,
          id: macro.id,
          name: macro.name,
          description: macro.description ?? "",
          missing: false,
        })),
      ];
      if (database) {
        const scope = { kind: "database" as const, databaseId: ownerId! };
        items.push(
          ...[
            ...database.terminalScripts.customScripts,
            ...database.terminalScripts.modifiedDefaults,
          ].map((item) => ({
            kind: "script" as const,
            id: item.id,
            name: item.name,
            description: item.description,
            missing: false,
            scope,
          })),
          ...database.terminalMacros.map((item) => ({
            kind: "macro" as const,
            id: item.id,
            name: item.name,
            description: item.description ?? "",
            missing: false,
            scope,
          })),
        );
      }
      const next = { access: ownerAccess.key, items };
      setListing((previous) =>
        previous?.access === next.access &&
        JSON.stringify(previous.items) === JSON.stringify(items)
          ? previous
          : next,
      );
      if (ownerId) libraryCache.set(ownerId, next);
      setError(null);
    } catch (failure) {
      if (
        captured !== generation.current ||
        capturedAccessKey !== sessionAccessKeyRef.current
      )
        return;
      controller.abort();
      if (ownerId) libraryCache.delete(ownerId);
      setListing(null);
      setError(
        failure instanceof AutomationLibraryAccessError
          ? failure.diagnostic.message
          : "SSH action library access changed. Open and unlock the owning database, then reload. Existing data was not reset.",
      );
    } finally {
      controller.abort();
      if (libraryRead.current === controller) libraryRead.current = null;
      if (
        captured === generation.current &&
        capturedAccessKey === sessionAccessKeyRef.current
      )
        setLoading(false);
    }
  }, [
    assertOwner,
    enabled,
    options.active,
    hasConnection,
    ownerId,
    ownerAccess.status,
    ownerAccess.key,
    readDatabase,
    sessionAccessKey,
  ]);

  useEffect(() => {
    void accessEpoch;
    void refresh();
    const changed = (event: Event) => {
      const storeKey = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (
        storeKey === managedScriptsStore.key ||
        storeKey === TERMINAL_MACROS_STORE_KEY
      ) {
        setListing(null);
        void refresh();
      }
    };
    window.addEventListener(APP_DATA_STORE_CHANGED_EVENT, changed);
    const invalidate = () => {
      generation.current++;
      libraryRead.current?.abort();
    };
    return () => {
      invalidate();
      window.removeEventListener(APP_DATA_STORE_CHANGED_EVENT, changed);
    };
  }, [accessEpoch, options.ready, refresh, sessionAccessKey]);

  const mutate = useCallback(
    async (
      transform: (references: QuickActionReference[]) => QuickActionReference[],
      organization?: SshQuickActionsConfig,
      reviewedOrganization?: SshQuickActionsConfig,
    ) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setSaving(true);
      setError(null);
      const captured = generation.current;
      const capturedAccessKey = sessionAccessKeyRef.current;
      try {
        const { connection, target } = assertOwner(capturedAccessKey);
        const expected = normalizeSshQuickActions(connection.sshQuickActions);
        if (
          reviewedOrganization &&
          JSON.stringify(expected) !==
            JSON.stringify(normalizeSshQuickActions(reviewedOrganization))
        )
          throw new Error("Favorite folders changed. Reopen the organizer.");
        const next = normalizeSshQuickActions({
          ...(organization ?? expected),
          items: transform(expected.items),
        });
        if (
          organization &&
          (organization.items.length !== expected.items.length ||
            organization.items.some(
              (item, index) => key(item) !== key(expected.items[index]),
            ))
        )
          throw new Error("Favorites changed. Reopen the folder organizer.");
        await current.current.context.flushPendingSave();
        target.assertAccessible?.();
        const latest = assertOwner(capturedAccessKey).connection;
        if (
          generation.current !== captured ||
          sessionAccessKeyRef.current !== capturedAccessKey ||
          JSON.stringify(normalizeSshQuickActions(latest.sshQuickActions)) !==
            JSON.stringify(expected)
        )
          throw new Error(
            "Favorites or database changed. Review the action again.",
          );
        await current.current.context.dispatchAndFlush({
          type: "UPDATE_CONNECTION",
          payload: {
            ...latest,
            sshQuickActions: next,
            updatedAt: new Date().toISOString(),
          },
        });
        target.assertAccessible?.();
        assertOwner(capturedAccessKey);
        return true;
      } catch (failure) {
        setError(
          failure instanceof Error
            ? failure.message
            : "Favorites were not saved. Retry after unlocking the database.",
        );
        return false;
      } finally {
        busyRef.current = false;
        setBusy(false);
        setSaving(false);
      }
    },
    [assertOwner],
  );

  const add = useCallback(
    (reference: QuickActionReference) =>
      mutate((references) => {
        if (references.some((item) => key(item) === key(reference)))
          return references;
        if (references.length >= MAX_QUICK_ACTION_ITEMS)
          throw new Error(
            `A connection supports at most ${MAX_QUICK_ACTION_ITEMS} favorites.`,
          );
        if (!library.some((item) => key(item) === key(reference)))
          throw new Error("Library entry is unavailable. Reload the library.");
        return [
          ...references,
          {
            kind: reference.kind,
            id: reference.id,
            ...(reference.scope ? { scope: reference.scope } : {}),
          },
        ];
      }),
    [library, mutate],
  );
  const remove = useCallback(
    (reference: QuickActionReference) =>
      mutate((references) =>
        references.filter((item) => key(item) !== key(reference)),
      ),
    [mutate],
  );
  const move = useCallback(
    (reference: QuickActionReference, direction: -1 | 1) =>
      mutate((references) => {
        const index = references.findIndex(
          (item) => key(item) === key(reference),
        );
        const destination = index + direction;
        if (index < 0 || destination < 0 || destination >= references.length)
          return references;
        const next = [...references];
        [next[index], next[destination]] = [next[destination], next[index]];
        return next;
      }),
    [mutate],
  );
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const pendingOrderRef = useRef<string[] | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitOrderRef = useRef<() => Promise<void>>(async () => {});
  commitOrderRef.current = async () => {
    const keys = pendingOrderRef.current;
    if (!keys) return;
    if (busyRef.current) {
      saveTimer.current = setTimeout(
        () => void commitOrderRef.current(),
        REORDER_SAVE_DEBOUNCE_MS,
      );
      return;
    }
    await mutate((references) => [...applyQuickActionOrder(references, keys)]);
    if (pendingOrderRef.current === keys) {
      pendingOrderRef.current = null;
      if (mounted.current) setPendingOrder(null);
    }
  };
  /** Auto-save a new favorites order (full list of reference keys), debounced. */
  const reorder = useCallback((orderedKeys: readonly string[]) => {
    const keys = [...orderedKeys];
    pendingOrderRef.current = keys;
    setPendingOrder(keys);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(
      () => void commitOrderRef.current(),
      REORDER_SAVE_DEBOUNCE_MS,
    );
  }, []);
  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      // Never lose an order the user just set: flush it on unmount.
      if (pendingOrderRef.current) void commitOrderRef.current();
    },
    [],
  );
  const run = useCallback(
    async (reference: QuickActionReference) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      const captured = generation.current;
      const capturedAccessKey = sessionAccessKeyRef.current;
      try {
        const { connection, target } = assertOwner(capturedAccessKey);
        if (
          !normalizeSshQuickActions(connection.sshQuickActions).items.some(
            (item) => key(item) === key(reference),
          )
        )
          throw new Error("This favorite is no longer configured.");
        const assertCurrentSession = current.current.options.captureSession();
        const payload = await resolveAction(reference, capturedAccessKey);
        if (!payload)
          throw new Error(
            "This exact library entry was removed or is unavailable. No substitute was used.",
          );
        const reviewed = JSON.stringify(payload);
        const assertCurrent = () => {
          target.assertAccessible?.();
          const latest = assertOwner(capturedAccessKey).connection;
          if (
            captured !== generation.current ||
            capturedAccessKey !== sessionAccessKeyRef.current ||
            !normalizeSshQuickActions(latest.sshQuickActions).items.some(
              (item) => key(item) === key(reference),
            )
          )
            throw new Error("Favorite or database changed. Reload favorites.");
          assertCurrentSession();
        };
        const assertReviewed = async () => {
          assertCurrent();
          const latest = await resolveAction(reference, capturedAccessKey);
          assertCurrent();
          if (!latest || JSON.stringify(latest) !== reviewed)
            throw new Error(
              "The reviewed library entry changed. Cancelled without substituting or retrying commands.",
            );
        };
        assertCurrent();
        if (reference.kind === "script")
          await current.current.options.runScript(
            payload as ManagedScript,
            assertReviewed,
            { library: quickActionReferenceScope(reference) },
          );
        else
          await current.current.options.replayMacro(
            payload as TerminalMacro,
            assertReviewed,
            { library: quickActionReferenceScope(reference) },
          );
      } catch (failure) {
        setError(
          failure instanceof Error
            ? failure.message
            : "Action could not be run. Reconnect and retry.",
        );
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [assertOwner, resolveAction],
  );

  const favorites = useMemo(() => {
    const byKey = new Map(library.map((item) => [key(item), item]));
    const ordered = pendingOrder
      ? applyQuickActionOrder(configuration.references, pendingOrder)
      : configuration.references;
    return ordered.map((reference) =>
      byKey.has(key(reference))
        ? { ...byKey.get(key(reference))!, ...reference }
        : {
            ...reference,
            name: "Unavailable library entry",
            description:
              "The referenced script or macro was removed or is unavailable.",
            missing: true,
          },
    );
  }, [configuration.references, library, pendingOrder]);
  const normalizedQuery = query.trim().toLowerCase();
  const { available, visibleFavorites } = useMemo(() => {
    const favoriteKeys = new Set(favorites.map(key));
    const matches = (item: SshQuickActionItem) =>
      !normalizedQuery ||
      `${item.name} ${item.description} ${item.kind}`
        .toLowerCase()
        .includes(normalizedQuery);
    return {
      available: library.filter(
        (item) => !favoriteKeys.has(key(item)) && matches(item),
      ),
      visibleFavorites: favorites.filter(matches),
    };
  }, [library, favorites, normalizedQuery]);
  const effectiveLoading = loading || ownerAccess.status === "loading";
  const visibleError = ownerAccess.status === "ready" ? error : null;
  return {
    enabled,
    unavailable: configuration.unavailable,
    error: visibleError,
    busy,
    saving,
    sessionAccessKey,
    loading: effectiveLoading,
    query,
    setQuery,
    favorites,
    available,
    visibleFavorites,
    canRun:
      options.ready && !busy && !configuration.unavailable && !effectiveLoading,
    add,
    remove,
    move,
    reorder,
    folders: configuration.folders,
    organize: (
      config: SshQuickActionsConfig,
      expected: SshQuickActionsConfig,
    ) => mutate(() => config.items, config, expected),
    run,
    refresh,
  };
}
