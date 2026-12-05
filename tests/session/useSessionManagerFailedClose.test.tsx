/**
 * t63 — sessions that never had a live transport (`error` / `connecting`,
 * no active VPN binding) must ALWAYS close: no confirmations, no RDP
 * detach-into-background, best-effort backend cleanup whose failures are
 * logged + alerted but never keep the tab. Live sessions keep the existing
 * fail-closed semantics (negative controls at the bottom).
 */
import {
  act,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Connection,
  ConnectionSession,
} from "../../src/types/connection/connection";
import {
  advanceSessionLifecycleAuthority,
  mergeLocalSessionUpdate,
} from "../../src/utils/session/sessionLifecycle";

const mocks = vi.hoisted(() => {
  const holder = {
    useProductionSessionMerge: false,
    state: {
      connections: [] as Connection[],
      sessions: [] as ConnectionSession[],
    },
  };
  const dispatch = vi.fn(
    (action: { type: string; payload: ConnectionSession | string }) => {
      const { state } = holder;
      if (action.type === "UPDATE_SESSION") {
        const updated = action.payload as ConnectionSession;
        holder.state = {
          ...state,
          sessions: state.sessions.map((session) =>
            session.id === updated.id
              ? holder.useProductionSessionMerge
                ? mergeLocalSessionUpdate(session, updated)
                : { ...session, ...updated }
              : session,
          ),
        };
      } else if (action.type === "REMOVE_SESSION") {
        holder.state = {
          ...state,
          sessions: state.sessions.filter(
            (session) => session.id !== action.payload,
          ),
        };
      } else if (action.type === "ADD_SESSION") {
        holder.state = {
          ...state,
          sessions: [...state.sessions, action.payload as ConnectionSession],
        };
      }
    },
  );
  return {
    holder,
    dispatch,
    invoke: vi.fn(),
    logAction: vi.fn(),
    releaseIntegrationSession: vi.fn(
      async (_sessionId: string): Promise<void> => undefined,
    ),
    settings: {
      confirmCloseActiveTab: true,
      warnOnClose: true,
      rdpSessionClosePolicy: "detach" as
        | "detach"
        | "ask"
        | "disconnect"
        | undefined,
      retryAttempts: 0,
      retryDelay: 0,
      notifyOnConnect: false,
      notifyOnReconnect: false,
      notifyOnDisconnect: false,
      notifyOnError: false,
      notificationSound: false,
      reconnectOnReload: false,
    },
    executeScriptsForTrigger: vi.fn(async () => undefined),
    beginEnding: vi.fn(),
    emitEnded: vi.fn(async () => undefined),
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock("../../src/contexts/useConnections", () => ({
  useConnections: () => ({
    state: mocks.holder.state,
    dispatch: mocks.dispatch,
  }),
}));

vi.mock("../../src/utils/settings/settingsManager", () => ({
  SettingsManager: {
    getInstance: () => ({
      getSettings: () => mocks.settings,
      logAction: mocks.logAction,
      recordPerformanceMetric: vi.fn(),
    }),
  },
}));

vi.mock("../../src/utils/connection/statusChecker", () => ({
  StatusChecker: {
    getInstance: () => ({
      startChecking: vi.fn(),
      stopChecking: vi.fn(),
      cleanup: vi.fn(),
    }),
  },
}));

vi.mock("../../src/utils/recording/scriptEngine", () => ({
  ScriptEngine: {
    getInstance: () => ({
      executeScriptsForTrigger: mocks.executeScriptsForTrigger,
    }),
  },
}));

vi.mock("../../src/utils/session/runtimeConnectionRegistry", () => ({
  registerRuntimeConnection: vi.fn(),
  releaseRuntimeConnection: vi.fn(),
  resolveRuntimeConnection: (connections: Connection[], connectionId: string) =>
    connections.find((connection) => connection.id === connectionId),
}));

vi.mock("../../src/utils/behavior/windowActions", () => ({
  BehaviorWindowActionRuntime: class {
    constructor(_options: unknown) {}
  },
}));

vi.mock("../../src/utils/rdp/rdpSessionHistory", () => ({
  recordRdpSessionHistory: vi.fn(),
}));

vi.mock("../../src/hooks/session/useSessionLifecycleEvents", () => ({
  useSessionLifecycleEvents: () => ({
    beginEnding: mocks.beginEnding,
    emitEnded: mocks.emitEnded,
    emitStarted: vi.fn(async () => undefined),
    emitInitialStatus: vi.fn(async () => undefined),
    emitWindowSignal: vi.fn(async () => undefined),
  }),
}));

vi.mock("../../src/hooks/integrations/IntegrationSessionLifecycle", () => ({
  reconnectIntegrationSession: vi.fn(async () => undefined),
  releaseIntegrationSession: (sessionId: string) =>
    mocks.releaseIntegrationSession(sessionId),
}));

import { useSessionManager } from "../../src/hooks/session/useSessionManager";
import { useCloseTabShortcut } from "../../src/hooks/session/useCloseTabShortcut";
import { registerSynologySession } from "../../src/utils/session/synologySessionLifecycle";
import { registerDocumentDraft } from "../../src/utils/documents/documentDrafts";
import { registerCredentialVaultDraft } from "../../src/utils/security/credentialVaultDrafts";
import { RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS } from "../../src/utils/session/sessionClose";
import {
  FORCED_SESSION_CLEANUP_LEDGER_KEY,
  readForcedSessionCleanupLedger,
} from "../../src/utils/session/forcedSessionCleanupLedger";

const makeConnection = (
  id: string,
  overrides: Partial<Connection> = {},
): Connection =>
  ({
    id,
    name: id,
    protocol: "ssh",
    hostname: "127.0.0.1",
    port: 1,
    isGroup: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }) as Connection;

const makeSession = (
  id: string,
  connectionId: string,
  overrides: Partial<ConnectionSession> = {},
): ConnectionSession => ({
  id,
  connectionId,
  name: id,
  status: "error",
  startTime: new Date("2026-01-01T00:00:00Z"),
  protocol: "ssh",
  hostname: "127.0.0.1",
  ...overrides,
});

const seed = (connections: Connection[], sessions: ConnectionSession[]) => {
  mocks.holder.state = { connections, sessions };
};

const sessions = () => mocks.holder.state.sessions;

const removeDispatched = (id: string) =>
  mocks.dispatch.mock.calls.some(
    ([action]) => action.type === "REMOVE_SESSION" && action.payload === id,
  );

const invokedCommands = () =>
  mocks.invoke.mock.calls.map(([command]) => command);

/**
 * `handleSessionClose` never resolves while a confirm dialog is pending, so
 * race it against a short timer: `"pending"` means a dialog blocked it.
 */
const closeOrPending = async (
  close: () => Promise<boolean>,
): Promise<boolean | "pending"> => {
  let outcome: boolean | "pending" = "pending";
  await act(async () => {
    outcome = await Promise.race<boolean | "pending">([
      close(),
      new Promise<"pending">((resolve) =>
        setTimeout(() => resolve("pending"), 150),
      ),
    ]);
  });
  return outcome;
};

beforeEach(() => {
  mocks.holder.useProductionSessionMerge = false;
  mocks.dispatch.mockClear();
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(undefined);
  mocks.logAction.mockClear();
  mocks.releaseIntegrationSession.mockReset();
  mocks.releaseIntegrationSession.mockResolvedValue(undefined);
  mocks.executeScriptsForTrigger.mockClear();
  mocks.beginEnding.mockClear();
  mocks.emitEnded.mockClear();
  mocks.settings.confirmCloseActiveTab = true;
  mocks.settings.warnOnClose = true;
  mocks.settings.rdpSessionClosePolicy = "detach";
  seed([], []);
});

describe("confirmed RDP tab detach with production lifecycle merging", () => {
  it.each(["ask", "detach"] as const)(
    "closes the confirmed %s tab while retaining its live backend",
    async (policy) => {
      mocks.settings.rdpSessionClosePolicy = policy;
      mocks.holder.useProductionSessionMerge = true;
      const connection = makeConnection("rdp-confirm", {
        protocol: "rdp",
        port: 3389,
      });
      const session = makeSession("rdp-confirm-tab", connection.id, {
        protocol: "rdp",
        status: "connected",
        backendSessionId: "native-rdp-preserved",
        lifecycleRevision: 4,
        lifecycleActorGeneration: 2,
        lifecycleWriterId: "main",
      });
      seed([connection], [session]);
      let close!: Promise<boolean>;
      function Harness() {
        const manager = useSessionManager();
        return (
          <>
            <button onClick={() => manager.setActiveSessionId(session.id)}>
              Activate
            </button>
            <button
              onClick={() => {
                close = manager.handleSessionClose(session.id);
              }}
            >
              Close tab
            </button>
            <span data-testid="visible-tabs">
              {sessions().filter((row) => !row.layout?.isDetached).length}
            </span>
            {manager.confirmDialog}
          </>
        );
      }
      const view = render(<Harness />);
      fireEvent.click(view.getByText("Activate"));
      fireEvent.click(view.getByText("Close tab"));
      expect(
        view.getByText(/The session will keep running in the background/),
      ).toBeTruthy();
      fireEvent.click(view.getByTestId("confirm-yes"));
      await waitFor(() =>
        expect(view.getByTestId("visible-tabs").textContent).toBe("0"),
      );
      await expect(close).resolves.toBe(true);
      expect(sessions()).toHaveLength(1);
      expect(sessions()[0]).toMatchObject({
        backendSessionId: "native-rdp-preserved",
        status: "connected",
        lifecycleActorGeneration: 2,
        layout: { isDetached: true },
      });
      expect(mocks.invoke).toHaveBeenCalledWith("detach_rdp_session", {
        sessionId: "native-rdp-preserved",
      });
      expect(invokedCommands()).not.toContain("disconnect_rdp");
      expect(removeDispatched(session.id)).toBe(false);
      expect(mocks.emitEnded).not.toHaveBeenCalled();
      // The existing reattach path advances authority before restoring layout.
      act(() =>
        mocks.dispatch({
          type: "UPDATE_SESSION",
          payload: advanceSessionLifecycleAuthority(
            {
              ...sessions()[0],
              layout: { ...sessions()[0].layout!, isDetached: false },
              reattachOnly: true,
            },
            "main",
          ),
        }),
      );
      view.rerender(<Harness />);
      expect(view.getByTestId("visible-tabs").textContent).toBe("1");
      expect(sessions()[0].backendSessionId).toBe("native-rdp-preserved");
      view.unmount();
    },
  );
  it.each(["confirmation", "native-detach"] as const)(
    "does not hide a replacement actor during %s",
    async (phase) => {
      mocks.settings.rdpSessionClosePolicy = "ask";
      mocks.holder.useProductionSessionMerge = true;
      const connection = makeConnection("rdp-race", { protocol: "rdp" });
      const session = makeSession("rdp-race-tab", connection.id, {
        protocol: "rdp",
        status: "connected",
        backendSessionId: "native-old",
        lifecycleRevision: 4,
        lifecycleActorGeneration: 2,
        lifecycleWriterId: "main",
      });
      seed([connection], [session]);
      let finish!: () => void;
      mocks.invoke.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const view = renderHook(() => useSessionManager());
      let close!: Promise<boolean>;
      act(() => {
        close = view.result.current.handleSessionClose(session.id);
      });
      const replace = () => {
        mocks.holder.state = {
          ...mocks.holder.state,
          sessions: [
            {
              ...session,
              backendSessionId: "native-new",
              lifecycleActorGeneration: 3,
              lifecycleRevision: 5,
            },
          ],
        };
        view.rerender();
      };
      if (phase === "confirmation") replace();
      act(() => view.result.current.confirmDialog?.props.onConfirm());
      if (phase === "native-detach") {
        await waitFor(() =>
          expect(mocks.invoke).toHaveBeenCalledWith("detach_rdp_session", {
            sessionId: "native-old",
          }),
        );
        replace();
        await act(async () => finish());
      }
      await expect(close).resolves.toBe(false);
      expect(sessions()[0]).toMatchObject({
        backendSessionId: "native-new",
        lifecycleActorGeneration: 3,
      });
      expect(sessions()[0].layout?.isDetached).not.toBe(true);
      if (phase === "confirmation") expect(mocks.invoke).not.toHaveBeenCalled();
      expect(invokedCommands()).not.toContain("disconnect_rdp");
      view.unmount();
    },
  );
  it("shows a detach failure under production merging without terminating the session", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    mocks.settings.confirmCloseActiveTab = false;
    mocks.holder.useProductionSessionMerge = true;
    const connection = makeConnection("rdp-fail", { protocol: "rdp" });
    const session = makeSession("rdp-fail-tab", connection.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "native-preserved",
      lifecycleRevision: 4,
      lifecycleActorGeneration: 2,
      lifecycleWriterId: "main",
    });
    seed([connection], [session]);
    mocks.invoke.mockRejectedValue(new Error("Queue unavailable"));
    const view = renderHook(() => useSessionManager());
    let result!: boolean;
    await act(async () => {
      result = await view.result.current.handleSessionClose(session.id);
    });
    expect(result).toBe(false);
    expect(sessions()[0]).toMatchObject({
      status: "error",
      backendSessionId: "native-preserved",
      errorMessage: expect.stringContaining("RDP detach failed"),
    });
    expect(sessions()[0].layout?.isDetached).not.toBe(true);
    expect(invokedCommands()).not.toContain("disconnect_rdp");
    view.unmount();
  });
});

describe("RDP close recovery and one-minute deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.removeItem(FORCED_SESSION_CLEANUP_LEDGER_KEY);
    mocks.settings.confirmCloseActiveTab = false;
    mocks.settings.warnOnClose = false;
    mocks.settings.rdpSessionClosePolicy = "disconnect";
  });
  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.removeItem(FORCED_SESSION_CLEANUP_LEDGER_KEY);
  });
  const setup = () => {
    const connection = makeConnection("rdp-close", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("rdp-tab", connection.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "rdp-worker",
      lifecycleActorGeneration: 1,
      lifecycleRevision: 1,
      lifecycleWriterId: "main",
      vpnLeaseOwnerIds: ["rdp-route"],
      vpnLeaseBindings: [
        {
          ownerId: "rdp-route",
          backendSessionId: "rdp-worker",
          protocol: "rdp",
          status: "active",
        },
      ],
    });
    seed([connection], [session]);
    mocks.invoke.mockImplementation((command: string) =>
      command === "disconnect_rdp"
        ? Promise.reject(
            new Error(
              "RDP worker rdp-worker (generation 1) is still closing; cleanup continues in the background",
            ),
          )
        : Promise.resolve(undefined),
    );
    return { connection, session, ...renderHook(() => useSessionManager()) };
  };
  const flush = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

  it("retains Force close after a returned cleanup error and preserves exact ownership", async () => {
    const { session, result, rerender } = setup();
    let close!: Promise<boolean>;
    act(() => {
      close = result.current.handleSessionClose(session.id);
    });
    await flush();
    await expect(close).resolves.toBe(false);
    rerender();
    expect(result.current.sessionCloseStates[session.id]).toMatchObject({
      phase: "unresponsive",
      cleanupPending: true,
      autoForceCloseAt: expect.any(Number),
    });
    expect(removeDispatched(session.id)).toBe(false);
    await act(async () => {
      expect(await result.current.retrySessionClose(session.id)).toBe(false);
    });
    expect(invokedCommands()).toEqual(["disconnect_rdp"]);
    act(() => {
      expect(result.current.forceSessionClose(session.id)).toBe(true);
    });
    expect(removeDispatched(session.id)).toBe(true);
    expect(readForcedSessionCleanupLedger()[0]).toMatchObject({
      backendSessionId: "rdp-worker",
      vpnLeaseOwnerIds: ["rdp-route"],
      cleanupPending: true,
    });
    expect(mocks.emitEnded).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS);
    });
    expect(
      mocks.dispatch.mock.calls.filter(([a]) => a.type === "REMOVE_SESSION"),
    ).toHaveLength(1);
  });

  it("auto closes at one minute despite same-actor cleanup revision changes", async () => {
    const { session, connection, result, rerender } = setup();
    act(() => {
      void result.current.handleSessionClose(session.id);
    });
    await flush();
    seed([connection], [{ ...sessions()[0], lifecycleRevision: 2 }]);
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS - 1);
    });
    expect(removeDispatched(session.id)).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(removeDispatched(session.id)).toBe(true);
    expect(result.current.confirmDialog?.props.message).toMatch(
      /automatically force closed after one minute/i,
    );
    expect(readForcedSessionCleanupLedger()).toHaveLength(1);
    expect(invokedCommands()).toEqual(["disconnect_rdp"]);
  });

  it("bounds a hung call and a recheck by the original deadline, fencing late settlement", async () => {
    const { session, result } = setup();
    let finish!: () => void;
    mocks.invoke.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    let close!: Promise<boolean>;
    act(() => {
      close = result.current.handleSessionClose(session.id);
    });
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(55_000);
    });
    await expect(close).resolves.toBe(false);
    let recheck!: Promise<boolean>;
    act(() => {
      recheck = result.current.retrySessionClose(session.id);
    });
    expect(result.current.sessionCloseStates[session.id]?.phase).toBe(
      "closing",
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await expect(recheck).resolves.toBe(false);
    expect(removeDispatched(session.id)).toBe(true);
    await act(async () => {
      finish();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      mocks.dispatch.mock.calls.filter(([a]) => a.type === "REMOVE_SESSION"),
    ).toHaveLength(1);
    expect(mocks.emitEnded).not.toHaveBeenCalled();
  });

  it("removes a confirmed terminal actor before the deadline without recording an unconfirmed close", async () => {
    const { session, connection, result, rerender } = setup();
    act(() => {
      void result.current.handleSessionClose(session.id);
    });
    await flush();
    seed(
      [connection],
      [
        {
          ...session,
          status: "disconnected",
          backendSessionId: undefined,
          vpnLeaseOwnerIds: undefined,
          vpnLeaseBindings: undefined,
          lifecycleRevision: 3,
        },
      ],
    );
    rerender();
    expect(removeDispatched(session.id)).toBe(true);
    expect(result.current.sessionCloseStates[session.id]).toBeUndefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS);
    });
    expect(readForcedSessionCleanupLedger()).toEqual([]);
    expect(mocks.emitEnded).toHaveBeenCalledOnce();
  });

  it("never auto-removes a replacement actor occupying the same tab id", async () => {
    const { session, connection, result, rerender } = setup();
    act(() => {
      void result.current.handleSessionClose(session.id);
    });
    await flush();
    seed(
      [connection],
      [
        {
          ...session,
          backendSessionId: "new-worker",
          lifecycleActorGeneration: 2,
          lifecycleRevision: 3,
        },
      ],
    );
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS);
    });
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()[0].backendSessionId).toBe("new-worker");
    expect(readForcedSessionCleanupLedger()).toEqual([]);
    expect(result.current.sessionCloseStates[session.id]).toBeUndefined();
    expect(invokedCommands()).toEqual(["disconnect_rdp"]);
  });

  it("cancels the deadline on unmount", async () => {
    const { session, result, unmount } = setup();
    act(() => {
      void result.current.handleSessionClose(session.id);
    });
    await flush();
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS);
    });
    expect(removeDispatched(session.id)).toBe(false);
    expect(readForcedSessionCleanupLedger()).toEqual([]);
  });

  it("does not start the deadline while a close confirmation is awaiting input", async () => {
    const { session, result } = setup();
    mocks.settings.warnOnClose = true;
    let close!: Promise<boolean>;
    act(() => {
      close = result.current.handleSessionClose(session.id);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS * 2);
    });
    expect(invokedCommands()).toEqual([]);
    expect(removeDispatched(session.id)).toBe(false);
    act(() => {
      result.current.confirmDialog?.props.onCancel();
    });
    await expect(close).resolves.toBe(false);
  });

  it("never auto force closes an intentional detach", async () => {
    const { session, result, unmount } = setup();
    mocks.settings.rdpSessionClosePolicy = "detach";
    mocks.invoke.mockImplementation(() => new Promise(() => {}));
    act(() => {
      void result.current.handleSessionClose(session.id);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS * 2);
    });
    expect(invokedCommands()).toEqual(["detach_rdp_session"]);
    expect(removeDispatched(session.id)).toBe(false);
    expect(
      result.current.sessionCloseStates[session.id]?.autoForceCloseAt,
    ).toBeUndefined();
    unmount();
  });
});

