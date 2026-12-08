import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Connection,
  ConnectionSession,
} from "../../types/connection/connection";
import { mergeLocalSessionUpdate } from "../../utils/session/sessionLifecycle";

const mocks = vi.hoisted(() => {
  const state = {
    connections: [] as Connection[],
    sessions: [] as ConnectionSession[],
  };
  const dispatch = vi.fn(
    (action: { type: string; payload: ConnectionSession | string }) => {
      if (action.type === "UPDATE_SESSION") {
        const updated = action.payload as ConnectionSession;
        state.sessions = state.sessions.map((session) =>
          session.id === updated.id
            ? mergeLocalSessionUpdate(session, updated)
            : session,
        );
      } else if (action.type === "REMOVE_SESSION") {
        state.sessions = state.sessions.filter(
          (session) => session.id !== action.payload,
        );
      }
    },
  );
  return {
    state,
    dispatch,
    invoke: vi.fn(),
    settings: {
      confirmCloseActiveTab: false,
      warnOnClose: false,
      rdpSessionClosePolicy: "disconnect",
      retryAttempts: 0,
      retryDelay: 0,
      notifyOnConnect: false,
      notifyOnReconnect: false,
      notifyOnDisconnect: false,
      notifyOnError: false,
      notificationSound: false,
    },
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock("../../contexts/useConnections", () => ({
  useConnections: () => ({ state: mocks.state, dispatch: mocks.dispatch }),
}));

vi.mock("../../utils/settings/settingsManager", () => ({
  SettingsManager: {
    getInstance: () => ({
      getSettings: () => mocks.settings,
      logAction: vi.fn(),
      recordPerformanceMetric: vi.fn(),
    }),
  },
}));

vi.mock("../../utils/connection/statusChecker", () => ({
  StatusChecker: {
    getInstance: () => ({
      startChecking: vi.fn(),
      stopChecking: vi.fn(),
    }),
  },
}));

vi.mock("../../utils/recording/scriptEngine", () => ({
  ScriptEngine: {
    getInstance: () => ({
      executeScriptsForTrigger: vi.fn(async () => undefined),
    }),
  },
}));

vi.mock("../../utils/session/runtimeConnectionRegistry", () => ({
  registerRuntimeConnection: vi.fn(),
  releaseRuntimeConnection: vi.fn(),
  resolveRuntimeConnection: (connections: Connection[], connectionId: string) =>
    connections.find((connection) => connection.id === connectionId),
}));

vi.mock("../../utils/behavior/windowActions", () => ({
  BehaviorWindowActionRuntime: class {
    constructor(_options: unknown) {}
  },
}));

vi.mock("../../utils/rdp/rdpSessionHistory", () => ({
  recordRdpSessionHistory: vi.fn(),
}));

vi.mock("./useSessionLifecycleEvents", () => ({
  useSessionLifecycleEvents: () => ({
    beginEnding: vi.fn(),
    emitEnded: vi.fn(async () => undefined),
    emitStarted: vi.fn(async () => undefined),
    emitInitialStatus: vi.fn(async () => undefined),
    emitWindowSignal: vi.fn(async () => undefined),
  }),
}));

import { useSessionManager } from "./useSessionManager";

const connection = (id: string): Connection => ({
  id,
  name: id,
  protocol: "ssh",
  hostname: `${id}.example.test`,
  port: 22,
  isGroup: false,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  warnOnClose: false,
});

const session = (
  id: string,
  overrides: Partial<ConnectionSession> = {},
): ConnectionSession => ({
  id,
  connectionId: `conn-${id}`,
  name: id,
  status: "connected",
  startTime: new Date("2026-01-01T00:00:00Z"),
  protocol: "ssh",
  hostname: `${id}.example.test`,
  backendSessionId: `native-${id}`,
  shellId: `shell-${id}`,
  ...overrides,
});

type Manager = { current: ReturnType<typeof useSessionManager> };
let manager: Manager;

const mount = () => {
  manager = renderHook(() => useSessionManager()).result;
};

const dialog = () => manager.current.confirmDialog?.props;
const dialogMessage = (): string => dialog()?.message ?? "";

const openSessionIds = () => mocks.state.sessions.map((s) => s.id);

const seed = (sessions: ConnectionSession[]) => {
  mocks.state.sessions = sessions;
  mocks.state.connections = sessions.map((s) => connection(s.connectionId));
};

const startBulkClose = async (ids: string[]) => {
  let pending!: Promise<void>;
  await act(async () => {
    pending = manager.current.handleSessionsClose(ids);
    await Promise.resolve();
  });
  // Wrapped: returning the promise itself would make the caller await it.
  return { pending };
};

const choose = async (choice: "yes" | "no" | "secondary") => {
  await act(async () => {
    const props = dialog()!;
    if (choice === "yes") props.onConfirm();
    else if (choice === "no") props.onCancel();
    else props.secondaryAction.onClick();
    await Promise.resolve();
  });
};

beforeEach(() => {
  mocks.dispatch.mockClear();
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(undefined);
  mocks.settings.warnOnClose = false;
  mocks.settings.confirmCloseActiveTab = false;
});

describe("useSessionManager bulk close", () => {
  it("asks once for the whole set and keeps every tab on cancel", async () => {
    seed([session("a"), session("b"), session("c")]);
    mount();

    const { pending } = await startBulkClose(["a", "b"]);
    await waitFor(() => expect(dialogMessage()).toContain("Close all 2 tabs?"));
    expect(dialog().confirmText).toBe("Close all");
    expect(dialog().secondaryAction.label).toBe("Ask one by one");

    await choose("no");
    await act(async () => {
      await pending;
    });
    expect(openSessionIds()).toEqual(["a", "b", "c"]);
  });

  it("closes the whole set without further prompts on Close all", async () => {
    // Per-tab warnings are on: the bulk approval must cover them.
    mocks.settings.warnOnClose = true;
    seed([session("a"), session("b"), session("c")]);
    mount();

    const { pending } = await startBulkClose(["a", "b"]);
    await waitFor(() => expect(dialogMessage()).toContain("Close all 2 tabs?"));
    await choose("yes");
    await act(async () => {
      await pending;
    });

    await waitFor(() => expect(openSessionIds()).toEqual(["c"]));
    expect(manager.current.confirmDialog).toBeNull();
  });

  it("asks about each tab in turn on Ask one by one", async () => {
    // Per-tab warnings are off: choosing one-by-one must still ask.
    seed([session("a"), session("b")]);
    mount();

    const { pending } = await startBulkClose(["a", "b"]);
    await waitFor(() => expect(dialogMessage()).toContain("Close all 2 tabs?"));
    await choose("secondary");

    await waitFor(() => expect(dialogMessage()).toContain("a.example.test"));
    expect(dialogMessage()).not.toContain("Close all");
    await choose("yes");

    await waitFor(() => expect(dialogMessage()).toContain("b.example.test"));
    expect(openSessionIds()).toEqual(["b"]);
    await choose("no");

    await act(async () => {
      await pending;
    });
    expect(openSessionIds()).toEqual(["b"]);
    expect(manager.current.confirmDialog).toBeNull();
  });

  it("closes dead tabs without asking", async () => {
    const dead = { status: "error" as const, backendSessionId: undefined };
    seed([session("a", dead), session("b", dead), session("c")]);
    mount();

    const { pending } = await startBulkClose(["a", "b"]);
    await act(async () => {
      await pending;
    });

    await waitFor(() => expect(openSessionIds()).toEqual(["c"]));
    expect(manager.current.confirmDialog).toBeNull();
  });
});
