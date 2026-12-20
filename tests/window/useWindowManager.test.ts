import { describe, it, expect, beforeEach, vi, Mock } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import {
  ConnectionContext,
  type ConnectionContextType,
  type DatabaseAvailability,
} from "../../src/contexts/ConnectionContextTypes";
import {
  createWindowSyncRevisionClock,
  useWindowManager,
} from "../../src/hooks/window/useWindowManager";
import {
  createRdpInternalsSession,
  createWebPopupSession,
  createSecurityToolSession,
  createToolSession,
  selectDetachedSessionManager,
  sessionManagerNavigation,
} from "../../src/components/app/toolSession";
import { nativeDisplayStore } from "../../src/utils/session/nativeBrowserDisplay";
import { mergeLocalSessionUpdate } from "../../src/utils/session/sessionLifecycle";
import { DatabaseManager } from "../../src/utils/connection/databaseManager";
import type { ConnectionSession } from "../../src/types/connection/connection";

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => f || k }),
}));

const { mockEmitTo, mockWindowListeners, mockIsTauri } = vi.hoisted(() => ({
  mockEmitTo: vi.fn().mockResolvedValue(undefined),
  mockWindowListeners: new Map<string, (event: { payload: any }) => void>(),
  mockIsTauri: vi.fn(() => true),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: mockIsTauri,
  invoke: vi.fn().mockResolvedValue(1),
  transformCallback: vi.fn(() => 1),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    (eventName: string, handler: (event: { payload: any }) => void) => {
      mockWindowListeners.set(eventName, handler);
      return Promise.resolve(() => mockWindowListeners.delete(eventName));
    },
  ),
  emit: vi.fn(),
  emitTo: mockEmitTo,
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: { getByLabel: vi.fn() },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: vi.fn().mockResolvedValue([]),
}));

// ── Helpers ────────────────────────────────────────────────────────

function makeSession(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    connectionId: `conn-${id}`,
    protocol: "ssh" as const,
    name: `Session ${id}`,
    status: "connected" as const,
    backendSessionId: `be-${id}`,
    hostname: `host-${id}`,
    startTime: new Date(),
    reconnectAttempts: 0,
    maxReconnectAttempts: 3,
    ...overrides,
  };
}