describe("handleSessionClose — sessions with no live transport", () => {
  it.each(["cancel", "confirm", "changed", "replaced", "busy"] as const)(
    "preserves the vault close boundary for %s",
    async (scenario) => {
      const id = "vault-db-a";
      seed(
        [],
        [
          makeSession(id, "tool-credentialVault", {
            protocol: "tool:credentialVault",
            status: "connected",
            ownerDatabaseId: "db-a",
          }),
        ],
      );
      const state = {
        databaseId: "db-a",
        scopeKey: "db-a:1",
        dirty: true,
        busy: scenario === "busy",
        revision: 1,
      };
      let unregister = registerCredentialVaultDraft(id, () => ({ ...state }));
      try {
        const { result } = renderHook(() => useSessionManager());
        let closing!: Promise<boolean>;
        act(() => {
          closing = result.current.handleSessionClose(id);
        });
        expect(removeDispatched(id)).toBe(false);
        if (scenario === "busy") {
          expect(result.current.confirmDialog?.props.message).toContain(
            "still running",
          );
          await act(async () => {
            result.current.confirmDialog?.props.onConfirm();
            await closing;
          });
          expect(removeDispatched(id)).toBe(false);
          return;
        }
        expect(result.current.confirmDialog?.props.message).toContain(
          "unsaved credential",
        );
        if (scenario === "changed") state.revision++;
        if (scenario === "replaced") {
          unregister();
          unregister = registerCredentialVaultDraft(id, () => ({
            ...state,
            scopeKey: "db-a:2",
          }));
        }
        await act(async () => {
          if (scenario === "cancel")
            result.current.confirmDialog?.props.onCancel();
          else result.current.confirmDialog?.props.onConfirm();
          await closing;
        });
        expect(removeDispatched(id)).toBe(scenario === "confirm");
      } finally {
        unregister();
      }
    },
  );
  it("does not silently discard a protected document draft when closing its tool tab", async () => {
    seed(
      [],
      [
        makeSession("documents-db-a", "tool-documents", {
          protocol: "tool:documents",
          status: "connected",
        }),
      ],
    );
    const unregister = registerDocumentDraft("documents-db-a", () => ({
      databaseId: "db-a",
      dirty: true,
      busy: false,
      revision: 1,
    }));
    try {
      const { result } = renderHook(() => useSessionManager());
      expect(
        await closeOrPending(() =>
          result.current.handleSessionClose("documents-db-a"),
        ),
      ).toBe("pending");
      expect(removeDispatched("documents-db-a")).toBe(false);
    } finally {
      unregister();
    }
  });
  it("keeps a NAS instance on cancelled Close and awaits exact cleanup on confirmation", async () => {
    const conn = makeConnection("nas", {
      protocol: "synology",
      port: 5001,
      warnOnClose: true,
    });
    const session = makeSession("nas-tab", conn.id, {
      protocol: "synology",
      status: "connected",
    });
    seed([conn], [session]);
    let finish!: () => void;
    const cleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const release = registerSynologySession(session.id, cleanup);
    const { result } = renderHook(() => useSessionManager());
    let closing!: Promise<boolean>;
    act(() => {
      closing = result.current.handleSessionClose(session.id);
    });
    expect(result.current.confirmDialog?.props.message).toContain(
      session.name,
    );
    await act(async () => {
      result.current.confirmDialog?.props.onCancel();
      await expect(closing).resolves.toBe(false);
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(removeDispatched(session.id)).toBe(false);
    act(() => {
      closing = result.current.handleSessionClose(session.id);
    });
    await act(async () => {
      result.current.confirmDialog?.props.onConfirm();
      await Promise.resolve();
    });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(removeDispatched(session.id)).toBe(false);
    await act(async () => {
      finish();
      await closing;
    });
    expect(removeDispatched(session.id)).toBe(true);
    release();
  });
  it("closes an error SSH tab with no backend id: no confirm even with warnOnClose", async () => {
    const conn = makeConnection("ssh-1", { warnOnClose: true });
    const session = makeSession("s-error", conn.id);
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(session.id));

    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(removeDispatched(session.id)).toBe(true);
    expect(sessions()).toEqual([]);
    // No dialog of any kind was queued (confirm or alert).
    expect(result.current.confirmDialog).toBeNull();
    expect(mocks.logAction).not.toHaveBeenCalledWith(
      "error",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("disconnects an error MySQL tab through mysql_disconnect with its backend session id", async () => {
    const conn = makeConnection("mysql-1", { protocol: "mysql", port: 3306 });
    const session = makeSession("s-mysql", conn.id, {
      protocol: "mysql",
      backendSessionId: "mysql-backend-7",
    });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("mysql_disconnect", {
      sessionId: "mysql-backend-7",
    });
    expect(invokedCommands()).not.toContain("disconnect_db");
    expect(sessions()).toEqual([]);
  });

  it("disconnects an error MongoDB tab through mongo_disconnect with its backend session id", async () => {
    const conn = makeConnection("mongo-1", {
      protocol: "mongodb",
      port: 27017,
    });
    const session = makeSession("s-mongo", conn.id, {
      protocol: "mongodb",
      backendSessionId: "mongo-backend-3",
    });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("mongo_disconnect", {
      sessionId: "mongo-backend-3",
    });
    expect(sessions()).toEqual([]);
  });

  it("skips the MySQL backend disconnect when the tab never got a backend session id", async () => {
    const conn = makeConnection("mysql-2", { protocol: "mysql", port: 3306 });
    const session = makeSession("s-mysql-none", conn.id, { protocol: "mysql" });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(invokedCommands()).not.toContain("mysql_disconnect");
    expect(invokedCommands()).not.toContain("disconnect_db");
    expect(sessions()).toEqual([]);
  });

  it("closes a connecting SSH tab without confirmation", async () => {
    const conn = makeConnection("ssh-2");
    const session = makeSession("s-connecting", conn.id, {
      status: "connecting",
    });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(sessions()).toEqual([]);
    expect(result.current.confirmDialog).toBeNull();
  });

  it("still removes an error SSH tab when disconnect_ssh rejects: logs + alerts", async () => {
    const conn = makeConnection("ssh-3");
    const session = makeSession("s-backend", conn.id, {
      backendSessionId: "native-ssh",
      vpnLeaseOwnerId: "owner-1",
      vpnLeaseOwnerIds: ["owner-1"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-1",
          backendSessionId: "native-ssh",
          protocol: "ssh",
          status: "cleanup-pending",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string) =>
      command === "disconnect_ssh"
        ? Promise.reject(new Error("transport cleanup timeout"))
        : Promise.resolve(undefined),
    );

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(invokedCommands()).toContain("disconnect_ssh");
    expect(removeDispatched(session.id)).toBe(true);
    expect(sessions()).toEqual([]);
    expect(mocks.logAction).toHaveBeenCalledWith(
      "error",
      "Session cleanup incomplete",
      conn.id,
      expect.stringMatching(/VPN manager/i),
    );
    // Non-blocking alert was queued (an alert dialog has no cancel handler).
    expect(result.current.confirmDialog).not.toBeNull();
    expect(result.current.confirmDialog?.props.onCancel).toBeUndefined();
    expect(result.current.confirmDialog?.props.message).toMatch(
      /cleanup did not complete/i,
    );
    expect(mocks.beginEnding).toHaveBeenCalledWith(session.id);
  });

  it("removes an error SSH tab whose VPN owner ids have no backend id (owner-only branch)", async () => {
    const conn = makeConnection("ssh-4");
    const session = makeSession("s-owner-only", conn.id, {
      vpnLeaseOwnerIds: ["owner-stale"],
    });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(sessions()).toEqual([]);
    expect(mocks.logAction).toHaveBeenCalledWith(
      "error",
      "Session cleanup incomplete",
      conn.id,
      expect.stringMatching(/cannot be released automatically/i),
    );
    expect(result.current.confirmDialog?.props.onCancel).toBeUndefined();
    expect(result.current.confirmDialog?.props.message).toMatch(
      /VPN ownership/i,
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "disconnect_ssh",
      expect.anything(),
    );
  });

  it.each(["detach", "ask"] as const)(
    "connecting RDP tab with close policy %s is disconnected, never detached, no dialog",
    async (policy) => {
      mocks.settings.rdpSessionClosePolicy = policy;
      const conn = makeConnection("rdp-1", { protocol: "rdp", port: 3389 });
      const session = makeSession("s-rdp-connecting", conn.id, {
        protocol: "rdp",
        status: "connecting",
        backendSessionId: "native-rdp",
      });
      seed([conn], [session]);

      const { result } = renderHook(() => useSessionManager());
      const outcome = await closeOrPending(() =>
        result.current.handleSessionClose(session.id),
      );

      expect(outcome).toBe(true);
      expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "native-rdp",
      });
      expect(invokedCommands()).not.toContain("detach_rdp_session");
      expect(removeDispatched(session.id)).toBe(true);
      expect(sessions()).toEqual([]);
      expect(
        mocks.dispatch.mock.calls.some(
          ([action]) =>
            action.type === "UPDATE_SESSION" &&
            (action.payload as ConnectionSession).layout?.isDetached === true,
        ),
      ).toBe(false);
      expect(result.current.confirmDialog).toBeNull();
    },
  );

  it("error RDP tab with a per-connection 'ask' policy closes without asking", async () => {
    const conn = makeConnection("rdp-ask", {
      protocol: "rdp",
      port: 3389,
      rdpSettings: {
        advanced: { sessionClosePolicy: "ask" },
      } as unknown as Connection["rdpSettings"],
    });
    const session = makeSession("s-rdp-error", conn.id, { protocol: "rdp" });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(sessions()).toEqual([]);
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(result.current.confirmDialog).toBeNull();
  });

  it("error RDP tab with a backend id whose disconnect_rdp rejects is still removed and logged", async () => {
    const conn = makeConnection("rdp-2", { protocol: "rdp", port: 3389 });
    const session = makeSession("s-rdp-failed", conn.id, {
      protocol: "rdp",
      backendSessionId: "native-rdp-failed",
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string) =>
      command === "disconnect_rdp"
        ? Promise.reject(new Error("no such session"))
        : Promise.resolve(undefined),
    );

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "native-rdp-failed",
    });
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(sessions()).toEqual([]);
    expect(mocks.logAction).toHaveBeenCalledWith(
      "error",
      "Session cleanup incomplete",
      conn.id,
      expect.stringMatching(/RDP backend\/VPN cleanup did not complete/i),
    );
  });

  it.each(["detach", "ask", "disconnect"] as const)(
    "closes a cleanly ended RDP tab under the %s policy without targeting the missing backend",
    async (policy) => {
      mocks.settings.rdpSessionClosePolicy = policy;
      const conn = makeConnection("rdp-ended", {
        protocol: "rdp",
        port: 3389,
      });
      const session = makeSession("s-rdp-ended", conn.id, {
        protocol: "rdp",
        status: "disconnected",
        backendSessionId: undefined,
        vpnLeaseOwnerId: undefined,
        vpnLeaseOwnerIds: undefined,
        vpnLeaseBindings: undefined,
      });
      seed([conn], [session]);

      const { result } = renderHook(() => useSessionManager());
      act(() => result.current.setActiveSessionId(session.id));
      const outcome = await closeOrPending(() =>
        result.current.handleSessionClose(session.id),
      );

      expect(outcome).toBe(true);
      expect(removeDispatched(session.id)).toBe(true);
      expect(sessions()).toEqual([]);
      expect(invokedCommands()).not.toContain("detach_rdp_session");
      expect(invokedCommands()).not.toContain("disconnect_rdp");
      expect(result.current.confirmDialog).toBeNull();
      expect(mocks.beginEnding).toHaveBeenCalledWith(session.id);
      expect(mocks.emitEnded).toHaveBeenCalledWith(
        expect.objectContaining({ id: session.id, status: "disconnected" }),
        conn,
        { reason: "user" },
      );
    },
  );

  it("does not confuse a viewer-detached RDP marker with an ended backend", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-detached-viewer", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("s-rdp-detached-viewer", conn.id, {
      protocol: "rdp",
      status: "disconnected",
      backendSessionId: "native-rdp-live",
    });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("detach_rdp_session", {
      sessionId: "native-rdp-live",
    });
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()[0]?.layout?.isDetached).toBe(true);
  });

  it("routes an ended RDP actor with retained VPN evidence through fail-closed cleanup, never detach", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-ended-vpn", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("s-rdp-ended-vpn", conn.id, {
      protocol: "rdp",
      status: "disconnected",
      backendSessionId: undefined,
      vpnLeaseOwnerId: "owner-rdp-ended",
      vpnLeaseOwnerIds: ["owner-rdp-ended"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-rdp-ended",
          backendSessionId: "native-rdp-ended",
          protocol: "rdp",
          status: "backend-closed",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string) =>
      command === "release_vpn_leases"
        ? Promise.resolve({
            owner_id: "owner-rdp-ended",
            released: [],
            errors: ["provider still stopping"],
          })
        : Promise.resolve(undefined),
    );

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(false);
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(invokedCommands()).not.toContain("disconnect_rdp");
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: "owner-rdp-ended",
    });
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()[0]).toEqual(
      expect.objectContaining({
        status: "error",
        vpnLeaseOwnerIds: ["owner-rdp-ended"],
        errorMessage: expect.stringMatching(/VPN cleanup needs attention/i),
      }),
    );
  });

  it("uses backend-scoped close proof when a terminal row retains an older pending RDP actor", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-ended-multi", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("s-rdp-ended-multi", conn.id, {
      protocol: "rdp",
      status: "disconnected",
      backendSessionId: undefined,
      vpnLeaseOwnerId: "owner-ended-a",
      vpnLeaseOwnerIds: ["owner-ended-a", "owner-pending-c"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-ended-a",
          backendSessionId: "native-ended-a",
          protocol: "rdp",
          status: "backend-closed",
        },
        {
          ownerId: "owner-pending-c",
          backendSessionId: "native-pending-c",
          protocol: "rdp",
          status: "cleanup-pending",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "release_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        return Promise.resolve({ owner_id: ownerId, released: [], errors: [] });
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(mocks.invoke).not.toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "native-ended-a",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "native-pending-c",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: "owner-ended-a",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: "owner-pending-c",
    });
    expect(removeDispatched(session.id)).toBe(true);
    expect(sessions()).toEqual([]);
  });

  it("keeps a terminal RDP tab when backend cleanup leaves uncorrelated owner-only evidence", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-ended-owner-only", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("s-rdp-ended-owner-only", conn.id, {
      protocol: "rdp",
      // Async terminal cleanup reports ambiguous legacy evidence as an error,
      // while the absent direct backend and closed A binding still prove the
      // native actor has ended.
      status: "error",
      backendSessionId: undefined,
      errorMessage:
        "RDP backend closed, but this older session has multiple uncorrelated lease owners.",
      vpnLeaseOwnerId: "owner-ended-a",
      vpnLeaseOwnerIds: ["owner-ended-a", "owner-legacy-b", "owner-legacy-c"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-ended-a",
          backendSessionId: "native-ended-a",
          protocol: "rdp",
          status: "backend-closed",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "release_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        return Promise.resolve({ owner_id: ownerId, released: [], errors: [] });
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(false);
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(invokedCommands()).not.toContain("disconnect_rdp");
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: "owner-ended-a",
    });
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()).toEqual([
      expect.objectContaining({
        id: session.id,
        status: "error",
        vpnLeaseOwnerId: "owner-legacy-b",
        vpnLeaseOwnerIds: ["owner-legacy-b", "owner-legacy-c"],
        vpnLeaseBindings: undefined,
        errorMessage: expect.stringMatching(/uncorrelated session record/i),
      }),
    ]);
  });

  it("does not treat an error RDP row with only cleanup-pending proof as an ended actor", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-pending-owner-only", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("s-rdp-pending-owner-only", conn.id, {
      protocol: "rdp",
      status: "error",
      backendSessionId: undefined,
      vpnLeaseOwnerId: "owner-pending-a",
      vpnLeaseOwnerIds: ["owner-pending-a"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-pending-a",
          backendSessionId: "native-pending-a",
          protocol: "rdp",
          status: "cleanup-pending",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "release_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        return Promise.resolve({ owner_id: ownerId, released: [], errors: [] });
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "native-pending-a",
    });
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(removeDispatched(session.id)).toBe(true);
    expect(sessions()).toEqual([]);
  });

  it("disconnects a cleanup-pending RDP actor but keeps its uncorrelated owners fail-closed", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-pending-orphans", {
      protocol: "rdp",
      port: 3389,
    });
    const session = makeSession("s-rdp-pending-orphans", conn.id, {
      protocol: "rdp",
      status: "error",
      backendSessionId: undefined,
      vpnLeaseOwnerId: "owner-pending-a",
      vpnLeaseOwnerIds: ["owner-pending-a", "owner-legacy-b", "owner-legacy-c"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-pending-a",
          backendSessionId: "native-pending-a",
          protocol: "rdp",
          status: "cleanup-pending",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "release_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        return Promise.resolve({ owner_id: ownerId, released: [], errors: [] });
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "native-pending-a",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: "owner-pending-a",
    });
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()).toEqual([
      expect.objectContaining({
        id: session.id,
        status: "error",
        vpnLeaseOwnerId: "owner-legacy-b",
        vpnLeaseOwnerIds: ["owner-legacy-b", "owner-legacy-c"],
        vpnLeaseBindings: undefined,
        errorMessage: expect.stringMatching(/uncorrelated session record/i),
      }),
    ]);
  });

  it("does not let one terminal row suppress disconnect when an associated row still has pending proof", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-associated-proof", {
      protocol: "rdp",
      port: 3389,
    });
    const terminal = makeSession("s-rdp-associated-terminal", conn.id, {
      protocol: "rdp",
      status: "disconnected",
      backendSessionId: undefined,
      vpnLeaseOwnerId: "owner-associated-closed",
      vpnLeaseOwnerIds: ["owner-associated-closed"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-associated-closed",
          backendSessionId: "native-associated",
          protocol: "rdp",
          status: "backend-closed",
        },
      ],
    });
    const associatedPending = makeSession("s-rdp-associated-pending", conn.id, {
      protocol: "rdp",
      status: "error",
      backendSessionId: "native-associated",
      vpnLeaseOwnerId: "owner-associated-pending",
      vpnLeaseOwnerIds: ["owner-associated-pending"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-associated-pending",
          backendSessionId: "native-associated",
          protocol: "rdp",
          status: "cleanup-pending",
        },
      ],
    });
    seed([conn], [terminal, associatedPending]);
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "release_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        return Promise.resolve({ owner_id: ownerId, released: [], errors: [] });
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(terminal.id),
    );

    expect(outcome).toBe(true);
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "native-associated",
    });
    expect(removeDispatched(terminal.id)).toBe(true);
  });

  it("closes the tab when RDP ends while its detach request is in flight", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-close-race", {
      protocol: "rdp",
      port: 3389,
    });
    const connected = makeSession("s-rdp-close-race", conn.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "native-rdp-race",
    });
    seed([conn], [connected]);

    let rejectDetach!: (reason: Error) => void;
    const detachPending = new Promise<never>((_resolve, reject) => {
      rejectDetach = reject;
    });
    mocks.invoke.mockImplementation((command: string) =>
      command === "detach_rdp_session"
        ? detachPending
        : Promise.resolve(undefined),
    );

    const { result, rerender } = renderHook(() => useSessionManager());
    let closePromise!: Promise<boolean>;
    act(() => {
      closePromise = result.current.handleSessionClose(connected.id);
    });
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("detach_rdp_session", {
        sessionId: "native-rdp-race",
      }),
    );

    seed(
      [conn],
      [
        {
          ...connected,
          status: "disconnected",
          backendSessionId: undefined,
          vpnLeaseOwnerId: undefined,
          vpnLeaseOwnerIds: undefined,
          vpnLeaseBindings: undefined,
        },
      ],
    );
    rerender();
    rejectDetach(new Error("RDP session no longer exists"));

    let outcome = false;
    await act(async () => {
      outcome = await closePromise;
    });

    expect(outcome).toBe(true);
    expect(removeDispatched(connected.id)).toBe(true);
    expect(sessions()).toEqual([]);
    expect(
      mocks.dispatch.mock.calls.some(
        ([action]) =>
          action.type === "UPDATE_SESSION" &&
          (action.payload as ConnectionSession).errorMessage?.includes(
            "RDP detach failed",
          ),
      ),
    ).toBe(false);
  });

  it("keeps the first close pending until terminal RDP VPN cleanup settles", async () => {
    mocks.settings.rdpSessionClosePolicy = "detach";
    const conn = makeConnection("rdp-close-vpn-race", {
      protocol: "rdp",
      port: 3389,
    });
    const connected = makeSession("s-rdp-close-vpn-race", conn.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "native-rdp-vpn-race",
      vpnLeaseOwnerId: "owner-rdp-vpn-race",
      vpnLeaseOwnerIds: ["owner-rdp-vpn-race"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-rdp-vpn-race",
          backendSessionId: "native-rdp-vpn-race",
          protocol: "rdp",
          status: "active",
        },
      ],
    });
    seed([conn], [connected]);

    let resolveDetach!: () => void;
    const detachPending = new Promise<void>((resolve) => {
      resolveDetach = resolve;
    });
    mocks.invoke.mockImplementation((command: string) =>
      command === "detach_rdp_session"
        ? detachPending
        : Promise.resolve(undefined),
    );

    const { result, rerender } = renderHook(() => useSessionManager());
    let closePromise!: Promise<boolean>;
    act(() => {
      closePromise = result.current.handleSessionClose(connected.id);
    });
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("detach_rdp_session", {
        sessionId: "native-rdp-vpn-race",
      }),
    );

    const terminalWithCleanup: ConnectionSession = {
      ...connected,
      status: "disconnected",
      backendSessionId: undefined,
      vpnLeaseBindings: [
        {
          ownerId: "owner-rdp-vpn-race",
          backendSessionId: "native-rdp-vpn-race",
          protocol: "rdp",
          status: "backend-closed",
        },
      ],
    };
    seed([conn], [terminalWithCleanup]);
    rerender();
    await act(async () => {
      resolveDetach();
      await detachPending;
      await Promise.resolve();
    });

    let closeSettled = false;
    void closePromise.then(() => {
      closeSettled = true;
    });
    await act(async () => Promise.resolve());
    expect(closeSettled).toBe(false);
    expect(removeDispatched(connected.id)).toBe(false);

    seed(
      [conn],
      [
        {
          ...terminalWithCleanup,
          vpnLeaseOwnerId: undefined,
          vpnLeaseOwnerIds: undefined,
          vpnLeaseBindings: undefined,
        },
      ],
    );
    rerender();

    let outcome = false;
    await act(async () => {
      outcome = await closePromise;
    });

    expect(outcome).toBe(true);
    expect(
      mocks.dispatch.mock.calls.filter(
        ([action]) =>
          action.type === "REMOVE_SESSION" && action.payload === connected.id,
      ),
    ).toHaveLength(1);
    expect(sessions()).toEqual([]);
    expect(
      mocks.dispatch.mock.calls.some(
        ([action]) =>
          action.type === "UPDATE_SESSION" &&
          (action.payload as ConnectionSession).layout?.isDetached === true,
      ),
    ).toBe(false);
  });

  it("integration panel in error state is removed even when provider cleanup rejects", async () => {
    const conn = makeConnection("grafana", {
      protocol: "integration:grafana",
      integration: { descriptorKey: "grafana", instanceId: "inst" },
    } as Partial<Connection>);
    const session = makeSession("s-integration", conn.id, {
      protocol: "integration:grafana",
      integration: conn.integration,
    });
    seed([conn], [session]);
    mocks.releaseIntegrationSession.mockRejectedValueOnce(
      new Error("provider cleanup failed"),
    );

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.releaseIntegrationSession).toHaveBeenCalledWith(session.id);
    expect(removeDispatched(session.id)).toBe(true);
    expect(sessions()).toEqual([]);
    expect(
      mocks.dispatch.mock.calls.some(
        ([action]) =>
          action.type === "UPDATE_SESSION" &&
          /kept open/i.test(
            (action.payload as ConnectionSession).errorMessage ?? "",
          ),
      ),
    ).toBe(false);
    expect(mocks.logAction).toHaveBeenCalledWith(
      "error",
      "Session cleanup incomplete",
      conn.id,
      expect.stringMatching(/Integration cleanup failed/i),
    );
    expect(result.current.confirmDialog?.props.onCancel).toBeUndefined();
  });

  it("singleConnectionMode authoritative close of a failed session returns true", async () => {
    const conn = makeConnection("ssh-auth");
    const session = makeSession("s-auth", conn.id);
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id, session),
    );

    expect(outcome).toBe(true);
    expect(sessions()).toEqual([]);
  });

  it("moves the active tab to the next remaining session", async () => {
    const conn = makeConnection("ssh-5");
    const failed = makeSession("s-failed", conn.id);
    const other = makeSession("s-other", conn.id, { status: "disconnected" });
    seed([conn], [failed, other]);

    const { result } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(failed.id));
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(failed.id),
    );

    expect(outcome).toBe(true);
    expect(result.current.activeSessionId).toBe(other.id);
  });
});

