import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getUnsupportedDirectSessionMessage,
  isSingletonIntegrationProtocol,
  useSessionManager,
  usesGenericSessionTimer,
} from "../../src/hooks/session/useSessionManager";
import { PROTOCOL_OPTIONS } from "../../src/hooks/connection/useConnectionEditor";
import type {
  Connection,
  ConnectionProtocol,
  ConnectionSession,
} from "../../src/types/connection/connection";
import { SettingsManager } from "../../src/utils/settings/settingsManager";
import {
  clearRuntimeConnectionsForTests,
  registerRuntimeConnection,
  resolveRuntimeConnection,
} from "../../src/utils/session/runtimeConnectionRegistry";
import { DEFAULT_SESSION_CLOSE_TIMEOUT_MS } from "../../src/utils/session/sessionClose";
import {
  FORCED_SESSION_CLEANUP_LEDGER_KEY,
  readForcedSessionCleanupLedger,
} from "../../src/utils/session/forcedSessionCleanupLedger";

const connectionMocks = vi.hoisted(() => ({
  state: {
    sessions: [] as ConnectionSession[],
    connections: [] as Connection[],
  },
  dispatch: vi.fn(),
  executeScriptsForTrigger: vi.fn(),
  startChecking: vi.fn(),
  stopChecking: vi.fn(),
  invoke: vi.fn(),
  reconnectIntegrationSession: vi.fn(),
  releaseIntegrationSession: vi.fn(),
  genericTimerProtocols: new Set<string>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => connectionMocks.invoke(...args),
}));

vi.mock("../../src/hooks/integrations/IntegrationSessionLifecycle", () => ({
  reconnectIntegrationSession: (sessionId: string) =>
    connectionMocks.reconnectIntegrationSession(sessionId),
  releaseIntegrationSession: (sessionId: string) =>
    connectionMocks.releaseIntegrationSession(sessionId),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("../../src/contexts/useConnections", () => ({
  useConnections: () => ({
    state: connectionMocks.state,
    dispatch: connectionMocks.dispatch,
  }),
}));

vi.mock("../../src/utils/recording/scriptEngine", () => ({
  ScriptEngine: {
    getInstance: () => ({
      executeScriptsForTrigger: connectionMocks.executeScriptsForTrigger,
    }),
  },
}));

vi.mock("../../src/utils/session/protocolAvailability", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/utils/session/protocolAvailability")
  >("../../src/utils/session/protocolAvailability");
  return {
    ...actual,
    usesLegacyGenericTimer: (protocol: string) =>
      connectionMocks.genericTimerProtocols.has(protocol) ||
      actual.usesLegacyGenericTimer(protocol),
  };
});

vi.mock("../../src/utils/connection/statusChecker", () => ({
  StatusChecker: {
    getInstance: () => ({
      startChecking: connectionMocks.startChecking,
      stopChecking: connectionMocks.stopChecking,
      cleanup: vi.fn(),
    }),
  },
}));

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: "conn-new",
    name: "New SSH",
    protocol: "ssh",
    hostname: "ssh-new.example.test",
    port: 22,
    isGroup: false,
    ...overrides,
  } as Connection;
}

function makeSession(
  overrides: Partial<ConnectionSession> = {},
): ConnectionSession {
  return {
    id: "session-existing",
    connectionId: "conn-existing",
    name: "Existing SSH",
    status: "connected",
    startTime: new Date("2026-01-01T00:00:00.000Z"),
    protocol: "ssh",
    hostname: "ssh-existing.example.test",
    ...overrides,
  };
}

const singletonIntegrationProtocols = [
  "integration:exchange",
  "integration:gdrive",
  "integration:lxd",
  "integration:proxmox",
  "integration:vmware",
  "integration:vmwareDesktop",
] satisfies readonly ConnectionProtocol[];