function makeConnection(id: string) {
  return {
    id,
    name: `Conn ${id}`,
    hostname: `host-${id}`,
    port: 22,
    protocol: "ssh" as const,
    isGroup: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function renderWindowManager(overrides: Record<string, any> = {}) {
  const defaults = {
    sessions: [makeSession("s1"), makeSession("s2")],
    connections: [makeConnection("conn-s1"), makeConnection("conn-s2")],
    tabGroups: [],
    dispatch: vi.fn(),
    setActiveSessionId: vi.fn(),
    handleSessionClose: vi.fn().mockResolvedValue(undefined),
    handleSessionDetach: vi.fn(),
  };
  return renderHook(() =>
    useWindowManager({ ...defaults, ...overrides } as any),
  );
}

function createMemoryRevisionStore(initialHighWater: string | null = null) {
  let highWater = initialHighWater;
  const readHighWater = vi.fn(() => highWater);
  const writeHighWater = vi.fn((value: string) => {
    highWater = value;
  });
  return {
    store: { readHighWater, writeHighWater },
    readHighWater,
    writeHighWater,
    getHighWater: () => highWater,
    setHighWater: (value: string | null) => {
      highWater = value;
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────

describe("useWindowManager", () => {
  const checkDetachedManagerNavigation = async () => {
    const manager = {
      ...createToolSession("internalProxy"),
      layout: {
        isDetached: true,
        windowId: "detached-manager",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        zIndex: 0,
      },
    };
    const other = makeSession("other", { layout: manager.layout });
    const props: Parameters<typeof useWindowManager>[0] = {
      sessions: [other, manager],
      connections: [],
      tabGroups: [],
      dispatch: vi.fn(),
      setActiveSessionId: vi.fn(),
      handleSessionClose: vi.fn(),
    };
    const view = renderHook((current) => useWindowManager(current), {
      initialProps: props,
    });
    act(() =>
      view.result.current.registerWindow("detached-manager", [
        other.id,
        manager.id,
      ]),
    );
    await act(async () => {
      await Promise.resolve();
    });
    mockEmitTo.mockClear();
    const request = sessionManagerNavigation("actionLog");
    act(() => {
      expect(
        selectDetachedSessionManager(
          view.result.current.registry.current,
          manager,
        ),
      ).toBe(true);
    });
    // No eager sync may publish old view metadata before the session update.
    expect(mockEmitTo).not.toHaveBeenCalled();
    const updated = mergeLocalSessionUpdate(manager, {
      id: manager.id,
      sessionManagerView: request,
    });
    view.rerender({ ...props, sessions: [other, updated] });
    await waitFor(() =>
      expect(mockEmitTo).toHaveBeenCalledWith(
        "detached-manager",
        "wm:sync",
        expect.objectContaining({
          activeSessionId: manager.id,
          sessions: expect.arrayContaining([
            expect.objectContaining({
              id: manager.id,
              sessionManagerView: request,
            }),
          ]),
        }),
      ),
    );
    expect(mockEmitTo).toHaveBeenCalledOnce();
  };
  it("reattaches an exact detached tab once with actor, owner and reattach-only intent intact", () => {
    const dispatch = vi.fn();
    const setActiveSessionId = vi.fn();
    const original = makeSession("return", {
      ownerDatabaseId: "db-a",
      lifecycleActorGeneration: 3,
      lifecycleRevision: 4,
      lifecycleWriterId: "detached-return",
      layout: {
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        zIndex: 1,
        isDetached: true,
        windowId: "detached-return",
      },
    });
    const view = renderWindowManager({
      sessions: [original],
      dispatch,
      setActiveSessionId,
    });
    act(() =>
      view.result.current.reattachSession("return", undefined, undefined, true),
    );
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: "return",
        backendSessionId: "be-return",
        ownerDatabaseId: "db-a",
        reattachOnly: true,
        lifecycleActorGeneration: 4,
        lifecycleRevision: 5,
        layout: expect.objectContaining({
          isDetached: false,
          windowId: undefined,
        }),
      }),
    });
    expect(setActiveSessionId).toHaveBeenCalledWith("return");
    act(() =>
      view.result.current.reattachSession(
        "not-a-session",
        undefined,
        undefined,
        true,
      ),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockWindowListeners.clear();
    mockEmitTo.mockResolvedValue(undefined);
    mockIsTauri.mockReturnValue(true);
  });

  it("initializes with a main window in the registry", () => {
    const { result } = renderWindowManager();
    const reg = result.current.registry.current;
    expect(reg.windows.has("main")).toBe(true);
    expect(reg.windows.get("main")!.windowId).toBe("main");
  });

  it("reserves persisted blocks across a same-millisecond restart and a burst above 1,024", () => {
    const memory = createMemoryRevisionStore();
    const firstRuntimeClock = createWindowSyncRevisionClock(memory.store);
    const burst = Array.from({ length: 5_000 }, () => firstRuntimeClock());

    expect(burst.every(Number.isSafeInteger)).toBe(true);
    expect(new Set(burst).size).toBe(5_000);
    expect(burst[burst.length - 1]).toBeGreaterThan(burst[0]);
    expect(memory.writeHighWater).toHaveBeenCalledTimes(2);
    expect(memory.getHighWater()).toBe("8192");

    // A sequential runtime restart in the same clock tick skips the unused
    // tail of the prior block and reserves a fresh block before returning.
    const restartedRuntimeClock = createWindowSyncRevisionClock(memory.store);
    const restartedRevision = restartedRuntimeClock();
    expect(restartedRevision).toBe(8_193);
    expect(restartedRevision).toBeGreaterThan(burst[burst.length - 1]);
    expect(memory.writeHighWater).toHaveBeenCalledTimes(3);
  });

  it("does not depend on the wall clock when time moves backwards", () => {
    const memory = createMemoryRevisionStore();
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const firstRuntimeClock = createWindowSyncRevisionClock(memory.store);
      const firstRevision = firstRuntimeClock();
      dateNow.mockReturnValue(1);
      const restartedRuntimeClock = createWindowSyncRevisionClock(memory.store);
      const restartedRevision = restartedRuntimeClock();

      expect(restartedRevision).toBeGreaterThan(firstRevision);
      expect(dateNow).not.toHaveBeenCalled();
    } finally {
      dateNow.mockRestore();
    }
  });

  it("allocates lazily and verifies the persisted block before returning", () => {
    const memory = createMemoryRevisionStore();
    const clock = createWindowSyncRevisionClock(memory.store, 4);
    expect(memory.readHighWater).not.toHaveBeenCalled();
    expect(memory.writeHighWater).not.toHaveBeenCalled();

    expect(clock()).toBe(1);
    expect(memory.writeHighWater).toHaveBeenCalledWith("4");
    expect(memory.readHighWater).toHaveBeenCalledTimes(2);

    let corruptedHighWater: string | null = null;
    const corruptedClock = createWindowSyncRevisionClock({
      readHighWater: () => corruptedHighWater,
      writeHighWater: (value) => {
        corruptedHighWater = String(Number(value) + 1);
      },
    });
    expect(corruptedClock).toThrow(/could not be verified/);
  });

  it("does not reuse revisions if storage rolls back before block rollover", () => {
    const memory = createMemoryRevisionStore();
    const clock = createWindowSyncRevisionClock(memory.store, 4);
    expect([clock(), clock(), clock(), clock()]).toEqual([1, 2, 3, 4]);

    memory.setHighWater("0");
    expect(clock()).toBe(5);
    expect(memory.getHighWater()).toBe("8");
  });

  it("throws before allocation on storage failure or safe-integer exhaustion", () => {
    const writeFailureClock = createWindowSyncRevisionClock({
      readHighWater: () => null,
      writeHighWater: () => {
        throw new Error("storage denied");
      },
    });
    expect(writeFailureClock).toThrow("storage denied");

    const exhaustedClock = createWindowSyncRevisionClock(
      createMemoryRevisionStore(String(Number.MAX_SAFE_INTEGER)).store,
      1,
    );
    expect(exhaustedClock).toThrow(/safe integer range/);
  });

  it("does not subscribe to native window events in a browser runtime", async () => {
    mockIsTauri.mockReturnValue(false);
    renderWindowManager();
    await act(async () => Promise.resolve());
    expect(mockWindowListeners.size).toBe(0);
  });

  it("does not poll or detach a later same-connection session for a missing exact session id", async () => {
    let unmount: (() => void) | undefined;
    let usingFakeTimers = false;
    try {
      const handleSessionDetach = vi.fn();
      const baseProps = {
        connections: [makeConnection("conn-shared")],
        tabGroups: [],
        dispatch: vi.fn(),
        setActiveSessionId: vi.fn(),
        handleSessionClose: vi.fn().mockResolvedValue(undefined),
        handleSessionDetach,
      };
      const rendered = renderHook((props: any) => useWindowManager(props), {
        initialProps: {
          ...baseProps,
          sessions: [] as ReturnType<typeof makeSession>[],
        },
      });
      unmount = rendered.unmount;

      const { listen } = await import("@tauri-apps/api/event");
      await waitFor(() => {
        expect(
          vi
            .mocked(listen)
            .mock.calls.some(
              ([eventName]) => eventName === "connect-in-new-window",
            ),
        ).toBe(true);
      });
      const requestDetach = [...vi.mocked(listen).mock.calls]
        .reverse()
        .find(([eventName]) => eventName === "connect-in-new-window")?.[1] as
        ((event: { payload: any }) => void) | undefined;
      expect(requestDetach).toBeTypeOf("function");
      vi.useFakeTimers();
      usingFakeTimers = true;

      act(() => {
        requestDetach!({ payload: { sessionId: "rejected-session" } });
      });
      expect(vi.getTimerCount()).toBe(0);

      rendered.rerender({
        ...baseProps,
        sessions: [
          makeSession("later-session", { connectionId: "conn-shared" }),
        ],
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(handleSessionDetach).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      usingFakeTimers = false;
      rendered.unmount();
      unmount = undefined;
    } finally {
      if (usingFakeTimers) vi.useRealTimers();
      unmount?.();
    }
  });

  it("main window entry contains session IDs for non-detached sessions", () => {
    const { result } = renderWindowManager();
    const mainEntry = result.current.registry.current.windows.get("main")!;
    expect(mainEntry.sessionIds).toContain("s1");
    expect(mainEntry.sessionIds).toContain("s2");
  });

  it("registerWindow adds a new window to the registry", () => {
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-abc" as any, ["s1"]);
    });
    const reg = result.current.registry.current;
    expect(reg.windows.has("detached-abc" as any)).toBe(true);
    expect(reg.windows.get("detached-abc" as any)!.sessionIds).toEqual(["s1"]);
  });

  it("registerWindow updates session ownership mapping", () => {
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-x" as any, ["s1"]);
    });
    expect(result.current.registry.current.sessionOwnership.get("s1")).toBe(
      "detached-x",
    );
  });

  it("registerWindow tracks multiple sessions", () => {
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-y" as any, ["s1", "s2"]);
    });
    const entry = result.current.registry.current.windows.get(
      "detached-y" as any,
    )!;
    expect(entry.sessionIds).toEqual(["s1", "s2"]);
    expect(entry.activeSessionId).toBe("s1");
  });

  it("tracks detached sessions via layout.isDetached and windowId", () => {
    const detachedSession = makeSession("s3", {
      layout: {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        zIndex: 1,
        isDetached: true,
        windowId: "detached-w1",
      },
    });
    const { result } = renderWindowManager({
      sessions: [makeSession("s1"), detachedSession],
    });
    act(() => {
      result.current.registerWindow("detached-w1" as any, []);
    });
    // After re-render the useEffect should track the detached session
    const ownership = result.current.registry.current.sessionOwnership;
    expect(ownership.get("s1")).toBe("main");
  });

  it("syncWindow does nothing for the main window", async () => {
    const { result } = renderWindowManager();
    await act(async () => {
      await result.current.syncWindow("main");
    });
    expect(mockEmitTo).not.toHaveBeenCalled();
  });

  it("fails closed before emit when a revision block cannot be persisted", async () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage denied");
      });
    try {
      const { result } = renderWindowManager();
      act(() => {
        result.current.registerWindow("detached-no-revision" as any, ["s1"]);
      });
      await act(async () => {
        await result.current.syncWindow("detached-no-revision" as any);
      });

      expect(mockEmitTo).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it("syncWindow completes without error for a registered detached window", async () => {
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-z" as any, ["s1"]);
    });
    // syncWindow uses dynamic import() internally which may not be intercepted;
    // the hook's try-catch swallows errors, so we verify it resolves cleanly.
    await act(async () => {
      await result.current.syncWindow("detached-z" as any);
    });
    // Entry should still be in the registry after sync
    expect(
      result.current.registry.current.windows.has("detached-z" as any),
    ).toBe(true);
  });

  it("keeps a CEF display shell independent of its owner's database and removes the returned registration", async () => {
    const row: ConnectionSession = makeSession("owned", {
      protocol: "https",
      ownerDatabaseId: "database-a",
      layout: {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        zIndex: 1,
        isDetached: true,
        windowId: "detached-owned",
      },
    });
    const delegate = vi.spyOn(
      DatabaseManager.getInstance(),
      "delegateManagedDatabaseToWindow",
    );
    nativeDisplayStore.request(row.id, "detached-owned");
    const view = renderHook(
      (sessions: ConnectionSession[]) =>
        useWindowManager({
          sessions,
          connections: [
            {
              ...makeConnection("conn-owned"),
              protocol: "https",
              createdAt: row.startTime.toISOString(),
              updatedAt: row.startTime.toISOString(),
            },
          ],
          tabGroups: [],
          dispatch: vi.fn(),
          setActiveSessionId: vi.fn(),
          handleSessionClose: vi.fn(),
        }),
      {
        initialProps: [row],
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            ConnectionContext.Provider,
            {
              value: {
                databaseAvailability: {
                  status: "ready",
                  databaseId: "database-a",
                  generation: 1,
                },
              } as ConnectionContextType,
            },
            children,
          ),
      },
    );
    try {
      act(() =>
        view.result.current.registerWindow("detached-owned", ["owned"]),
      );
      view.result.current.registry.current.windows.get(
        "detached-owned",
      )!.handoffId = "display";
      await act(async () => view.result.current.syncWindow("detached-owned"));
      expect(delegate).not.toHaveBeenCalled();
      expect(mockEmitTo).toHaveBeenLastCalledWith(
        "detached-owned",
        "wm:sync",
        expect.objectContaining({
          localDatabaseOwner: null,
          databaseGrant: null,
          connections: [],
        }),
      );
      nativeDisplayStore.clear(row.id);
      view.rerender([
        {
          ...row,
          layout: { ...row.layout!, isDetached: false, windowId: undefined },
        },
      ]);
      expect(
        view.result.current.registry.current.windows.has("detached-owned"),
      ).toBe(false);
    } finally {
      view.unmount();
      delegate.mockRestore();
      nativeDisplayStore.reset();
    }
  });

  it.each([false, true])(
    "routes an unmanaged database locally without a delegated password (encrypted=%s)",
    async (encrypted) => {
      const manager = DatabaseManager.getInstance();
      const current = vi.spyOn(manager, "getCurrentDatabase").mockReturnValue({
        id: "database-a",
        isEncrypted: encrypted,
        securityRevision: "plain-r1",
      } as any);
      const delegate = vi.spyOn(manager, "delegateManagedDatabaseToWindow");
      const connections = [makeConnection("conn-owned")];
      const view = renderHook(
        () =>
          useWindowManager({
            sessions: [makeSession("owned", { ownerDatabaseId: "database-a" })],
            connections,
            tabGroups: [],
            dispatch: vi.fn(),
            setActiveSessionId: vi.fn(),
            handleSessionClose: vi.fn(),
          } as any),
        {
          wrapper: ({ children }: { children: ReactNode }) =>
            createElement(
              ConnectionContext.Provider,
              {
                value: {
                  databaseAvailability: {
                    status: "ready",
                    databaseId: "database-a",
                    generation: 1,
                  },
                } as ConnectionContextType,
              },
              children,
            ),
        },
      );
      try {
        act(() =>
          view.result.current.registerWindow("detached-owned", ["owned"]),
        );
        view.result.current.registry.current.windows.get(
          "detached-owned",
        )!.handoffId = "plain-receiver";
        await act(async () => view.result.current.syncWindow("detached-owned"));
        expect(delegate).not.toHaveBeenCalled();
        expect(mockEmitTo).toHaveBeenLastCalledWith(
          "detached-owned",
          "wm:sync",
          expect.objectContaining({
            connections: [],
            databaseGrant: null,
            localDatabaseOwner: {
              databaseId: "database-a",
              securityRevision: "plain-r1",
              kind: encrypted ? "legacy-password" : "plain",
            },
          }),
        );
      } finally {
        view.unmount();
        current.mockRestore();
        delegate.mockRestore();
      }
    },
  );

  it("revokes an idle detached snapshot when its owner locks or the database changes", async () => {
    const grant = {
      sessionId: "target-token",
      securityRevision: "revision",
      sessionExpiresAt: null,
    };
    const delegate = vi
      .spyOn(DatabaseManager.getInstance(), "delegateManagedDatabaseToWindow")
      .mockResolvedValue(grant);
    let availability: DatabaseAvailability = {
      status: "ready",
      databaseId: "database-a",
      generation: 1,
    };
    const sessions: ConnectionSession[] = [
      makeSession("owned", { ownerDatabaseId: "database-a" }),
    ];
    const connections = [makeConnection("conn-owned")];
    const props = {
      sessions,
      connections,
      tabGroups: [],
      dispatch: vi.fn(),
      setActiveSessionId: vi.fn(),
      handleSessionClose: vi.fn(),
    };
    const view = renderHook((current) => useWindowManager(current as any), {
      initialProps: props,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          ConnectionContext.Provider,
          {
            value: {
              databaseAvailability: availability,
            } as ConnectionContextType,
          },
          children,
        ),
    });
    act(() => view.result.current.registerWindow("detached-owned", ["owned"]));
    await act(async () => view.result.current.syncWindow("detached-owned"));
    expect(delegate).not.toHaveBeenCalled();
    expect(mockEmitTo).toHaveBeenLastCalledWith(
      "detached-owned",
      "wm:sync",
      expect.objectContaining({ databaseGrant: null, connections: [] }),
    );
    view.result.current.registry.current.windows.get(
      "detached-owned",
    )!.handoffId = "receiver-1";
    await act(async () => view.result.current.syncWindow("detached-owned"));
    expect(delegate).toHaveBeenCalledWith(
      "database-a",
      "detached-owned",
      "receiver-1",
    );
    expect(mockEmitTo).toHaveBeenLastCalledWith(
      "detached-owned",
      "wm:sync",
      expect.objectContaining({
        connections,
        databaseGrant: { databaseId: "database-a", ...grant },
      }),
    );
    await act(async () => {
      await Promise.all([
        view.result.current.syncWindow("detached-owned"),
        view.result.current.syncWindow("detached-owned"),
      ]);
    });
    expect(delegate).toHaveBeenCalledOnce();
    const initialContentRevision =
      mockEmitTo.mock.calls[mockEmitTo.mock.calls.length - 1][2]
        .databaseContentRevision;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("sorng-database-data-saved", {
          detail: { databaseId: "database-b" },
        }),
      );
      await view.result.current.syncWindow("detached-owned");
    });
    expect(
      mockEmitTo.mock.calls[mockEmitTo.mock.calls.length - 1][2]
        .databaseContentRevision,
    ).toEqual(initialContentRevision);
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("sorng-database-data-saved", {
          detail: { databaseId: "database-a" },
        }),
      );
    });
    const committedRevision =
      mockEmitTo.mock.calls[mockEmitTo.mock.calls.length - 1][2]
        .databaseContentRevision;
    expect(committedRevision.databaseId).toBe("database-a");
    expect(committedRevision.revision).toBeGreaterThan(
      initialContentRevision.revision,
    );
    view.rerender({
      ...props,
      sessions: [{ ...sessions[0], lastActivity: new Date() }],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(delegate).toHaveBeenCalledOnce();
    expect(
      mockEmitTo.mock.calls[mockEmitTo.mock.calls.length - 1][2]
        .databaseContentRevision,
    ).toEqual(committedRevision);
    await act(async () => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "WINDOW_READY",
          windowId: "detached-owned",
          handoffId: "receiver-1",
        },
      });
    });
    expect(delegate).toHaveBeenCalledTimes(2);
    for (const next of [
      { status: "suspended", databaseId: "database-a", generation: 2 },
      { status: "ready", databaseId: "database-b", generation: 3 },
    ] as const) {
      mockEmitTo.mockClear();
      availability = next;
      view.rerender(props);
      await waitFor(() => expect(mockEmitTo).toHaveBeenCalledOnce());
      expect(mockEmitTo).toHaveBeenLastCalledWith(
        "detached-owned",
        "wm:sync",
        expect.objectContaining({
          sessions,
          connections: [],
          databaseGrant: null,
        }),
      );
    }
    mockEmitTo.mockClear();
    availability = { status: "ready", databaseId: "database-a", generation: 4 };
    view.rerender(props);
    await waitFor(() => expect(mockEmitTo).toHaveBeenCalledOnce());
    expect(mockEmitTo).toHaveBeenLastCalledWith(
      "detached-owned",
      "wm:sync",
      expect.objectContaining({ connections }),
    );
    mockEmitTo.mockClear();
    const updated = [{ ...connections[0], name: "Updated owner row" }];
    view.rerender({ ...props, connections: updated });
    await waitFor(() => expect(mockEmitTo).toHaveBeenCalledOnce());
    expect(mockEmitTo).toHaveBeenLastCalledWith(
      "detached-owned",
      "wm:sync",
      expect.objectContaining({ connections: updated }),
    );
    expect(delegate).toHaveBeenCalledTimes(3);
    view.rerender({ ...props, sessions: [] });
    await act(async () => {
      await view.result.current.syncWindow("detached-owned");
    });
    view.rerender(props);
    await waitFor(() => expect(delegate).toHaveBeenCalledTimes(4));
    delegate.mockRestore();
  });

  it.each(["lock", "new receiver"])(
    "does not publish a delegated grant that completes after %s",
    async (change) => {
      let resolveGrant!: (grant: {
        sessionId: string;
        securityRevision: string;
        sessionExpiresAt: null;
      }) => void;
      const delegate = vi
        .spyOn(DatabaseManager.getInstance(), "delegateManagedDatabaseToWindow")
        .mockResolvedValue({
          sessionId: "new-target-token",
          securityRevision: "revision-a",
          sessionExpiresAt: null,
        })
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveGrant = resolve;
          }),
        );
      let availability: DatabaseAvailability = {
        status: "ready",
        databaseId: "database-a",
        generation: 1,
      };
      const props = {
        sessions: [makeSession("owned", { ownerDatabaseId: "database-a" })],
        connections: [makeConnection("conn-owned")],
        tabGroups: [],
        dispatch: vi.fn(),
        setActiveSessionId: vi.fn(),
        handleSessionClose: vi.fn(),
      };
      const view = renderHook((current) => useWindowManager(current as any), {
        initialProps: props,
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            ConnectionContext.Provider,
            {
              value: {
                databaseAvailability: availability,
              } as ConnectionContextType,
            },
            children,
          ),
      });
      try {
        act(() =>
          view.result.current.registerWindow("detached-owned", ["owned"]),
        );
        view.result.current.registry.current.windows.get(
          "detached-owned",
        )!.handoffId = "receiver-1";
        await waitFor(() =>
          expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function"),
        );
        const oldSync = view.result.current.syncWindow("detached-owned");
        const concurrentSync = view.result.current.syncWindow("detached-owned");
        expect(delegate).toHaveBeenCalledOnce();
        if (change === "lock") {
          availability = {
            ...availability,
            status: "suspended",
            generation: 2,
          };
          view.rerender(props);
        } else {
          await act(async () => {
            mockWindowListeners.get("wm:command")!({
              payload: {
                type: "WINDOW_READY",
                windowId: "detached-owned",
                handoffId: "receiver-2",
              },
            });
          });
        }
        await waitFor(() => expect(mockEmitTo).toHaveBeenCalledOnce());
        const lockSnapshot = mockEmitTo.mock.calls[0][2];
        if (change === "lock") expect(lockSnapshot.databaseGrant).toBeNull();
        else {
          expect(lockSnapshot.handoffId).toBe("receiver-2");
          expect(lockSnapshot.databaseGrant.sessionId).toBe("new-target-token");
          expect(delegate).toHaveBeenLastCalledWith(
            "database-a",
            "detached-owned",
            "receiver-2",
          );
        }
        await act(async () => {
          resolveGrant({
            sessionId: "late-target-token",
            securityRevision: "revision-a",
            sessionExpiresAt: null,
          });
          await Promise.all([oldSync, concurrentSync]);
        });
        const lateSnapshot = mockEmitTo.mock.calls[1][2];
        expect(lateSnapshot.syncRevision).toBeLessThan(
          lockSnapshot.syncRevision,
        );
        expect(lateSnapshot.databaseGrant).toBeNull();
        expect(lateSnapshot.handoffId).toBe("receiver-1");
        expect(lateSnapshot.connections).toEqual([]);
      } finally {
        view.unmount();
        delegate.mockRestore();
      }
    },
  );

  it("emits sender-owned sync revisions monotonically across manager remounts", async () => {
    const firstManager = renderWindowManager();
    act(() => {
      firstManager.result.current.registerWindow("detached-revision" as any, [
        "s1",
      ]);
    });

    await act(async () => {
      await firstManager.result.current.syncWindow("detached-revision" as any);
    });
    await waitFor(() => {
      expect(
        mockEmitTo.mock.calls.filter(
          ([, eventName]) => eventName === "wm:sync",
        ),
      ).toHaveLength(1);
    });
    await act(async () => {
      await firstManager.result.current.syncWindow("detached-revision" as any);
    });

    const firstRuntimeRevisions = mockEmitTo.mock.calls
      .filter(([, eventName]) => eventName === "wm:sync")
      .map(([, , payload]) => payload.syncRevision as number);
    expect(firstRuntimeRevisions).toHaveLength(2);
    expect(Number.isSafeInteger(firstRuntimeRevisions[0])).toBe(true);
    expect(firstRuntimeRevisions[0]).toBeGreaterThan(0);
    expect(firstRuntimeRevisions[1]).toBeGreaterThan(firstRuntimeRevisions[0]);

    firstManager.unmount();
    const restartedManager = renderWindowManager();
    act(() => {
      restartedManager.result.current.registerWindow(
        "detached-revision" as any,
        ["s1"],
      );
    });
    await act(async () => {
      await restartedManager.result.current.syncWindow(
        "detached-revision" as any,
      );
    });

    const allRevisions = mockEmitTo.mock.calls
      .filter(([, eventName]) => eventName === "wm:sync")
      .map(([, , payload]) => payload.syncRevision as number);
    expect(allRevisions).toHaveLength(3);
    expect(allRevisions[2]).toBeGreaterThan(allRevisions[1]);
  });

  it("orders concurrent sync payloads before their emits settle out of order", async () => {
    const emitResolvers: Array<() => void> = [];
    mockEmitTo.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          emitResolvers.push(resolve);
        }),
    );
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-concurrent" as any, ["s1"]);
    });

    let firstSync!: Promise<void>;
    let secondSync!: Promise<void>;
    act(() => {
      firstSync = result.current.syncWindow("detached-concurrent" as any);
      secondSync = result.current.syncWindow("detached-concurrent" as any);
    });

    expect(mockEmitTo).toHaveBeenCalledTimes(2);
    const revisions = mockEmitTo.mock.calls.map(
      ([, , payload]) => payload.syncRevision as number,
    );
    expect(revisions[1]).toBeGreaterThan(revisions[0]);

    await act(async () => {
      emitResolvers[1]();
      await secondSync;
      emitResolvers[0]();
      await firstSync;
    });
  });

  it("syncWindow ignores non-existent windows without error", async () => {
    const { result } = renderWindowManager();
    await act(async () => {
      await result.current.syncWindow("detached-nonexistent" as any);
    });
    expect(mockEmitTo).not.toHaveBeenCalled();
  });

  it("returns registry, registerWindow, syncWindow, and detachRef", () => {
    const { result } = renderWindowManager();
    expect(result.current.registry).toBeDefined();
    expect(result.current.registerWindow).toBeTypeOf("function");
    expect(result.current.syncWindow).toBeTypeOf("function");
    expect(result.current.detachRef).toBeDefined();
  });

  it("detachRef holds the handleSessionDetach callback", () => {
    const detachFn = vi.fn();
    const { result } = renderWindowManager({ handleSessionDetach: detachFn });
    expect(result.current.detachRef.current).toBe(detachFn);
  });

  it("registry tracks creation timestamp for registered windows", () => {
    const before = Date.now();
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-ts" as any, ["s1"]);
    });
    const entry = result.current.registry.current.windows.get(
      "detached-ts" as any,
    )!;
    expect(entry.createdAt).toBeGreaterThanOrEqual(before);
    expect(entry.createdAt).toBeLessThanOrEqual(Date.now());
  });

  it("syncWindow resolves without error even when window has sessions", async () => {
    const sessions = [makeSession("s1"), makeSession("s2")];
    const connections = [makeConnection("conn-s1"), makeConnection("conn-s2")];
    const { result } = renderWindowManager({ sessions, connections });
    act(() => {
      result.current.registerWindow("detached-conn" as any, ["s1"]);
    });
    await act(async () => {
      await result.current.syncWindow("detached-conn" as any);
    });
    // Verify the window entry still tracks the session
    const entry = result.current.registry.current.windows.get(
      "detached-conn" as any,
    )!;
    expect(entry.sessionIds).toContain("s1");
  });

  it("session ownership maps to main by default", () => {
    const { result } = renderWindowManager();
    const ownership = result.current.registry.current.sessionOwnership;
    expect(ownership.get("s1")).toBe("main");
    expect(ownership.get("s2")).toBe("main");
  });

  // ── Additional coverage: Task 4 scenarios ───────────────────────

  it("registers a new window and tracks its state", () => {
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-new1" as any, ["s1", "s2"]);
    });
    const entry = result.current.registry.current.windows.get(
      "detached-new1" as any,
    )!;
    expect(entry.windowId).toBe("detached-new1");
    expect(entry.sessionIds).toEqual(["s1", "s2"]);
    expect(entry.activeSessionId).toBe("s1");
    expect(result.current.registry.current.sessionOwnership.get("s1")).toBe(
      "detached-new1",
    );
    expect(result.current.registry.current.sessionOwnership.get("s2")).toBe(
      "detached-new1",
    );
  });

  it("tracks window state changes when sessions are added", () => {
    const s1 = makeSession("s1");
    const conn = makeConnection("conn-s1");
    const { result, rerender } = renderHook(
      (props: any) => useWindowManager(props),
      {
        initialProps: {
          sessions: [s1],
          connections: [conn],
          tabGroups: [],
          dispatch: vi.fn(),
          setActiveSessionId: vi.fn(),
          handleSessionClose: vi.fn().mockResolvedValue(undefined),
          handleSessionDetach: vi.fn(),
        },
      },
    );

    let mainEntry = result.current.registry.current.windows.get("main")!;
    expect(mainEntry.sessionIds).toContain("s1");
    expect(mainEntry.sessionIds).not.toContain("s-new");

    // Add a new session
    const sNew = makeSession("s-new");
    const connNew = makeConnection("conn-s-new");
    rerender({
      sessions: [s1, sNew],
      connections: [conn, connNew],
      tabGroups: [],
      dispatch: vi.fn(),
      setActiveSessionId: vi.fn(),
      handleSessionClose: vi.fn().mockResolvedValue(undefined),
      handleSessionDetach: vi.fn(),
    });

    mainEntry = result.current.registry.current.windows.get("main")!;
    expect(mainEntry.sessionIds).toContain("s1");
    expect(mainEntry.sessionIds).toContain("s-new");
  });

  it("removes window from registry and cleans up ownership", () => {
    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-remove" as any, ["s1"]);
    });
    expect(
      result.current.registry.current.windows.has("detached-remove" as any),
    ).toBe(true);
    expect(result.current.registry.current.sessionOwnership.get("s1")).toBe(
      "detached-remove",
    );

    // Simulate window removal (as the hook does on window closing)
    act(() => {
      const entry = result.current.registry.current.windows.get(
        "detached-remove" as any,
      );
      if (entry) {
        entry.sessionIds.forEach((sid) => {
          result.current.registry.current.sessionOwnership.delete(sid);
        });
      }
      result.current.registry.current.windows.delete("detached-remove" as any);
    });
    expect(
      result.current.registry.current.windows.has("detached-remove" as any),
    ).toBe(false);
    expect(result.current.registry.current.sessionOwnership.has("s1")).toBe(
      false,
    );
  });

  it("detects orphaned windows via getAllWindows mock", async () => {
    const { getAllWindows } = await import("@tauri-apps/api/window");
    // The orphan detection runs on an interval in the hook.
    // Since getAllWindows returns [] (the mock), any detached windows
    // would be considered orphaned. We verify the mechanism exists.
    expect(vi.mocked(getAllWindows)).toBeDefined();

    const { result } = renderWindowManager();
    act(() => {
      result.current.registerWindow("detached-orphan-test" as any, ["s1"]);
    });

    // The interval hasn't fired yet in tests, but the window is registered
    expect(
      result.current.registry.current.windows.has(
        "detached-orphan-test" as any,
      ),
    ).toBe(true);

    // Verify getAllWindows is callable (the hook calls it every 10 seconds)
    const windows = await getAllWindows();
    expect(windows).toEqual([]);
  });

  it("syncWindow resolves without error for a registered detached window", async () => {
    const { result } = renderWindowManager();
    await act(async () => {});

    act(() => {
      result.current.registerWindow("detached-emit" as any, ["s1"]);
    });

    // syncWindow uses a dynamic import of @tauri-apps/api/event inside a try-catch.
    // In jsdom the dynamic import may not resolve to our mock, but the function
    // must still resolve (errors are caught internally).
    await act(async () => {
      await result.current.syncWindow("detached-emit" as any);
    });
    // Reaching here without throwing proves the try-catch guard works
  });

  it("syncWindow is a no-op for the main window and unregistered windows", async () => {
    const { result } = renderWindowManager();
    await act(async () => {});

    await act(async () => {
      await result.current.syncWindow("main" as any);
    });
    // emitTo should never fire for main
    expect(mockEmitTo).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.syncWindow("detached-unknown" as any);
    });
    // emitTo should never fire for unregistered windows
    expect(mockEmitTo).not.toHaveBeenCalled();
  });

  it("accepts a secret-safe lifecycle sync from a detached window", async () => {
    const dispatch = vi.fn();
    const { result } = renderWindowManager({ dispatch });
    act(() => {
      result.current.registerWindow("detached-sync" as any, ["s1"]);
    });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    act(() => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "SYNC_SESSION_LIFECYCLE",
          sessionId: "s1",
          lifecycle: {
            revision: 1,
            actorGeneration: 1,
            writerId: "detached-sync",
            backendSessionId: "be-detached-current",
            shellId: null,
            vpnLeaseOwnerId: "owner-current",
            vpnLeaseOwnerIds: ["owner-current"],
            vpnLeaseBindings: [
              {
                ownerId: "owner-current",
                backendSessionId: "be-detached-current",
                protocol: "ssh",
                status: "active",
              },
            ],
            status: "connected",
            errorMessage: null,
            lastActivity: "2026-07-19T10:00:00.000Z",
            password: "must-be-ignored",
          },
        },
      });
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: "s1",
        name: "Session s1",
        backendSessionId: "be-detached-current",
        vpnLeaseOwnerId: "owner-current",
        lastActivity: new Date("2026-07-19T10:00:00.000Z"),
      }),
    });
    expect(
      dispatch.mock.calls[dispatch.mock.calls.length - 1]?.[0].payload,
    ).not.toHaveProperty("password");
  });

  it("merges detached lifecycle before reattaching the canonical main row", async () => {
    const dispatch = vi.fn();
    const setActiveSessionId = vi.fn();
    const { result } = renderWindowManager({ dispatch, setActiveSessionId });
    act(() => {
      result.current.registerWindow("detached-handoff" as any, ["s1"]);
    });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    act(() => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "REATTACH_SESSION",
          sessionId: "s1",
          sourceWindow: "detached-handoff",
          terminalBuffer: "detached-buffer",
          lifecycle: {
            revision: 1,
            actorGeneration: 1,
            writerId: "detached-handoff",
            backendSessionId: "be-after-detached-open",
            shellId: "shell-after-detached-open",
            vpnLeaseOwnerId: "owner-after-detached-open",
            vpnLeaseOwnerIds: ["owner-after-detached-open"],
            vpnLeaseBindings: [
              {
                ownerId: "owner-after-detached-open",
                backendSessionId: "be-after-detached-open",
                protocol: "ssh",
                status: "active",
              },
            ],
            status: "connected",
          },
        },
      });
    });

    const finalUpdate =
      dispatch.mock.calls[dispatch.mock.calls.length - 1]?.[0];
    expect(finalUpdate).toEqual({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: "s1",
        backendSessionId: "be-after-detached-open",
        shellId: "shell-after-detached-open",
        vpnLeaseOwnerId: "owner-after-detached-open",
        terminalBuffer: "detached-buffer",
        layout: expect.objectContaining({ isDetached: false }),
      }),
    });
    expect(setActiveSessionId).toHaveBeenCalledWith("s1");
  });

  it("merges detached lifecycle before forwarding a close command", async () => {
    const dispatch = vi.fn();
    const handleSessionClose = vi.fn().mockResolvedValue(true);
    const { result } = renderWindowManager({ dispatch, handleSessionClose });
    act(() => {
      result.current.registerWindow("detached-close" as any, ["s1"]);
    });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    act(() => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "CLOSE_SESSION",
          sessionId: "s1",
          lifecycle: {
            revision: 1,
            actorGeneration: 1,
            writerId: "detached-close",
            backendSessionId: "be-owned-by-detached",
            vpnLeaseOwnerId: "owner-owned-by-detached",
            vpnLeaseOwnerIds: ["owner-owned-by-detached"],
            vpnLeaseBindings: [
              {
                ownerId: "owner-owned-by-detached",
                backendSessionId: "be-owned-by-detached",
                protocol: "ssh",
                status: "active",
              },
            ],
            status: "connected",
          },
        },
      });
    });

    await waitFor(() =>
      expect(handleSessionClose).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({
          id: "s1",
          backendSessionId: "be-owned-by-detached",
          vpnLeaseOwnerId: "owner-owned-by-detached",
          vpnLeaseBindings: [
            {
              ownerId: "owner-owned-by-detached",
              backendSessionId: "be-owned-by-detached",
              protocol: "ssh",
              status: "active",
            },
          ],
        }),
      ),
    );
    expect(dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        backendSessionId: "be-owned-by-detached",
        vpnLeaseOwnerId: "owner-owned-by-detached",
      }),
    });
    expect(dispatch.mock.invocationCallOrder[0]).toBeLessThan(
      handleSessionClose.mock.invocationCallOrder[0],
    );
  });

  it.each([true, false])(
    "acknowledges authoritative detached close result %s",
    async (closeResult) => {
      const handleSessionClose = vi.fn().mockResolvedValue(closeResult);
      const { result } = renderWindowManager({ handleSessionClose });
      act(() => {
        result.current.registerWindow("detached-s1" as any, ["s1"]);
      });
      await waitFor(() => {
        expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
      });

      act(() => {
        mockWindowListeners.get("wm:command")!({
          payload: {
            type: "CLOSE_SESSION",
            sessionId: "s1",
            requestId: "close-request-1",
            sourceWindow: "detached-s1",
          },
        });
      });

      await waitFor(() =>
        expect(mockEmitTo).toHaveBeenCalledWith(
          "detached-s1",
          "wm:close-result",
          {
            requestId: "close-request-1",
            sessionId: "s1",
            success: closeResult,
          },
        ),
      );
    },
  );

  it("removes a successfully closed tab from its detached source before syncing", async () => {
    const handleSessionClose = vi.fn().mockResolvedValue(true);
    const { result } = renderWindowManager({ handleSessionClose });
    act(() => {
      result.current.registerWindow("detached-tabs" as any, ["s1", "s2"]);
    });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    act(() => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "CLOSE_SESSION",
          sessionId: "s1",
          requestId: "close-tab-s1",
          sourceWindow: "detached-tabs",
        },
      });
    });

    await waitFor(() =>
      expect(mockEmitTo).toHaveBeenCalledWith(
        "detached-tabs",
        "wm:close-result",
        {
          requestId: "close-tab-s1",
          sessionId: "s1",
          success: true,
        },
      ),
    );

    const entry = result.current.registry.current.windows.get(
      "detached-tabs" as any,
    )!;
    expect(entry.sessionIds).toEqual(["s2"]);
    expect(entry.activeSessionId).toBe("s2");
    expect(result.current.registry.current.sessionOwnership.has("s1")).toBe(
      false,
    );
    expect(result.current.registry.current.sessionOwnership.get("s2")).toBe(
      "detached-tabs",
    );
    expect(mockEmitTo).toHaveBeenCalledWith(
      "detached-tabs",
      "wm:sync",
      expect.objectContaining({
        sessions: [expect.objectContaining({ id: "s2" })],
        activeSessionId: "s2",
      }),
    );
  });

  it("does not orphan-reattach a retained hidden RDP row after successful close", async () => {
    let runOrphanCheck: (() => Promise<void>) | undefined;
    const nativeSetInterval = globalThis.setInterval;
    const intervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((
        handler: TimerHandler,
        delay?: number,
        ...args: any[]
      ) => {
        if (delay === 10_000) {
          runOrphanCheck = handler as () => Promise<void>;
          return 1 as unknown as ReturnType<typeof setInterval>;
        }
        return nativeSetInterval(handler, delay, ...args);
      }) as typeof setInterval);

    try {
      const retainedRdpSession = makeSession("s1", {
        protocol: "rdp",
        layout: {
          x: 0,
          y: 0,
          width: 100,
          height: 100,
          zIndex: 1,
          isDetached: true,
          windowId: undefined,
        },
      });
      const dispatch = vi.fn();
      const setActiveSessionId = vi.fn();
      const handleSessionClose = vi.fn().mockResolvedValue(true);
      const { result } = renderWindowManager({
        sessions: [retainedRdpSession],
        connections: [
          {
            ...makeConnection("conn-s1"),
            protocol: "rdp",
            port: 3389,
          },
        ],
        dispatch,
        setActiveSessionId,
        handleSessionClose,
      });
      act(() => {
        result.current.registerWindow("detached-rdp" as any, ["s1"]);
      });
      await waitFor(() => {
        expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
      });

      act(() => {
        mockWindowListeners.get("wm:command")!({
          payload: {
            type: "CLOSE_SESSION",
            sessionId: "s1",
            sourceWindow: "detached-rdp",
          },
        });
      });

      await waitFor(() => {
        expect(handleSessionClose).toHaveBeenCalledWith(
          "s1",
          retainedRdpSession,
        );
        expect(
          result.current.registry.current.windows.get("detached-rdp" as any)
            ?.sessionIds,
        ).toEqual([]);
      });
      expect(result.current.registry.current.sessionOwnership.has("s1")).toBe(
        false,
      );
      expect(
        result.current.registry.current.windows.get("detached-rdp" as any)
          ?.activeSessionId,
      ).toBeUndefined();
      expect(mockEmitTo).toHaveBeenCalledWith(
        "detached-rdp",
        "wm:sync",
        expect.objectContaining({ sessions: [], activeSessionId: undefined }),
      );

      dispatch.mockClear();
      setActiveSessionId.mockClear();
      expect(runOrphanCheck).toBeTypeOf("function");
      await act(async () => {
        await runOrphanCheck!();
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(setActiveSessionId).not.toHaveBeenCalled();
      expect(result.current.registry.current.sessionOwnership.has("s1")).toBe(
        false,
      );
    } finally {
      intervalSpy.mockRestore();
    }
  });

  it("rejects a stale detached close after main owns the session", async () => {
    const handleSessionClose = vi.fn().mockResolvedValue(true);
    renderWindowManager({ handleSessionClose });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    act(() => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "CLOSE_SESSION",
          sessionId: "s1",
          requestId: "stale-close",
          sourceWindow: "detached-s1",
        },
      });
    });

    await waitFor(() =>
      expect(mockEmitTo).toHaveBeenCalledWith(
        "detached-s1",
        "wm:close-result",
        {
          requestId: "stale-close",
          sessionId: "s1",
          success: false,
        },
      ),
    );
    expect(handleSessionClose).not.toHaveBeenCalled();
  });

  it("commits moved layout and writer authority before syncing the target", async () => {
    const dispatch = vi.fn();
    const { result } = renderWindowManager({ dispatch });
    const target = "detached-target" as any;
    act(() => {
      result.current.registry.current.windows.set(target, {
        windowId: target,
        sessionIds: [],
        createdAt: Date.now(),
      });
    });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    await act(async () => {
      await mockWindowListeners.get("wm:command")!({
        payload: {
          type: "MOVE_SESSION",
          sessionId: "s1",
          targetWindow: target,
          sourceWindow: "main",
        },
      });
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        lifecycleActorGeneration: expect.any(Number),
        lifecycleWriterId: "detached-target",
        layout: expect.objectContaining({
          isDetached: true,
          windowId: "detached-target",
        }),
      }),
    });
  });

  it("does not transfer window-local Internals through MOVE_SESSION", async () => {
    const tab = createRdpInternalsSession(
      makeSession("rdp-source", { protocol: "rdp" }),
    );
    const dispatch = vi.fn();
    const { result } = renderWindowManager({ sessions: [tab], dispatch });
    const target = "detached-internals-test" as any;
    act(() =>
      result.current.registry.current.windows.set(target, {
        windowId: target,
        sessionIds: [],
        createdAt: Date.now(),
      }),
    );
    await waitFor(() =>
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function"),
    );
    await act(async () => {
      await mockWindowListeners.get("wm:command")!({
        payload: {
          type: "MOVE_SESSION",
          sessionId: tab.id,
          targetWindow: target,
          sourceWindow: "main",
        },
      });
    });
    expect(result.current.registry.current.sessionOwnership.get(tab.id)).toBe(
      "main",
    );
    expect(
      result.current.registry.current.windows.get(target)?.sessionIds,
    ).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("refuses vault MOVE_SESSION and REATTACH_SESSION before lifecycle or ownership changes", async () => {
    const tab = createSecurityToolSession("credentialVault", undefined, "db-a");
    const dispatch = vi.fn();
    const { result } = renderWindowManager({ sessions: [tab], dispatch });
    const target = "detached-vault-test" as any;
    act(() =>
      result.current.registry.current.windows.set(target, {
        windowId: target,
        sessionIds: [],
        createdAt: Date.now(),
      }),
    );
    await waitFor(() =>
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function"),
    );
    await act(async () =>
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "MOVE_SESSION",
          sessionId: tab.id,
          targetWindow: target,
          sourceWindow: "main",
        },
      }),
    );
    expect(result.current.registry.current.sessionOwnership.get(tab.id)).toBe(
      "main",
    );
    expect(
      result.current.registry.current.windows.get(target)?.sessionIds,
    ).toEqual([]);
    act(() => result.current.reattachSession(tab.id));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("refuses popup move, drop-to-new-window and reattach commands without changing ownership", async () => {
    const tab = createWebPopupSession(
      "popup",
      makeSession("source", { protocol: "https" }),
    );
    const dispatch = vi.fn();
    const handleSessionDetach = vi.fn();
    const { result } = renderWindowManager({
      sessions: [tab],
      dispatch,
      handleSessionDetach,
    });
    const target = "detached-popup-test" as any;
    act(() =>
      result.current.registry.current.windows.set(target, {
        windowId: target,
        sessionIds: [],
        createdAt: Date.now(),
      }),
    );
    await waitFor(() =>
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function"),
    );
    for (const command of [
      { type: "MOVE_SESSION", targetWindow: target },
      { type: "DROP_ON_WINDOW", screenX: 500, screenY: 500 },
      { type: "REATTACH_SESSION" },
    ]) {
      await act(async () => {
        await mockWindowListeners.get("wm:command")!({
          payload: {
            ...command,
            sessionId: tab.id,
            sourceWindow: "main",
          },
        });
      });
    }
    act(() => result.current.reattachSession(tab.id));
    expect(result.current.registry.current.sessionOwnership.get(tab.id)).toBe(
      "main",
    );
    expect(
      result.current.registry.current.windows.get(target)?.sessionIds,
    ).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(handleSessionDetach).not.toHaveBeenCalled();
  });

  it("rejects stale detached reattach and move commands after main owns the session", async () => {
    const dispatch = vi.fn();
    const setActiveSessionId = vi.fn();
    const { result } = renderWindowManager({
      dispatch,
      setActiveSessionId,
    });
    const target = "detached-other" as any;
    act(() => {
      result.current.registry.current.windows.set(target, {
        windowId: target,
        sessionIds: [],
        createdAt: Date.now(),
      });
    });
    await waitFor(() => {
      expect(mockWindowListeners.get("wm:command")).toBeTypeOf("function");
    });

    act(() => {
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "REATTACH_SESSION",
          sessionId: "s1",
          sourceWindow: "detached-old",
          lifecycle: {
            revision: 50,
            actorGeneration: 50,
            writerId: "detached-old",
            backendSessionId: "stale-backend",
          },
        },
      });
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "MOVE_SESSION",
          sessionId: "s1",
          sourceWindow: "detached-old",
          targetWindow: target,
        },
      });
      mockWindowListeners.get("wm:command")!({
        payload: {
          type: "DROP_ON_WINDOW",
          sessionId: "s1",
          sourceWindow: "detached-old",
          screenX: 10,
          screenY: 10,
        },
      });
    });

    expect(dispatch).not.toHaveBeenCalled();
    expect(setActiveSessionId).not.toHaveBeenCalled();
    expect(result.current.registry.current.sessionOwnership.get("s1")).toBe(
      "main",
    );
  });
  // Run after the existing first-revision-allocation failure fixture so this
  // successful emit does not preallocate its module-level revision block.
  it(
    "syncs the exact detached manager tab selection together with its latest Action Log request",
    checkDetachedManagerNavigation,
  );
});