describe("handleSessionClose — one policy confirmation per close action", () => {
  it.each([
    {
      protocol: "https",
      active: true,
      activeSetting: true,
      globalWarn: true,
      override: undefined,
      prompt: true,
    },
    {
      protocol: "http",
      active: true,
      activeSetting: true,
      globalWarn: true,
      override: undefined,
      prompt: true,
    },
    {
      protocol: "ssh",
      active: true,
      activeSetting: true,
      globalWarn: true,
      override: undefined,
      prompt: true,
    },
    {
      protocol: "https",
      active: true,
      activeSetting: false,
      globalWarn: true,
      override: undefined,
      prompt: true,
    },
    {
      protocol: "https",
      active: true,
      activeSetting: true,
      globalWarn: false,
      override: false,
      prompt: true,
    },
    {
      protocol: "https",
      active: true,
      activeSetting: false,
      globalWarn: false,
      override: true,
      prompt: true,
    },
    {
      protocol: "https",
      active: true,
      activeSetting: false,
      globalWarn: true,
      override: false,
      prompt: false,
    },
    {
      protocol: "https",
      active: true,
      activeSetting: false,
      globalWarn: false,
      override: undefined,
      prompt: false,
    },
    {
      protocol: "https",
      active: false,
      activeSetting: true,
      globalWarn: false,
      override: false,
      prompt: false,
    },
    {
      protocol: "https",
      active: false,
      activeSetting: true,
      globalWarn: true,
      override: undefined,
      prompt: true,
    },
  ] as const)(
    "honors active/global/per-connection settings once: %j",
    async (scenario) => {
      mocks.settings.confirmCloseActiveTab = scenario.activeSetting;
      mocks.settings.warnOnClose = scenario.globalWarn;
      const connection = makeConnection("website-close", {
        protocol: scenario.protocol,
        warnOnClose: scenario.override,
      });
      const session = makeSession("redirect-close", connection.id, {
        protocol: scenario.protocol,
        status: "connected",
        name: "Redirect — example-nas.quickconnect.to",
      });
      seed([connection], [session]);
      const { result } = renderHook(() => useSessionManager());
      if (scenario.active)
        act(() => result.current.setActiveSessionId(session.id));
      let closing!: Promise<boolean>;
      act(() => {
        closing = result.current.handleSessionClose(session.id);
      });
      if (scenario.prompt) {
        expect(result.current.confirmDialog?.props.onCancel).toBeTypeOf(
          "function",
        );
        expect(removeDispatched(session.id)).toBe(false);
        expect(mocks.beginEnding).not.toHaveBeenCalled();
        expect(mocks.executeScriptsForTrigger).not.toHaveBeenCalled();
        if (scenario.active && scenario.activeSetting)
          expect(result.current.confirmDialog?.props.message).toContain(
            session.name,
          );
        act(() => result.current.confirmDialog?.props.onConfirm());
      } else expect(result.current.confirmDialog).toBeNull();
      // A second policy prompt would leave this exact close promise pending.
      expect(await closeOrPending(() => closing)).toBe(true);
      expect(result.current.confirmDialog).toBeNull();
      expect(
        mocks.dispatch.mock.calls.filter(
          ([action]) =>
            action.type === "REMOVE_SESSION" && action.payload === session.id,
        ),
      ).toHaveLength(1);
    },
  );

  it("cancelling the single redirect close leaves the active tab and lifecycle intact, then allows a fresh attempt", async () => {
    const connection = makeConnection("website-cancel", { protocol: "https" });
    const session = makeSession("redirect-cancel", connection.id, {
      protocol: "https",
      status: "connected",
      name: "Redirect — example-nas.quickconnect.to",
    });
    seed([connection], [session]);
    const { result } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(session.id));
    let closing!: Promise<boolean>;
    let duplicate!: Promise<boolean>;
    act(() => {
      closing = result.current.handleSessionClose(session.id);
      duplicate = result.current.handleSessionClose(session.id);
    });
    expect(duplicate).toBe(closing);
    await act(async () => {
      result.current.confirmDialog?.props.onCancel();
      expect(await closing).toBe(false);
    });
    expect(result.current.activeSessionId).toBe(session.id);
    expect(sessions()).toEqual([session]);
    expect(mocks.beginEnding).not.toHaveBeenCalled();
    expect(mocks.executeScriptsForTrigger).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(result.current.confirmDialog).toBeNull();
    act(() => {
      closing = result.current.handleSessionClose(session.id);
    });
    act(() => result.current.confirmDialog?.props.onConfirm());
    expect(await closeOrPending(() => closing)).toBe(true);
    expect(result.current.confirmDialog).toBeNull();
  });

  it.each([
    { policy: "ask", active: true, warn: true, prompt: true },
    { policy: "ask", active: false, warn: false, prompt: true },
    { policy: "disconnect", active: true, warn: true, prompt: true },
    { policy: "disconnect", active: true, warn: false, prompt: true },
    { policy: "disconnect", active: false, warn: false, prompt: false },
    { policy: "detach", active: true, warn: true, prompt: true },
    { policy: "detach", active: false, warn: true, prompt: false },
  ] as const)(
    "keeps one RDP outcome-specific confirmation: %j",
    async (scenario) => {
      mocks.settings.rdpSessionClosePolicy = scenario.policy;
      mocks.settings.warnOnClose = scenario.warn;
      const connection = makeConnection("rdp-one-prompt", { protocol: "rdp" });
      const session = makeSession("rdp-one-prompt-session", connection.id, {
        protocol: "rdp",
        status: "connected",
        backendSessionId: "rdp-native",
      });
      seed([connection], [session]);
      const { result } = renderHook(() => useSessionManager());
      if (scenario.active)
        act(() => result.current.setActiveSessionId(session.id));
      let closing!: Promise<boolean>;
      act(() => {
        closing = result.current.handleSessionClose(session.id);
      });
      if (scenario.prompt) {
        expect(result.current.confirmDialog?.props.message).toContain(
          scenario.policy === "disconnect"
            ? "Disconnect"
            : "keep running in the background",
        );
        expect(result.current.confirmDialog?.props.message).toContain(session.name);
        expect(result.current.confirmDialog?.props.message).toContain(session.hostname);
        expect(mocks.invoke).not.toHaveBeenCalled();
        act(() => result.current.confirmDialog?.props.onConfirm());
      } else expect(result.current.confirmDialog).toBeNull();
      expect(await closeOrPending(() => closing)).toBe(true);
      expect(result.current.confirmDialog).toBeNull();
      expect(mocks.invoke).toHaveBeenCalledWith(
        scenario.policy === "disconnect"
          ? "disconnect_rdp"
          : "detach_rdp_session",
        { sessionId: "rdp-native" },
      );
      expect(invokedCommands()).not.toContain(
        scenario.policy === "disconnect"
          ? "detach_rdp_session"
          : "disconnect_rdp",
      );
    },
  );

  it("honors an explicit RDP policy override and cancellation without disconnecting or detaching", async () => {
    const connection = makeConnection("rdp-override", {
      protocol: "rdp",
      rdpSettings: {
        advanced: { sessionClosePolicy: "disconnect" },
      } as Connection["rdpSettings"],
    });
    const session = makeSession("rdp-override-session", connection.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "rdp-native",
    });
    seed([connection], [session]);
    const { result } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(session.id));
    let closing!: Promise<boolean>;
    act(() => {
      closing = result.current.handleSessionClose(session.id);
    });
    expect(result.current.confirmDialog?.props.message).toContain(
      `Disconnect “${session.name}”`,
    );
    await act(async () => {
      result.current.confirmDialog?.props.onCancel();
      expect(await closing).toBe(false);
    });
    expect(sessions()).toEqual([session]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.beginEnding).not.toHaveBeenCalled();
  });

  it("Ctrl+W uses the same single-confirmation close policy", async () => {
    const connection = makeConnection("website-shortcut", {
      protocol: "https",
    });
    const session = makeSession("website-shortcut-session", connection.id, {
      protocol: "https",
      status: "connected",
    });
    seed([connection], [session]);
    const { result } = renderHook(() => {
      const manager = useSessionManager();
      useCloseTabShortcut(
        mocks.holder.state.sessions,
        manager.activeSessionId,
        manager.handleSessionClose,
      );
      return manager;
    });
    act(() => result.current.setActiveSessionId(session.id));
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "w",
          ctrlKey: true,
          cancelable: true,
        }),
      );
    });
    expect(result.current.confirmDialog?.props.message).toContain(session.name);
    const closing = result.current.handleSessionClose(session.id);
    act(() => result.current.confirmDialog?.props.onConfirm());
    expect(await closeOrPending(() => closing)).toBe(true);
    expect(result.current.confirmDialog).toBeNull();
    expect(removeDispatched(session.id)).toBe(true);
  });

  it("an authoritative already-approved website close does not ask again", async () => {
    const connection = makeConnection("website-authoritative", {
      protocol: "https",
    });
    const session = makeSession(
      "website-authoritative-session",
      connection.id,
      { protocol: "https", status: "connected" },
    );
    seed([connection], [session]);
    const { result } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(session.id));
    expect(
      await closeOrPending(() =>
        result.current.handleSessionClose(session.id, session),
      ),
    ).toBe(true);
    expect(result.current.confirmDialog).toBeNull();
  });
});