describe("useSessionManager settings effects", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRuntimeConnectionsForTests();
    SettingsManager.resetInstance();
    connectionMocks.genericTimerProtocols.clear();
    connectionMocks.state = { sessions: [], connections: [] };
    connectionMocks.executeScriptsForTrigger.mockResolvedValue(undefined);
    connectionMocks.invoke.mockResolvedValue(undefined);
    connectionMocks.reconnectIntegrationSession.mockResolvedValue(false);
    connectionMocks.releaseIntegrationSession.mockResolvedValue(true);
    SettingsManager.getInstance().applyInMemory({
      maxConcurrentConnections: 10,
      retryAttempts: 0,
      retryDelay: 1,
      connectionTimeout: 0,
      singleConnectionMode: false,
      openConnectionInBackground: false,
      notifyOnConnect: false,
      notifyOnReconnect: false,
      notifyOnDisconnect: false,
      notifyOnError: false,
      notificationSound: false,
    });
  });

  it("opens beyond the old ten-session default using actual native memory evidence", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      SettingsManager.getInstance().applyInMemory({
        connectionAdmissionMode: "automatic",
        maxConcurrentConnections: 10,
      });
      connectionMocks.state.sessions = Array.from({ length: 18 }, (_, index) =>
        makeSession({ id: `memory-existing-${index}` }),
      );
      connectionMocks.invoke.mockImplementation(async (command) =>
        command === "get_system_memory_info"
          ? {
              total_bytes: 32 * 1024 ** 3,
              used_bytes: 8 * 1024 ** 3,
              available_bytes: 24 * 1024 ** 3,
            }
          : undefined,
      );
      const { result } = renderHook(() => useSessionManager());
      let opened: string | undefined;
      await act(async () => {
        opened = await result.current.handleConnect(makeConnection());
      });
      expect(opened).toBeTruthy();
      expect(connectionMocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ADD_SESSION",
          payload: expect.objectContaining({ id: opened }),
        }),
      );
      expect(result.current.confirmDialog).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses unknown memory through the themed alert and permits an explicit fixed-mode retry", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    try {
      SettingsManager.getInstance().applyInMemory({
        connectionAdmissionMode: "automatic",
      });
      connectionMocks.invoke.mockResolvedValue(undefined);
      const { result } = renderHook(() => useSessionManager());
      let opening!: Promise<string | undefined>;
      act(() => {
        opening = result.current.handleConnect(makeConnection());
      });
      await waitFor(() =>
        expect(result.current.confirmDialog?.props.message).toMatch(
          /available system memory could not be checked/i,
        ),
      );
      expect(
        connectionMocks.dispatch.mock.calls.some(
          ([action]) => action.type === "ADD_SESSION",
        ),
      ).toBe(false);
      await act(async () => {
        result.current.confirmDialog!.props.onConfirm();
        expect(await opening).toBeUndefined();
      });
      SettingsManager.getInstance().applyInMemory({
        connectionAdmissionMode: "fixed",
        maxConcurrentConnections: 2,
      });
      await act(async () => {
        expect(
          await result.current.handleConnect(makeConnection()),
        ).toBeTruthy();
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps real protocol clients out of the simulated timer/metrics path", () => {
    for (const option of PROTOCOL_OPTIONS) {
      expect(usesGenericSessionTimer(option.value), option.value).toBe(false);
    }
  });

  it.each(["ssh", "raw"] as const)(
    "fences late %s shutdown after the owning global lock is retired",
    async (protocol) => {
      const connection = makeConnection({ protocol, warnOnClose: false });
      const session = makeSession({
        connectionId: connection.id,
        protocol,
        backendSessionId: "old-backend",
        ...(protocol === "ssh"
          ? {
              vpnLeaseBindings: [
                {
                  ownerId: "old-owner",
                  backendSessionId: "old-backend",
                  protocol: "ssh" as const,
                  status: "active" as const,
                },
              ],
            }
          : {}),
      });
      connectionMocks.state = {
        sessions: [session],
        connections: [connection],
      };
      SettingsManager.getInstance().applyInMemory({
        warnOnClose: false,
        confirmCloseActiveTab: false,
      });
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const command =
        protocol === "ssh" ? "disconnect_ssh" : "disconnect_raw_socket";
      connectionMocks.invoke.mockImplementation((name) =>
        name === command ? pending : Promise.resolve(undefined),
      );
      const { result, rerender } = renderHook(() => useSessionManager());
      let current = true;
      let closing!: Promise<boolean>;
      act(() => {
        closing = result.current.handleSessionClose(
          session.id,
          session,
          () => current,
        );
      });
      await waitFor(() =>
        expect(connectionMocks.invoke).toHaveBeenCalledWith(command, {
          sessionId: "old-backend",
        }),
      );
      current = false;
      const replacement = {
        ...session,
        backendSessionId: "replacement-backend",
      };
      connectionMocks.state = {
        sessions: [replacement],
        connections: [connection],
      };
      rerender();
      connectionMocks.dispatch.mockClear();
      await act(async () => {
        finish();
        await closing;
      });
      await expect(closing).resolves.toBe(false);
      expect(connectionMocks.dispatch).not.toHaveBeenCalled();
      expect(connectionMocks.stopChecking).not.toHaveBeenCalled();
      expect(connectionMocks.invoke).not.toHaveBeenCalledWith(command, {
        sessionId: "replacement-backend",
      });
    },
  );
  it("focuses a newly dispatched editor after commit without changing background session behavior", () => {
    SettingsManager.getInstance().applyInMemory({
      openConnectionInBackground: true,
    });
    const { result, rerender } = renderHook(() => useSessionManager());
    const editor = makeSession({
      id: "editor",
      protocol: "tool:connectionEditor",
    });
    connectionMocks.state = { ...connectionMocks.state, sessions: [editor] };
    rerender();
    expect(result.current.activeSessionId).toBe("editor");
    const ssh = makeSession({ id: "background-ssh" });
    connectionMocks.state = {
      ...connectionMocks.state,
      sessions: [editor, ssh],
    };
    rerender();
    expect(result.current.activeSessionId).toBe("editor");
  });

  it("keeps a new editor in the background when explicitly configured", () => {
    SettingsManager.getInstance().applyInMemory({
      openConnectionEditorInBackground: true,
    });
    const { result, rerender } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId("existing"));
    connectionMocks.state = {
      ...connectionMocks.state,
      sessions: [
        makeSession({ id: "editor", protocol: "tool:connectionEditor" }),
      ],
    };
    rerender();
    expect(result.current.activeSessionId).toBe("existing");
  });
  it("omits ignored local vault facets from onDisconnect automation", async () => {
    const connection = makeConnection({
      id: "conn-existing",
      warnOnClose: false,
      credentialSource: {
        kind: "vault",
        credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
      username: "IGNORED_USER",
      password: "IGNORED_PASSWORD",
      totpSecret: "IGNORED_SEED",
      httpHeaders: { Authorization: "IGNORED_HEADER" },
    });
    const session = makeSession();
    connectionMocks.state = { connections: [connection], sessions: [session] };
    SettingsManager.getInstance().applyInMemory({
      confirmCloseActiveTab: false,
    });
    const { result } = renderHook(() => useSessionManager());
    await act(async () => {
      await result.current.handleSessionClose(session.id);
    });
    const call = connectionMocks.executeScriptsForTrigger.mock.calls.find(
      ([trigger]) => trigger === "onDisconnect",
    );
    expect(call).toBeDefined();
    expect(call![1].connection).toMatchObject({
      id: connection.id,
      credentialSource: connection.credentialSource,
    });
    expect(JSON.stringify(call)).not.toContain("IGNORED_");
    expect(connection.password).toBe("IGNORED_PASSWORD");
  });
  it.each(["ftp", "ssh"] as const)(
    "refuses %s vault failures before onConnect automation or status probes",
    async (protocol) => {
      const connection = makeConnection({
        protocol,
        credentialSource: {
          kind: "vault",
          credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
        statusCheck: { enabled: true } as Connection["statusCheck"],
      });
      connectionMocks.state.connections = [connection];
      const { result } = renderHook(() => useSessionManager());
      await act(async () => {
        await result.current.handleConnect(connection);
      });
      expect(connectionMocks.executeScriptsForTrigger).not.toHaveBeenCalled();
      expect(connectionMocks.startChecking).not.toHaveBeenCalled();
      expect(
        connectionMocks.dispatch.mock.calls.some(
          ([action]) => action.payload?.status === "error",
        ),
      ).toBe(true);
    },
  );
  it("checks a reviewed redirect's captured owner after asynchronous capability loading before adding any session", async () => {
    const runtime = await import("../../src/utils/runtime/runtimeCapabilities");
    const capabilities = await runtime.loadRuntimeCapabilities();
    let release!: (value: typeof capabilities) => void;
    const loading = new Promise<typeof capabilities>((resolve) => {
      release = resolve;
    });
    const load = vi
      .spyOn(runtime, "loadRuntimeCapabilities")
      .mockReturnValueOnce(loading);
    let ownerCurrent = true;
    const assertCurrent = () => {
      if (!ownerCurrent) throw new Error("Redirect owner changed");
    };
    const { result } = renderHook(() => useSessionManager());
    let opening!: Promise<string | undefined>;
    act(() => {
      opening = result.current.handleConnect(
        makeConnection({
          protocol: "https",
          hostname: "destination.invalid",
          port: 443,
        }),
        assertCurrent,
      );
    });
    ownerCurrent = false;
    await act(async () => {
      release(capabilities);
      await expect(opening).rejects.toThrow("Redirect owner changed");
    });
    expect(
      connectionMocks.dispatch.mock.calls.some(
        ([action]) => action.type === "ADD_SESSION",
      ),
    ).toBe(false);
    expect(connectionMocks.executeScriptsForTrigger).not.toHaveBeenCalled();
    load.mockRestore();
  });

  it.each(["native", "website"] as const)(
    "routes the Synology %s view without advertising a new protocol",
    async (accessMode) => {
      const connection = makeConnection({
        protocol: "https",
        hostname: "nas.example.test",
        port: 5001,
        httpApplication: {
          version: 1,
          id: "synology-dsm",
          loginMode: "manual",
        },
        synologySettings: { version: 1, useHttps: true, accessMode },
      });
      const { result } = renderHook(() => useSessionManager());
      await act(async () => {
        await result.current.handleConnect(connection);
      });
      expect(connectionMocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "ADD_SESSION",
          payload: expect.objectContaining({
            connectionId: connection.id,
            protocol: accessMode === "native" ? "synology" : "https",
          }),
        }),
      );
      expect(connection.protocol).toBe("https");
      expect(connectionMocks.invoke).not.toHaveBeenCalledWith(
        "syn_fs_connect",
        expect.anything(),
      );
    },
  );

  it("keeps registered runtimes available and fails closed for unknown protocols", () => {
    expect(getUnsupportedDirectSessionMessage("spice")).toBeNull();
    expect(getUnsupportedDirectSessionMessage("xdmcp")).toBeNull();
    expect(getUnsupportedDirectSessionMessage("x2go")).toBeNull();
    expect(getUnsupportedDirectSessionMessage("nx")).toBeNull();
    expect(getUnsupportedDirectSessionMessage("ilo")).toBeNull();
    expect(getUnsupportedDirectSessionMessage("unknown-protocol")).toMatch(
      /no registered frontend session runtime/i,
    );
    expect(getUnsupportedDirectSessionMessage("ssh")).toBeNull();
  });

  it("classifies only process-wide native integration services as singletons", () => {
    expect(
      singletonIntegrationProtocols.every(isSingletonIntegrationProtocol),
    ).toBe(true);
    expect(isSingletonIntegrationProtocol("integration:keepass")).toBe(false);
    expect(isSingletonIntegrationProtocol("integration:mssql")).toBe(false);
    expect(isSingletonIntegrationProtocol("integration:ansible")).toBe(false);
  });

  it("merges generic completion into the current session and connection", async () => {
    vi.useFakeTimers();
    try {
      connectionMocks.genericTimerProtocols.add("ssh");
      const connection = makeConnection({
        id: "conn-generic-current",
        connectionCount: 1,
      });
      const { result, rerender } = renderHook(() => useSessionManager());
      let connectPromise!: Promise<string | undefined>;

      act(() => {
        connectPromise = result.current.handleConnect(connection);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const addedSession = connectionMocks.dispatch.mock.calls.find(
        ([action]) => action.type === "ADD_SESSION",
      )?.[0].payload as ConnectionSession;
      const currentSession = {
        ...addedSession,
        backendSessionId: "backend-current",
        metrics: {
          connectionTime: 10,
          dataTransferred: 42,
          latency: 5,
          throughput: 100,
        },
      };
      const currentConnection = {
        ...connection,
        name: "Current connection name",
        connectionCount: 7,
      };
      connectionMocks.state = {
        sessions: [currentSession],
        connections: [currentConnection],
      };
      connectionMocks.dispatch.mockClear();
      rerender();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        await connectPromise;
      });

      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          id: addedSession.id,
          backendSessionId: "backend-current",
          status: "connected",
          metrics: expect.objectContaining({
            connectionTime: 2000,
            dataTransferred: 42,
            latency: 5,
            throughput: 100,
          }),
        }),
      });
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_CONNECTION",
        payload: expect.objectContaining({
          id: connection.id,
          name: "Current connection name",
          connectionCount: 8,
        }),
      });
      expect(SettingsManager.getInstance().getPerformanceMetrics()[0]).toEqual(
        expect.objectContaining({
          connectionTime: 2000,
          dataTransferred: null,
          latency: null,
          throughput: null,
          cpuUsage: null,
          memoryUsage: null,
          source: "connection-timing",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a generic completion on close without resurrecting the session", async () => {
    vi.useFakeTimers();
    try {
      connectionMocks.genericTimerProtocols.add("ssh");
      const connection = makeConnection({
        id: "conn-generic-close",
        warnOnClose: false,
      });
      const { result, rerender } = renderHook(() => useSessionManager());
      let connectPromise!: Promise<string | undefined>;

      act(() => {
        connectPromise = result.current.handleConnect(connection);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const addedSession = connectionMocks.dispatch.mock.calls.find(
        ([action]) => action.type === "ADD_SESSION",
      )?.[0].payload as ConnectionSession;
      connectionMocks.state = {
        sessions: [addedSession],
        connections: [connection],
      };
      connectionMocks.dispatch.mockClear();
      rerender();

      await act(async () => {
        await result.current.handleSessionClose(addedSession.id);
        await connectPromise;
      });
      connectionMocks.state = { sessions: [], connections: [connection] };
      rerender();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "REMOVE_SESSION",
        payload: addedSession.id,
      });
      expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: "UPDATE_SESSION",
          payload: expect.objectContaining({
            id: addedSession.id,
            status: "connected",
          }),
        }),
      );
      expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "UPDATE_CONNECTION" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("services simultaneous close confirmations in FIFO order", async () => {
    SettingsManager.getInstance().applyInMemory({
      confirmCloseActiveTab: true,
      warnOnClose: false,
    });
    const firstConnection = makeConnection({
      id: "conn-confirm-first",
      warnOnClose: false,
    });
    const secondConnection = makeConnection({
      id: "conn-confirm-second",
      warnOnClose: true,
    });
    const firstSession = makeSession({
      id: "session-confirm-first",
      connectionId: firstConnection.id,
      name: "First session",
    });
    const secondSession = makeSession({
      id: "session-confirm-second",
      connectionId: secondConnection.id,
      name: "Second session",
    });
    connectionMocks.state = {
      sessions: [firstSession, secondSession],
      connections: [firstConnection, secondConnection],
    };
    const { result } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(firstSession.id));

    let firstClose!: Promise<boolean>;
    let secondClose!: Promise<boolean>;
    act(() => {
      firstClose = result.current.handleSessionClose(firstSession.id);
      secondClose = result.current.handleSessionClose(secondSession.id);
    });

    expect(result.current.confirmDialog?.props.message).toContain(
      "First session",
    );
    expect(result.current.confirmDialog?.props.presentation).toBe("toast");
    expect(result.current.confirmDialog?.props.autoFocusConfirm).toBe(true);
    let firstResult = false;
    await act(async () => {
      result.current.confirmDialog?.props.onConfirm();
      firstResult = await firstClose;
    });
    expect(result.current.confirmDialog?.props.message).toContain(
      "Second session",
    );
    let secondResult = false;
    await act(async () => {
      result.current.confirmDialog?.props.onConfirm();
      secondResult = await secondClose;
    });

    expect([firstResult, secondResult]).toEqual([true, true]);
    const removedSessionIds = connectionMocks.dispatch.mock.calls
      .filter(([action]) => action.type === "REMOVE_SESSION")
      .map(([action]) => action.payload);
    expect(removedSessionIds).toEqual([firstSession.id, secondSession.id]);
  });

  it.each([false, true])(
    "remounts duplicate-message queued confirmations (reduced motion: %s)",
    async (reduced) => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "matchMedia",
        vi.fn(() => ({ matches: reduced })),
      );
      try {
        SettingsManager.getInstance().applyInMemory({
          confirmCloseActiveTab: false,
          warnOnClose: true,
        });
        const connections = [
          makeConnection({ id: "queue-a", warnOnClose: true }),
          makeConnection({ id: "queue-b", warnOnClose: true }),
        ];
        const sessions = connections.map((connection) =>
          makeSession({ id: connection.id, connectionId: connection.id }),
        );
        connectionMocks.state = { connections, sessions };
        const { result } = renderHook(() => useSessionManager());
        let firstClose!: Promise<boolean>;
        let secondClose!: Promise<boolean>;
        act(() => {
          firstClose = result.current.handleSessionClose(sessions[0].id);
          secondClose = result.current.handleSessionClose(sessions[1].id);
        });
        const firstDialog = result.current.confirmDialog!;
        const view = render(firstDialog);
        const firstPanel = screen.getByRole("dialog");
        act(() => vi.advanceTimersByTime(20));
        expect(screen.getByTestId("confirm-yes")).toHaveFocus();
        fireEvent.click(screen.getByTestId("confirm-no"));
        // This render has not yet been replaced: repeated activation is ignored.
        fireEvent.click(screen.getByTestId("confirm-yes"));
        if (!reduced)
          await act(async () => {
            await vi.advanceTimersByTimeAsync(160);
          });
        expect(await firstClose).toBe(false);
        const secondDialog = result.current.confirmDialog!;
        expect(secondDialog.props.message).toBe(firstDialog.props.message);
        expect(secondDialog.key).not.toBe(firstDialog.key);
        view.rerender(secondDialog);
        act(() => vi.advanceTimersByTime(20));
        expect(screen.getByTestId("confirm-yes")).toHaveFocus();
        expect(screen.getByRole("dialog")).not.toBe(firstPanel);
        expect(screen.getByTestId("confirm-no")).not.toHaveAttribute(
          "aria-disabled",
        );
        fireEvent.click(screen.getByTestId("confirm-no"));
        if (!reduced)
          await act(async () => {
            await vi.advanceTimersByTimeAsync(160);
          });
        expect(await secondClose).toBe(false);
        expect(result.current.confirmDialog).toBeNull();
        view.unmount();
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("resolves the active and queued confirmations false on unmount", async () => {
    SettingsManager.getInstance().applyInMemory({
      confirmCloseActiveTab: true,
      warnOnClose: true,
    });
    const firstConnection = makeConnection({ id: "conn-unmount-first" });
    const secondConnection = makeConnection({ id: "conn-unmount-second" });
    const firstSession = makeSession({
      id: "session-unmount-first",
      connectionId: firstConnection.id,
      name: "Unmount first",
    });
    const secondSession = makeSession({
      id: "session-unmount-second",
      connectionId: secondConnection.id,
      name: "Unmount second",
    });
    connectionMocks.state = {
      sessions: [firstSession, secondSession],
      connections: [firstConnection, secondConnection],
    };
    const { result, unmount } = renderHook(() => useSessionManager());
    act(() => result.current.setActiveSessionId(firstSession.id));

    let firstClose!: Promise<boolean>;
    let secondClose!: Promise<boolean>;
    act(() => {
      firstClose = result.current.handleSessionClose(firstSession.id);
      secondClose = result.current.handleSessionClose(secondSession.id);
    });
    act(() => unmount());

    await expect(Promise.all([firstClose, secondClose])).resolves.toEqual([
      false,
      false,
    ]);
  });

  it.each([
    ["ssh", "disconnect_ssh"],
    ["ard", "disconnect_ard"],
    ["serial", "serial_disconnect"],
    ["raw", "disconnect_raw_socket"],
    ["rlogin", "disconnect_rlogin"],
    ["winrm", "close_powershell_session"],
    ["telnet", "disconnect_telnet"],
    ["sftp", "sftp_disconnect"],
    ["ftp", "ftp_disconnect"],
    ["scp", "scp_disconnect"],
    ["anydesk", "disconnect_anydesk"],
    ["rustdesk", "rustdesk_disconnect"],
    ["smb", "smb_disconnect"],
    ["postgresql", "pg_disconnect"],
    ["spice", "disconnect_spice"],
    ["xdmcp", "disconnect_xdmcp"],
    ["x2go", "disconnect_x2go"],
    ["nx", "disconnect_nx"],
  ] as const)(
    "final-close owns the native %s disconnect and then removes the session",
    async (protocol, command) => {
      const connection = makeConnection({
        id: "conn-existing",
        protocol,
        warnOnClose: false,
      });
      const session = makeSession({
        protocol,
        backendSessionId: `backend-${protocol}-1`,
      });
      connectionMocks.state = {
        sessions: [session],
        connections: [connection],
      };
      const { result, rerender } = renderHook(() => useSessionManager());

      await act(async () => {
        await result.current.handleSessionClose(session.id);
      });

      expect(connectionMocks.invoke).toHaveBeenCalledWith(command, {
        sessionId: `backend-${protocol}-1`,
      });
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "REMOVE_SESSION",
        payload: session.id,
      });
      const dispatchCallOrder =
        connectionMocks.dispatch.mock.invocationCallOrder;
      expect(connectionMocks.invoke.mock.invocationCallOrder[0]).toBeLessThan(
        dispatchCallOrder[dispatchCallOrder.length - 1] ?? Infinity,
      );
    },
  );

  it("keeps Quick Connect credentials in volatile runtime memory", async () => {
    const { result } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.handleQuickConnect({
        hostname: "quick.example.test",
        protocol: "telnet",
        username: "operator",
        password: "volatile-secret",
      });
    });

    const added = connectionMocks.dispatch.mock.calls.find(
      ([action]) => action.type === "ADD_SESSION",
    )?.[0].payload as ConnectionSession;
    const runtime = resolveRuntimeConnection([], added.connectionId);
    expect(runtime).toEqual(
      expect.objectContaining({
        hostname: "quick.example.test",
        protocol: "telnet",
        username: "operator",
        password: "volatile-secret",
      }),
    );
    expect(added).not.toHaveProperty("password");
    expect(added).not.toHaveProperty("username");
  });

  it("openConnectionInBackground controls whether a new connection becomes active", async () => {
    SettingsManager.getInstance().applyInMemory({
      openConnectionInBackground: true,
    });
    const { result, rerender } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.handleConnect(makeConnection());
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({ connectionId: "conn-new" }),
    });
    expect(result.current.activeSessionId).toBeUndefined();

    const addedSession = connectionMocks.dispatch.mock.calls.find(
      ([action]) => action.type === "ADD_SESSION",
    )?.[0].payload as ConnectionSession;
    connectionMocks.state = {
      sessions: [addedSession],
      connections: [makeConnection()],
    };
    SettingsManager.getInstance().applyInMemory({
      openConnectionInBackground: false,
    });
    connectionMocks.dispatch.mockClear();
    rerender();

    await act(async () => {
      await result.current.handleConnect(
        makeConnection({ id: "conn-foreground", hostname: "fg.example.test" }),
      );
    });

    const foregroundSession = connectionMocks.dispatch.mock.calls.find(
      ([action]) =>
        action.type === "ADD_SESSION" &&
        action.payload.connectionId === "conn-foreground",
    )?.[0].payload as ConnectionSession;
    expect(result.current.activeSessionId).toBe(foregroundSession.id);
  });

  it.each(["ssh", "http", "https", "rdp", "vnc"] as const)(
    "opens independent %s tabs for repeated connects to the same saved connection",
    async (protocol) => {
      const connection = makeConnection({ protocol });
      const first = makeSession({ connectionId: connection.id, protocol });
      connectionMocks.state = { connections: [connection], sessions: [first] };
      const { result, rerender } = renderHook(() => useSessionManager());
      const opened = vi.fn();

      let secondId: string | undefined;
      await act(async () => {
        secondId = await result.current.handleConnect(
          connection,
          undefined,
          opened,
        );
      });
      const second = connectionMocks.dispatch.mock.calls.find(
        ([action]) => action.type === "ADD_SESSION",
      )?.[0].payload as ConnectionSession;
      expect(second).toMatchObject({ connectionId: connection.id, protocol });
      expect(secondId).toBe(second.id);
      expect(secondId).not.toBe(first.id);
      expect(second.backendSessionId).toBeUndefined();
      expect(result.current.activeSessionId).toBe(secondId);
      expect(opened).toHaveBeenCalledTimes(1);

      connectionMocks.state = {
        connections: [connection],
        sessions: [first, second],
      };
      connectionMocks.dispatch.mockClear();
      rerender();
      let thirdId: string | undefined;
      await act(async () => {
        thirdId = await result.current.handleConnect(connection);
      });
      expect(thirdId).toBeTruthy();
      expect(new Set([first.id, secondId, thirdId]).size).toBe(3);
      expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "REMOVE_SESSION" }),
      );
    },
  );

  it("closing one SSH tab preserves its peer and shared connection monitoring", async () => {
    const connection = makeConnection({ warnOnClose: false });
    const first = makeSession({
      connectionId: connection.id,
      backendSessionId: "ssh-first",
    });
    const second = makeSession({
      id: "second-tab",
      connectionId: connection.id,
      backendSessionId: "ssh-second",
    });
    connectionMocks.state = {
      connections: [connection],
      sessions: [first, second],
    };
    SettingsManager.getInstance().applyInMemory({
      confirmCloseActiveTab: false,
    });
    const { result, rerender } = renderHook(() => useSessionManager());
    await act(async () => {
      expect(await result.current.handleSessionClose(first.id)).toBe(true);
    });
    expect(connectionMocks.invoke).toHaveBeenCalledWith("disconnect_ssh", {
      sessionId: "ssh-first",
    });
    expect(connectionMocks.invoke).not.toHaveBeenCalledWith("disconnect_ssh", {
      sessionId: "ssh-second",
    });
    expect(connectionMocks.dispatch).not.toHaveBeenCalledWith({
      type: "REMOVE_SESSION",
      payload: second.id,
    });
    expect(connectionMocks.stopChecking).not.toHaveBeenCalled();

    connectionMocks.state = { connections: [connection], sessions: [second] };
    rerender();
    await act(async () => {
      expect(await result.current.handleSessionClose(second.id)).toBe(true);
    });
    expect(connectionMocks.stopChecking).toHaveBeenCalledExactlyOnceWith(
      connection.id,
    );
  });

  it.each(["conn-correlated", "conn-rejected"])(
    "returns no id when the session limit rejects %s",
    async (nextConnectionId) => {
      const connection = makeConnection({ id: "conn-correlated" });
      const { result, rerender } = renderHook(() => useSessionManager());

      let createdSessionId: string | undefined;
      await act(async () => {
        createdSessionId = await result.current.handleConnect(connection);
      });
      const addedSession = connectionMocks.dispatch.mock.calls.find(
        ([action]) => action.type === "ADD_SESSION",
      )?.[0].payload as ConnectionSession;
      expect(createdSessionId).toBe(addedSession.id);

      connectionMocks.state = {
        sessions: [addedSession],
        connections: [connection],
      };
      SettingsManager.getInstance().applyInMemory({
        maxConcurrentConnections: 1,
      });
      connectionMocks.dispatch.mockClear();
      rerender();

      let rejectedConnect!: Promise<string | undefined>;
      act(() => {
        rejectedConnect = result.current.handleConnect(
          makeConnection({ id: nextConnectionId }),
        );
      });
      await waitFor(() =>
        expect(result.current.confirmDialog?.props.message).toMatch(
          /maximum concurrent connections/i,
        ),
      );
      act(() => result.current.confirmDialog?.props.onConfirm());
      await expect(rejectedConnect).resolves.toBeUndefined();
      expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "ADD_SESSION" }),
      );
    },
  );

  it.each(singletonIntegrationProtocols)(
    "allows only one healthy %s native session but ignores cold disconnected tabs",
    async (protocol) => {
      const firstDrive = makeConnection({
        id: "gdrive-first",
        name: "First Drive",
        protocol,
      });
      const secondDrive = makeConnection({
        id: "gdrive-second",
        name: "Second Drive",
        protocol,
      });
      connectionMocks.state = {
        sessions: [
          makeSession({
            id: "gdrive-first-session",
            connectionId: firstDrive.id,
            protocol,
            status: "connected",
          }),
        ],
        connections: [firstDrive, secondDrive],
      };
      const { result, rerender } = renderHook(() => useSessionManager());

      let blocked!: Promise<string | undefined>;
      act(() => {
        blocked = result.current.handleConnect(secondDrive);
      });
      await waitFor(() =>
        expect(result.current.confirmDialog?.props.message).toMatch(
          /one process-wide native session.*different saved instance/i,
        ),
      );
      expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "ADD_SESSION" }),
      );
      act(() => result.current.confirmDialog?.props.onConfirm());
      await blocked;

      connectionMocks.dispatch.mockClear();
      connectionMocks.state = {
        sessions: [
          makeSession({
            id: "gdrive-first-error",
            connectionId: firstDrive.id,
            protocol,
            status: "disconnected",
          }),
        ],
        connections: [firstDrive, secondDrive],
      };
      rerender();

      await act(async () => {
        await result.current.handleConnect(secondDrive);
      });
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "ADD_SESSION",
        payload: expect.objectContaining({ connectionId: secondDrive.id }),
      });
      expect(result.current.activeSessionId).not.toBe("gdrive-first-error");
    },
  );

  it("does not reconnect a singleton integration over another active saved instance", async () => {
    const protocol = "integration:vmware";
    const firstConnection = makeConnection({
      id: "vmware-first",
      protocol,
    });
    const secondConnection = makeConnection({
      id: "vmware-second",
      protocol,
    });
    const activeSession = makeSession({
      id: "vmware-active",
      connectionId: firstConnection.id,
      protocol,
      status: "connected",
    });
    const disconnectedSession = makeSession({
      id: "vmware-disconnected",
      connectionId: secondConnection.id,
      protocol,
      status: "disconnected",
    });
    connectionMocks.state = {
      sessions: [activeSession, disconnectedSession],
      connections: [firstConnection, secondConnection],
    };
    const { result } = renderHook(() => useSessionManager());

    let reconnectPromise!: Promise<void>;
    act(() => {
      reconnectPromise = result.current.handleReconnect(disconnectedSession);
    });
    await waitFor(() =>
      expect(result.current.confirmDialog?.props.message).toMatch(
        /one process-wide native session.*reconnect a different saved instance/i,
      ),
    );
    act(() => result.current.confirmDialog?.props.onConfirm());
    await reconnectPromise;

    expect(connectionMocks.reconnectIntegrationSession).not.toHaveBeenCalled();
  });

  it("keeps a cleanup-failed singleton as owner and blocks a different saved instance", async () => {
    const protocol = "integration:vmware" satisfies ConnectionProtocol;
    const firstConnection = makeConnection({
      id: "vmware-cleanup-owner",
      protocol,
      warnOnClose: false,
    });
    const secondConnection = makeConnection({
      id: "vmware-second-instance",
      protocol,
    });
    const ownerSession = makeSession({
      id: "vmware-cleanup-owner-session",
      connectionId: firstConnection.id,
      protocol,
      status: "connected",
    });
    connectionMocks.state = {
      sessions: [ownerSession],
      connections: [firstConnection, secondConnection],
    };
    connectionMocks.releaseIntegrationSession.mockRejectedValueOnce(
      new Error("native logout failed"),
    );
    const { result, rerender } = renderHook(() => useSessionManager());

    await act(async () => {
      await expect(
        result.current.handleSessionClose(ownerSession.id),
      ).resolves.toBe(false);
    });
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: ownerSession.id,
        status: "error",
        errorMessage: expect.stringMatching(/cleanup failed.*kept open/i),
      }),
    });

    connectionMocks.dispatch.mockClear();
    connectionMocks.state = {
      sessions: [
        {
          ...ownerSession,
          status: "error",
          errorMessage:
            "Integration cleanup failed and the session was kept open.",
        },
      ],
      connections: [firstConnection, secondConnection],
    };
    rerender();

    let blocked!: Promise<string | undefined>;
    act(() => {
      blocked = result.current.handleConnect(secondConnection);
    });
    await waitFor(() =>
      expect(result.current.confirmDialog?.props.message).toMatch(
        /one process-wide native session.*different saved instance/i,
      ),
    );
    expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ADD_SESSION" }),
    );
    act(() => result.current.confirmDialog?.props.onConfirm());
    await blocked;
  });

  it("singleConnectionMode replaces the existing session even when the old count was at the limit", async () => {
    connectionMocks.state = {
      sessions: [makeSession()],
      connections: [makeConnection({ id: "conn-existing" })],
    };
    SettingsManager.getInstance().applyInMemory({
      singleConnectionMode: true,
      maxConcurrentConnections: 1,
    });
    const { result } = renderHook(() => useSessionManager());

    let connectPromise!: Promise<string | undefined>;
    act(() => {
      connectPromise = result.current.handleConnect(makeConnection());
    });

    await waitFor(() => {
      expect(result.current.confirmDialog).not.toBeNull();
    });

    await act(async () => {
      (result.current.confirmDialog as any).props.onConfirm();
      await connectPromise;
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SESSION",
      payload: "session-existing",
    });
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({ connectionId: "conn-new" }),
    });
  });

  it("singleConnectionMode keeps an integration session and aborts replacement when cleanup fails", async () => {
    const existingConnection = makeConnection({
      id: "grafana-existing",
      name: "Existing Grafana",
      protocol: "integration:grafana",
      integration: {
        descriptorKey: "grafana",
        instanceId: "grafana-instance",
      },
    });
    const existingSession = makeSession({
      id: "grafana-session",
      connectionId: existingConnection.id,
      name: existingConnection.name,
      protocol: existingConnection.protocol,
      integration: existingConnection.integration,
    });
    connectionMocks.state = {
      sessions: [existingSession],
      connections: [existingConnection],
    };
    connectionMocks.releaseIntegrationSession.mockRejectedValueOnce(
      new Error("native cleanup failed"),
    );
    SettingsManager.getInstance().applyInMemory({
      singleConnectionMode: true,
    });
    const { result } = renderHook(() => useSessionManager());

    let connectPromise!: Promise<string | undefined>;
    act(() => {
      connectPromise = result.current.handleConnect(makeConnection());
    });
    await waitFor(() =>
      expect(result.current.confirmDialog?.props.message).toMatch(
        /close existing connection/i,
      ),
    );
    act(() => result.current.confirmDialog?.props.onConfirm());

    await waitFor(() =>
      expect(result.current.confirmDialog?.props.message).toMatch(
        /could not close.*new connection was not opened/i,
      ),
    );
    act(() => result.current.confirmDialog?.props.onConfirm());
    await connectPromise;

    expect(connectionMocks.releaseIntegrationSession).toHaveBeenCalledWith(
      existingSession.id,
    );
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: existingSession.id,
        status: "error",
        errorMessage: expect.stringMatching(/cleanup failed.*kept open/i),
      }),
    });
    expect(connectionMocks.dispatch).not.toHaveBeenCalledWith({
      type: "REMOVE_SESSION",
      payload: existingSession.id,
    });
    expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ADD_SESSION",
        payload: expect.objectContaining({ connectionId: "conn-new" }),
      }),
    );
  });

  it("notifyOnConnect gates OS notifications for session status changes", async () => {
    const notificationCtor = vi.fn();
    Object.assign(notificationCtor, {
      permission: "granted",
      requestPermission: vi.fn(),
    });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: notificationCtor,
    });
    SettingsManager.getInstance().applyInMemory({
      notifyOnConnect: true,
      notificationSound: false,
    });
    connectionMocks.state = {
      sessions: [makeSession({ status: "connecting" })],
      connections: [],
    };
    const { rerender } = renderHook(() => useSessionManager());

    connectionMocks.state = {
      sessions: [makeSession({ status: "connected" })],
      connections: [],
    };
    rerender();

    await waitFor(() => {
      expect(notificationCtor).toHaveBeenCalledWith(
        "Session connected",
        expect.objectContaining({
          body: "Existing SSH (SSH ssh-existing.example.test)",
          silent: true,
          tag: "sortofremoteng:connect:session-existing",
        }),
      );
    });

    notificationCtor.mockClear();
    SettingsManager.getInstance().applyInMemory({
      notifyOnConnect: false,
    });
    connectionMocks.state = {
      sessions: [makeSession({ id: "session-second", status: "connecting" })],
      connections: [],
    };
    rerender();
    connectionMocks.state = {
      sessions: [makeSession({ id: "session-second", status: "connected" })],
      connections: [],
    };
    rerender();

    expect(notificationCtor).not.toHaveBeenCalled();
  });

  it("preserves an explicit zero retry-attempt override on new and restored sessions", async () => {
    SettingsManager.getInstance().applyInMemory({ retryAttempts: 5 });
    const connection = makeConnection({ retryAttempts: 0 });
    const { result } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.handleConnect(connection);
    });
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({ maxReconnectAttempts: 0 }),
    });

    connectionMocks.dispatch.mockClear();
    await act(async () => {
      await result.current.restoreSession(
        {
          id: "restored-session",
          connectionId: connection.id,
          name: connection.name,
          protocol: connection.protocol,
          hostname: connection.hostname,
          status: "connected",
        },
        connection,
      );
    });
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({
        id: "restored-session",
        maxReconnectAttempts: 0,
      }),
    });
  });

  it.each([
    ["ssh", "ssh-new.example.test"],
    ["rdp", "ssh-new.example.test"],
    ["integration:grafana", "panel.example.test"],
  ] as const)(
    "uses the same saved endpoint for fresh and restored %s sessions",
    async (protocol, expectedHost) => {
      const connection = makeConnection({
        protocol,
        integration: {
          descriptorKey: "grafana",
          instanceId: "panel-instance",
          host: "panel.example.test",
        },
      });
      const { result } = renderHook(() => useSessionManager());

      await act(async () => {
        await result.current.handleConnect(connection);
      });
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "ADD_SESSION",
        payload: expect.objectContaining({ hostname: expectedHost, protocol }),
      });

      connectionMocks.dispatch.mockClear();
      await act(async () => {
        await result.current.restoreSession(
          {
            id: "restored-endpoint-session",
            connectionId: connection.id,
            name: connection.name,
            protocol,
            hostname: "stale-session.example.test",
            status: "connected",
          },
          connection,
        );
      });
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "ADD_SESSION",
        payload: expect.objectContaining({
          id: "restored-endpoint-session",
          hostname: expectedHost,
          protocol,
        }),
      });
    },
  );

  it("restores sessions with the connection's canonical protocol", async () => {
    const connection = makeConnection({ protocol: "ssh" });
    const { result } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.restoreSession(
        {
          id: "restored-noncanonical-ssh",
          connectionId: connection.id,
          name: connection.name,
          protocol: " SSH " as never,
          hostname: connection.hostname,
          status: "connected",
        },
        connection,
      );
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({
        id: "restored-noncanonical-ssh",
        protocol: "ssh",
      }),
    });
  });

  it.each([
    ["an adopted live", { adoptLive: true }, "backend-live-1"],
    ["a redialled", undefined, undefined],
  ] as const)(
    "restores %s SSH tab in a status that mounts its terminal",
    async (_label, options, expectedBackendSessionId) => {
      const connection = makeConnection({ protocol: "ssh" });
      const { result } = renderHook(() => useSessionManager());

      connectionMocks.dispatch.mockClear();
      await act(async () => {
        await result.current.restoreSession(
          {
            id: "restored-live-ssh",
            connectionId: connection.id,
            name: connection.name,
            protocol: "ssh",
            hostname: connection.hostname,
            // Every persisted row is written as "disconnected".
            status: "disconnected",
            backendSessionId: "backend-live-1",
          },
          connection,
          options,
        );
      });

      const added = connectionMocks.dispatch.mock.calls
        .map(([action]) => action)
        .find(
          (action) =>
            action?.type === "ADD_SESSION" &&
            action.payload?.id === "restored-live-ssh",
        );
      expect(added).toBeDefined();
      // SessionViewer renders the SSH terminal only for these statuses. A
      // "disconnected" tab shows "Session ended", never mounts the terminal
      // hook, and so never reattaches to the live session or replays it.
      expect(["connecting", "connected", "reconnecting"]).toContain(
        added.payload.status,
      );
      expect(added.payload.backendSessionId).toBe(expectedBackendSessionId);
      expect(added.payload.shellId).toBeUndefined();
    },
  );

  it("restores an integration tab truthfully disconnected without starting a backend transport", async () => {
    const connection = makeConnection({
      id: "grafana-connection",
      name: "Grafana",
      protocol: "integration:grafana",
      hostname: "grafana.example.test",
      integration: {
        descriptorKey: "grafana",
        instanceId: "grafana-instance",
        credentialRefId: "vault-ref",
      },
    });
    const { result } = renderHook(() => useSessionManager());
    connectionMocks.dispatch.mockClear();
    connectionMocks.invoke.mockClear();
    connectionMocks.startChecking.mockClear();

    await act(async () => {
      await result.current.restoreSession(
        {
          id: "restored-grafana",
          connectionId: connection.id,
          name: connection.name,
          protocol: connection.protocol,
          hostname: connection.hostname,
          status: "connected",
        },
        connection,
      );
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({
        id: "restored-grafana",
        status: "disconnected",
        integration: connection.integration,
      }),
    });
    expect(connectionMocks.invoke).not.toHaveBeenCalled();
    expect(connectionMocks.startChecking).not.toHaveBeenCalled();
  });

  it("keeps a failed integration cleanup open and lets a later close retry succeed", async () => {
    const connection = makeConnection({
      id: "grafana-connection",
      protocol: "integration:grafana",
      warnOnClose: false,
      integration: {
        descriptorKey: "grafana",
        instanceId: "grafana-instance",
      },
    });
    const session = makeSession({
      id: "grafana-session",
      connectionId: connection.id,
      protocol: connection.protocol,
      status: "connected",
      integration: connection.integration,
    });
    connectionMocks.state = {
      sessions: [session],
      connections: [connection],
    };
    connectionMocks.releaseIntegrationSession
      .mockRejectedValueOnce(new Error("provider cleanup failed"))
      .mockResolvedValueOnce(true);
    const { result } = renderHook(() => useSessionManager());
    connectionMocks.dispatch.mockClear();

    await act(async () => {
      await expect(result.current.handleSessionClose(session.id)).resolves.toBe(
        false,
      );
    });

    expect(connectionMocks.releaseIntegrationSession).toHaveBeenCalledWith(
      session.id,
    );
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: session.id,
        status: "error",
        errorMessage: expect.stringMatching(
          /cleanup failed.*kept open.*retry close/i,
        ),
      }),
    });
    expect(connectionMocks.dispatch).not.toHaveBeenCalledWith({
      type: "REMOVE_SESSION",
      payload: session.id,
    });

    connectionMocks.dispatch.mockClear();
    await act(async () => {
      await expect(result.current.handleSessionClose(session.id)).resolves.toBe(
        true,
      );
    });
    expect(connectionMocks.releaseIntegrationSession).toHaveBeenCalledTimes(2);
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SESSION",
      payload: session.id,
    });
  });

  it("returns a cold integration reconnect to disconnected with an actionable fallback", async () => {
    vi.useFakeTimers();
    try {
      const connection = makeConnection({
        id: "grafana-connection",
        protocol: "integration:grafana",
        integration: {
          descriptorKey: "grafana",
          instanceId: "grafana-instance",
        },
      });
      const session = makeSession({
        id: "grafana-session",
        connectionId: connection.id,
        protocol: connection.protocol,
        status: "disconnected",
        integration: connection.integration,
      });
      connectionMocks.state = {
        sessions: [session],
        connections: [connection],
      };
      connectionMocks.reconnectIntegrationSession.mockResolvedValue(false);
      const { result } = renderHook(() => useSessionManager());
      connectionMocks.dispatch.mockClear();

      await act(async () => {
        await result.current.handleReconnect(session);
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(connectionMocks.reconnectIntegrationSession).toHaveBeenCalledWith(
        session.id,
      );
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          id: session.id,
          status: "disconnected",
          errorMessage: expect.stringMatching(
            /no live integration connection.*open the panel/i,
          ),
        }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebuilds exact VPN ownership when restoring a saved session", async () => {
    const connection = makeConnection();
    const { result } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.restoreSession(
        {
          id: "restored-vpn-session",
          connectionId: connection.id,
          name: connection.name,
          protocol: connection.protocol,
          hostname: connection.hostname,
          status: "connected",
          backendSessionId: "backend-restored",
          vpnLeaseOwnerId: "owner-restored",
          vpnLeaseOwnerIds: ["owner-restored"],
          vpnLeaseBindings: [
            {
              ownerId: "owner-restored",
              backendSessionId: "backend-restored",
              protocol: "ssh",
              status: "active",
            },
          ],
          lifecycleRevision: 8,
        },
        connection,
      );
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({
        id: "restored-vpn-session",
        backendSessionId: undefined,
        vpnLeaseOwnerId: "owner-restored",
        vpnLeaseOwnerIds: ["owner-restored"],
        vpnLeaseBindings: [
          {
            ownerId: "owner-restored",
            backendSessionId: "backend-restored",
            protocol: "ssh",
            status: "active",
          },
        ],
        lifecycleRevision: 9,
      }),
    });
  });

  it("restores quarantined cleanup as a visible error with zero reconnect side effects", async () => {
    const connection = makeConnection();
    const quarantine = {
      proofs: [
        {
          kind: "binding" as const,
          ownerId: "owner-quarantined",
          backendSessionId: "backend-quarantined",
          protocol: "ssh" as const,
          status: "cleanup-pending" as const,
        },
      ],
      proofIncomplete: false,
    };
    const { result } = renderHook(() => useSessionManager());
    connectionMocks.dispatch.mockClear();
    connectionMocks.invoke.mockClear();
    connectionMocks.executeScriptsForTrigger.mockClear();

    await act(async () => {
      await result.current.restoreSession(
        {
          id: "restored-quarantined",
          connectionId: connection.id,
          name: connection.name,
          protocol: connection.protocol,
          hostname: connection.hostname,
          status: "error",
          vpnLeaseCleanupQuarantine: quarantine,
        },
        connection,
      );
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "ADD_SESSION",
      payload: expect.objectContaining({
        id: "restored-quarantined",
        status: "error",
        errorMessage: expect.stringMatching(/quarantined.*manual cleanup/i),
        vpnLeaseCleanupQuarantine: quarantine,
      }),
    });
    expect(connectionMocks.invoke).not.toHaveBeenCalled();
    expect(connectionMocks.executeScriptsForTrigger).not.toHaveBeenCalled();
    expect(connectionMocks.startChecking).not.toHaveBeenCalled();
  });

  it("keeps a quarantined manual reconnect visibly blocked with zero side effects", async () => {
    const connection = makeConnection({ id: "conn-quarantined" });
    const session = makeSession({
      id: "session-quarantined",
      connectionId: connection.id,
      status: "error",
      vpnLeaseCleanupQuarantine: {
        proofs: [
          {
            kind: "binding",
            ownerId: "owner-quarantined",
            backendSessionId: "backend-quarantined",
            protocol: "ssh",
            status: "cleanup-pending",
          },
        ],
        proofIncomplete: false,
      },
    });
    connectionMocks.state = {
      sessions: [session],
      connections: [connection],
    };
    const { result } = renderHook(() => useSessionManager());
    connectionMocks.dispatch.mockClear();
    connectionMocks.invoke.mockClear();

    await act(async () => {
      await result.current.handleReconnect(session);
    });

    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: session.id,
        status: "error",
        errorMessage: expect.stringMatching(/quarantined.*manual cleanup/i),
        vpnLeaseCleanupQuarantine: session.vpnLeaseCleanupQuarantine,
      }),
    });
    expect(connectionMocks.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ status: "reconnecting" }),
      }),
    );
    expect(connectionMocks.invoke).not.toHaveBeenCalled();
    expect(connectionMocks.executeScriptsForTrigger).not.toHaveBeenCalled();
  });

  it("allows per-connection warnOnClose=false to override a global warning", async () => {
    const connection = makeConnection({
      id: "conn-existing",
      warnOnClose: false,
    });
    const session = makeSession();
    connectionMocks.state = {
      sessions: [session],
      connections: [connection],
    };
    SettingsManager.getInstance().applyInMemory({
      warnOnClose: true,
      confirmCloseActiveTab: false,
    });
    const { result } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.handleSessionClose(session.id);
    });

    expect(result.current.confirmDialog).toBeNull();
    expect(connectionMocks.dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SESSION",
      payload: session.id,
    });
  });

  it("emits ended only after legacy disconnect work and removal without reporting a remote disconnect", async () => {
    const notificationCtor = vi.fn();
    Object.assign(notificationCtor, {
      permission: "granted",
      requestPermission: vi.fn(),
    });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: notificationCtor,
    });
    const connection = makeConnection({
      id: "conn-existing",
      warnOnClose: false,
      behaviorAutomation: {
        version: 1,
        rules: [
          {
            id: "ended-notification",
            name: "Ended notification",
            event: "session.ended",
            actions: [
              {
                type: "notify",
                title: "Automation ended",
                message: "Cleanup complete",
                sound: "off",
              },
            ],
          },
        ],
      },
    });
    const session = makeSession();
    connectionMocks.state = {
      sessions: [session],
      connections: [connection],
    };
    SettingsManager.getInstance().applyInMemory({
      warnOnClose: true,
      confirmCloseActiveTab: false,
      notifyOnDisconnect: true,
    });
    const { result } = renderHook(() => useSessionManager());

    await act(async () => {
      await result.current.handleSessionClose(session.id);
    });

    expect(connectionMocks.executeScriptsForTrigger).toHaveBeenCalledWith(
      "onDisconnect",
      { connection, session },
    );
    const removeCall = connectionMocks.dispatch.mock.calls.find(
      ([action]) => action.type === "REMOVE_SESSION",
    );
    expect(removeCall?.[0]).toEqual({
      type: "REMOVE_SESSION",
      payload: session.id,
    });
    expect(notificationCtor).toHaveBeenCalledWith(
      "Automation ended",
      expect.objectContaining({
        body: "Cleanup complete",
        silent: true,
      }),
    );
    expect(
      notificationCtor.mock.calls.some(([title]) =>
        String(title).includes("Session disconnected"),
      ),
    ).toBe(false);
    expect(
      connectionMocks.executeScriptsForTrigger.mock.invocationCallOrder[0],
    ).toBeLessThan(connectionMocks.dispatch.mock.invocationCallOrder[0]);
    expect(connectionMocks.dispatch.mock.invocationCallOrder[0]).toBeLessThan(
      notificationCtor.mock.invocationCallOrder[0],
    );
  });

  it("times out one close attempt, rechecks without overlap, and accepts its late settlement", async () => {
    vi.useFakeTimers();
    try {
      const connection = makeConnection({
        id: "conn-close-timeout",
        protocol: "raw",
        warnOnClose: false,
      });
      const session = makeSession({
        id: "session-close-timeout",
        connectionId: connection.id,
        protocol: "raw",
        backendSessionId: "raw-timeout-actor",
      });
      connectionMocks.state = {
        sessions: [session],
        connections: [connection],
      };
      SettingsManager.getInstance().applyInMemory({
        warnOnClose: false,
        confirmCloseActiveTab: false,
      });
      let finishDisconnect!: () => void;
      const pendingDisconnect = new Promise<void>((resolve) => {
        finishDisconnect = resolve;
      });
      connectionMocks.invoke.mockImplementation((command: string) =>
        command === "disconnect_raw_socket"
          ? pendingDisconnect
          : Promise.resolve(undefined),
      );
      const { result } = renderHook(() => useSessionManager());

      let firstClose!: Promise<boolean>;
      let duplicateClose!: Promise<boolean>;
      act(() => {
        firstClose = result.current.handleSessionClose(session.id);
        duplicateClose = result.current.handleSessionClose(session.id);
      });

      expect(duplicateClose).toBe(firstClose);
      expect(result.current.sessionCloseStates[session.id]).toEqual(
        expect.objectContaining({
          phase: "closing",
          cleanupPending: true,
        }),
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(connectionMocks.invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
      });
      await expect(firstClose).resolves.toBe(false);
      await expect(duplicateClose).resolves.toBe(false);
      expect(result.current.sessionCloseStates[session.id]).toEqual(
        expect.objectContaining({
          phase: "unresponsive",
          cleanupPending: true,
        }),
      );

      let recheck!: Promise<boolean>;
      act(() => {
        recheck = result.current.retrySessionClose(session.id);
      });
      expect(result.current.sessionCloseStates[session.id]).toEqual(
        expect.objectContaining({
          phase: "closing",
          message: expect.stringMatching(/no second teardown/i),
        }),
      );
      expect(connectionMocks.invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
      });
      await expect(recheck).resolves.toBe(false);
      expect(result.current.sessionCloseStates[session.id]?.phase).toBe(
        "unresponsive",
      );
      expect(connectionMocks.invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        finishDisconnect();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.sessionCloseStates[session.id]).toBeUndefined();
      expect(
        connectionMocks.dispatch.mock.calls.filter(
          ([action]) =>
            action.type === "REMOVE_SESSION" && action.payload === session.id,
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not override a user-selected tab when hung cleanup settles late", async () => {
    vi.useFakeTimers();
    try {
      const connection = makeConnection({
        id: "conn-late-selection",
        protocol: "raw",
        warnOnClose: false,
      });
      const closingSession = makeSession({
        id: "session-late-selection",
        connectionId: connection.id,
        protocol: "raw",
        backendSessionId: "raw-late-selection-actor",
      });
      const firstRemaining = makeSession({
        id: "session-first-remaining",
        connectionId: "conn-first-remaining",
        name: "First remaining",
      });
      const userSelected = makeSession({
        id: "session-user-selected",
        connectionId: "conn-user-selected",
        name: "User selected",
      });
      connectionMocks.state = {
        sessions: [closingSession, firstRemaining, userSelected],
        connections: [connection],
      };
      SettingsManager.getInstance().applyInMemory({
        warnOnClose: false,
        confirmCloseActiveTab: false,
      });
      let finishDisconnect!: () => void;
      const pendingDisconnect = new Promise<void>((resolve) => {
        finishDisconnect = resolve;
      });
      connectionMocks.invoke.mockImplementation((command: string) =>
        command === "disconnect_raw_socket"
          ? pendingDisconnect
          : Promise.resolve(undefined),
      );
      const { result } = renderHook(() => useSessionManager());
      act(() => result.current.setActiveSessionId(closingSession.id));

      let close!: Promise<boolean>;
      act(() => {
        close = result.current.handleSessionClose(closingSession.id);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
      });
      await expect(close).resolves.toBe(false);

      act(() => result.current.setActiveSessionId(userSelected.id));
      expect(result.current.activeSessionId).toBe(userSelected.id);

      await act(async () => {
        finishDisconnect();
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(result.current.activeSessionId).toBe(userSelected.id);
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "REMOVE_SESSION",
        payload: closingSession.id,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a stale force close when a newer actor occupies the same session id", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.removeItem(FORCED_SESSION_CLEANUP_LEDGER_KEY);
      const connection = makeConnection({
        id: "conn-stale-force",
        protocol: "raw",
        warnOnClose: false,
      });
      const originalSession = makeSession({
        id: "session-stale-force",
        connectionId: connection.id,
        protocol: "raw",
        backendSessionId: "raw-original-actor",
        lifecycleActorGeneration: 4,
        lifecycleRevision: 9,
        lifecycleWriterId: "main",
      });
      connectionMocks.state = {
        sessions: [originalSession],
        connections: [connection],
      };
      SettingsManager.getInstance().applyInMemory({
        warnOnClose: false,
        confirmCloseActiveTab: false,
        enableActionLog: true,
      });
      const pendingDisconnect = new Promise<void>(() => {});
      connectionMocks.invoke.mockImplementation((command: string) =>
        command === "disconnect_raw_socket"
          ? pendingDisconnect
          : Promise.resolve(undefined),
      );
      const { result, rerender, unmount } = renderHook(() =>
        useSessionManager(),
      );

      let staleClose!: Promise<boolean>;
      act(() => {
        staleClose = result.current.handleSessionClose(originalSession.id);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
      });
      await expect(staleClose).resolves.toBe(false);

      const replacementSession = {
        ...originalSession,
        backendSessionId: "raw-replacement-actor",
        lifecycleActorGeneration: 5,
        lifecycleRevision: 10,
        lifecycleWriterId: "detached-replacement",
      };
      const protectedSelection = makeSession({
        id: "session-protected-selection",
        connectionId: "conn-protected-selection",
        name: "Protected selection",
      });
      connectionMocks.state = {
        sessions: [replacementSession, protectedSelection],
        connections: [connection],
      };
      rerender();
      act(() => result.current.setActiveSessionId(protectedSelection.id));
      expect(result.current.activeSessionId).toBe(protectedSelection.id);
      const dispatchCountBeforeForce =
        connectionMocks.dispatch.mock.calls.length;

      act(() => {
        expect(result.current.forceSessionClose(originalSession.id)).toBe(
          false,
        );
      });

      expect(connectionMocks.dispatch).toHaveBeenCalledTimes(
        dispatchCountBeforeForce,
      );
      expect(result.current.activeSessionId).toBe(protectedSelection.id);
      expect(
        connectionMocks.dispatch.mock.calls.some(
          ([action]) =>
            action.type === "REMOVE_SESSION" &&
            action.payload === originalSession.id,
        ),
      ).toBe(false);
      expect(readForcedSessionCleanupLedger()).toEqual([]);
      expect(
        result.current.sessionCloseStates[originalSession.id],
      ).toBeUndefined();
      expect(result.current.confirmDialog?.props.message).toMatch(
        /different or newer backend actor/i,
      );
      expect(
        SettingsManager.getInstance()
          .getActionLog()
          .some(
            (entry) => entry.action === "Stale session force close refused",
          ),
      ).toBe(true);

      let replacementClose!: Promise<boolean>;
      act(() => {
        replacementClose = result.current.handleSessionClose(
          replacementSession.id,
        );
      });
      expect(replacementClose).not.toBe(staleClose);
      expect(
        result.current.sessionCloseStates[replacementSession.id]?.phase,
      ).toBe("closing");
      expect(result.current.activeSessionId).toBe(protectedSelection.id);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(connectionMocks.invoke).toHaveBeenCalledWith(
        "disconnect_raw_socket",
        { sessionId: "raw-replacement-actor" },
      );

      act(() => unmount());
      await expect(replacementClose).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
      window.localStorage.removeItem(FORCED_SESSION_CLEANUP_LEDGER_KEY);
    }
  });

  it("force closes the tab, retains cleanup evidence, and fences late settlement", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.removeItem(FORCED_SESSION_CLEANUP_LEDGER_KEY);
      const connection = makeConnection({
        id: "conn-force-close",
        protocol: "ssh",
        warnOnClose: false,
      });
      const session = makeSession({
        id: "session-force-close",
        connectionId: connection.id,
        protocol: "ssh",
        backendSessionId: "ssh-force-actor",
        vpnLeaseOwnerId: "vpn-owner-force",
        vpnLeaseOwnerIds: ["vpn-owner-force"],
        vpnLeaseBindings: [
          {
            ownerId: "vpn-owner-force",
            backendSessionId: "ssh-force-actor",
            protocol: "ssh",
            status: "active",
          },
        ],
      });
      const remainingSession = makeSession({
        id: "session-stays-open",
        connectionId: "conn-stays-open",
        name: "Still open",
      });
      connectionMocks.state = {
        sessions: [session, remainingSession],
        connections: [],
      };
      registerRuntimeConnection(connection);
      SettingsManager.getInstance().applyInMemory({
        warnOnClose: false,
        confirmCloseActiveTab: false,
        enableActionLog: true,
      });
      let finishDisconnect!: () => void;
      const pendingDisconnect = new Promise<void>((resolve) => {
        finishDisconnect = resolve;
      });
      connectionMocks.invoke.mockImplementation((command: string) =>
        command === "disconnect_ssh"
          ? pendingDisconnect
          : Promise.resolve(undefined),
      );
      const { result, rerender } = renderHook(() => useSessionManager());
      act(() => result.current.setActiveSessionId(session.id));

      let close!: Promise<boolean>;
      act(() => {
        close = result.current.handleSessionClose(session.id);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(DEFAULT_SESSION_CLOSE_TIMEOUT_MS);
      });
      await expect(close).resolves.toBe(false);

      act(() => {
        expect(result.current.forceSessionClose(session.id)).toBe(true);
      });

      expect(result.current.sessionCloseStates[session.id]).toBeUndefined();
      expect(result.current.activeSessionId).toBe(remainingSession.id);
      expect(resolveRuntimeConnection([], connection.id)).toBeUndefined();
      expect(connectionMocks.dispatch).toHaveBeenCalledWith({
        type: "REMOVE_SESSION",
        payload: session.id,
      });
      expect(result.current.confirmDialog?.props.message).toMatch(
        /backend cleanup was not confirmed/i,
      );
      expect(readForcedSessionCleanupLedger()[0]).toEqual(
        expect.objectContaining({
          sessionId: session.id,
          backendSessionId: session.backendSessionId,
          cleanupPending: true,
          vpnLeaseBindings: session.vpnLeaseBindings,
        }),
      );
      expect(
        SettingsManager.getInstance()
          .getActionLog()
          .some(
            (entry) =>
              entry.action === "Session force closed - cleanup unconfirmed" &&
              entry.details.includes("ssh-force-actor"),
          ),
      ).toBe(true);

      const replacementSession = {
        ...session,
        backendSessionId: "ssh-replacement-actor",
        lifecycleActorGeneration: (session.lifecycleActorGeneration ?? 0) + 1,
      };
      connectionMocks.state = {
        sessions: [replacementSession, remainingSession],
        connections: [],
      };
      rerender();
      const dispatchCountAfterForce =
        connectionMocks.dispatch.mock.calls.length;

      await act(async () => {
        finishDisconnect();
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(connectionMocks.dispatch).toHaveBeenCalledTimes(
        dispatchCountAfterForce,
      );
      expect(result.current.activeSessionId).toBe(remainingSession.id);
      const removals = connectionMocks.dispatch.mock.calls.filter(
        ([action]) =>
          action.type === "REMOVE_SESSION" && action.payload === session.id,
      );
      expect(removals).toHaveLength(1);
      expect(
        SettingsManager.getInstance()
          .getActionLog()
          .some(
            (entry) =>
              entry.action === "Session closed" &&
              entry.connectionId === connection.id,
          ),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
      window.localStorage.removeItem(FORCED_SESSION_CLEANUP_LEDGER_KEY);
    }
  });

  it("coalesces duplicate manual reconnect requests through one pending primitive", async () => {
    vi.useFakeTimers();
    try {
      const connection = makeConnection({ id: "conn-existing" });
      const session = makeSession({ maxReconnectAttempts: 0 });
      connectionMocks.state = {
        sessions: [session],
        connections: [connection],
      };
      const { result, unmount } = renderHook(() => useSessionManager());

      await act(async () => {
        await Promise.all([
          result.current.handleReconnect(session),
          result.current.handleReconnect(session),
        ]);
        await vi.advanceTimersByTimeAsync(2000);
      });

      const reconnectUpdates = connectionMocks.dispatch.mock.calls.filter(
        ([action]) =>
          action.type === "UPDATE_SESSION" &&
          action.payload.status === "reconnecting",
      );
      expect(reconnectUpdates).toHaveLength(1);
      expect(reconnectUpdates[0][0].payload).toEqual(
        expect.objectContaining({
          id: session.id,
          reconnectAttempts: 1,
        }),
      );
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