describe("handleSessionClose — negative controls (live sessions keep fail-closed semantics)", () => {
  it("connected SSH with failing VPN cleanup still returns false and stays", async () => {
    mocks.settings.warnOnClose = false;
    mocks.settings.confirmCloseActiveTab = false;
    const conn = makeConnection("ssh-live", { warnOnClose: false });
    const session = makeSession("s-live", conn.id, {
      status: "connected",
      backendSessionId: "native-live",
      vpnLeaseOwnerId: "owner-live",
      vpnLeaseOwnerIds: ["owner-live"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-live",
          backendSessionId: "native-live",
          protocol: "ssh",
          status: "active",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string) =>
      command === "disconnect_ssh"
        ? Promise.reject(new Error("transport cleanup timeout"))
        : Promise.resolve(undefined),
    );

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(false);
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()).toEqual([
      expect.objectContaining({ id: session.id, status: "error" }),
    ]);
    expect(mocks.logAction).not.toHaveBeenCalledWith(
      "error",
      "Session cleanup incomplete",
      expect.anything(),
      expect.anything(),
    );
  });

  it("connected SSH with warnOnClose still asks for confirmation", async () => {
    const conn = makeConnection("ssh-warn", { warnOnClose: true });
    const session = makeSession("s-warn", conn.id, { status: "connected" });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe("pending");
    expect(result.current.confirmDialog?.props.message).toContain(session.name);
    expect(result.current.confirmDialog?.props.message).toContain(session.hostname);
    expect(sessions()).toHaveLength(1);
  });

  it("disconnects the exact RDP backend when no close policy is configured", async () => {
    mocks.settings.rdpSessionClosePolicy = undefined;
    mocks.settings.warnOnClose = false;
    mocks.settings.confirmCloseActiveTab = false;
    const connection = makeConnection("rdp-default", { protocol: "rdp" });
    const session = makeSession("rdp-default-session", connection.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "native-rdp-default",
    });
    seed([connection], [session]);

    const { result } = renderHook(() => useSessionManager());
    expect(await closeOrPending(() => result.current.handleSessionClose(session.id))).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: session.backendSessionId,
    });
    expect(invokedCommands()).not.toContain("detach_rdp_session");
    expect(removeDispatched(session.id)).toBe(true);
  });

  it("connected RDP with 'detach' policy still detaches instead of disconnecting", async () => {
    const conn = makeConnection("rdp-live", { protocol: "rdp", port: 3389 });
    const session = makeSession("s-rdp-live", conn.id, {
      protocol: "rdp",
      status: "connected",
      backendSessionId: "native-rdp-live",
    });
    seed([conn], [session]);

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("detach_rdp_session", {
      sessionId: "native-rdp-live",
    });
    expect(invokedCommands()).not.toContain("disconnect_rdp");
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()).toEqual([
      expect.objectContaining({
        id: session.id,
        layout: expect.objectContaining({ isDetached: true }),
      }),
    ]);
  });

  it("error session with an ACTIVE VPN binding stays fail-closed (intended exception)", async () => {
    mocks.settings.warnOnClose = false;
    const conn = makeConnection("ssh-active-route", { warnOnClose: false });
    const session = makeSession("s-active-route", conn.id, {
      status: "error",
      backendSessionId: "native-route",
      vpnLeaseOwnerId: "owner-route",
      vpnLeaseOwnerIds: ["owner-route"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-route",
          backendSessionId: "native-route",
          protocol: "ssh",
          status: "active",
        },
      ],
    });
    seed([conn], [session]);
    mocks.invoke.mockImplementation((command: string) =>
      command === "disconnect_ssh"
        ? Promise.reject(new Error("transport cleanup timeout"))
        : Promise.resolve(undefined),
    );

    const { result } = renderHook(() => useSessionManager());
    const outcome = await closeOrPending(() =>
      result.current.handleSessionClose(session.id),
    );

    expect(outcome).toBe(false);
    expect(removeDispatched(session.id)).toBe(false);
    expect(sessions()).toHaveLength(1);
  });
});

describe("restoreSession duplicate check", () => {
  it.each(["ssh", "http", "https", "rdp"] as const)(
    "restores another %s tab for the same saved connection without replacing its live peer",
    async (protocol) => {
      const connection = makeConnection("shared-saved-connection", {
        protocol,
      });
      const peer = makeSession("live-peer", connection.id, {
        protocol,
        status: "connected",
        backendSessionId: "peer-actor",
      });
      seed([connection], [peer]);
      const { result, rerender } = renderHook(() => useSessionManager());
      const persisted = {
        id: "restored-second-tab",
        connectionId: connection.id,
        name: connection.name,
        protocol,
        hostname: connection.hostname,
        status: "connected" as const,
      };
      await act(async () => {
        await result.current.restoreSession(persisted, connection);
      });
      expect(sessions()).toHaveLength(2);
      expect(sessions()[0]).toEqual(peer);
      expect(sessions()[1]).toMatchObject({
        id: persisted.id,
        connectionId: connection.id,
      });
      expect(sessions()[1].backendSessionId).toBeUndefined();
      rerender();
      await act(async () => {
        await result.current.restoreSession(persisted, connection);
      });
      expect(sessions()).toHaveLength(2);
    },
  );

  it("reads current state, not the render-time closure", async () => {
    const conn = makeConnection("ssh-restore");
    seed([conn], []);
    const { result, rerender } = renderHook(() => useSessionManager());

    // Capture the closure the lifecycle hook would hold in a timer.
    const staleRestore = result.current.restoreSession;

    act(() => {
      mocks.dispatch({
        type: "ADD_SESSION",
        payload: makeSession("restored-1", conn.id, {
          status: "disconnected",
        }),
      });
    });
    rerender();
    mocks.dispatch.mockClear();

    await act(async () => {
      await staleRestore(
        {
          id: "restored-1",
          connectionId: conn.id,
          name: conn.name,
          protocol: "ssh",
          hostname: conn.hostname,
          status: "disconnected",
        },
        conn,
      );
    });

    expect(
      mocks.dispatch.mock.calls.some(
        ([action]) => action.type === "ADD_SESSION",
      ),
    ).toBe(false);
    expect(sessions()).toHaveLength(1);
    expect(result.current.activeSessionId).toBe("restored-1");
  });
});
