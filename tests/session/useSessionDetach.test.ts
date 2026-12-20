import { describe, it, expect, beforeEach, vi, Mock } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useSessionDetach } from "../../src/hooks/session/useSessionDetach";
import {
  createRdpInternalsSession,
  createWebPopupSession,
  createSecurityToolSession,
} from "../../src/components/app/toolSession";
import { ToastContext } from "../../src/contexts/ToastContext";
import React from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  ConnectionSession,
  Connection,
} from "../../src/types/connection/connection";
import {
  reserveSessionLifecycleActorAttempt,
  resetSessionLifecycleAllocatorForTests,
} from "../../src/utils/session/sessionLifecycle";
import {
  nativeDisplayStore,
  setNativeDisplayTransportForTests,
} from "../../src/utils/session/nativeBrowserDisplay";
import {
  DETACH_REFUSED_EVENT,
  DETACH_REFUSED_IN_FLIGHT_MESSAGE,
  DETACH_REFUSED_NATIVE_BROWSER_MESSAGE,
} from "../../src/hooks/session/useSessionDetach";

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, f?: string) => f || k }),
}));

const terminalBufferListeners = new Set<(event: any) => void>();
const database = vi.hoisted(() => ({
  id: "database-session-fixture",
  locked: false,
}));
vi.mock("../../src/utils/connection/databaseManager", () => ({
  DatabaseManager: {
    getInstance: () => ({
      getCurrentDatabase: () => ({ id: database.id }),
      captureCurrentDatabaseDataTarget: () => ({
        databaseId: database.id,
        assertAccessible: () => {
          if (database.locked) throw new Error("Locked");
        },
      }),
    }),
  },
}));
let autoReplyTerminalBuffer = true;
const mockListen = vi.fn((eventName: string, handler: (event: any) => void) => {
  if (eventName === "terminal-buffer-response") {
    terminalBufferListeners.add(handler);
  }
  return Promise.resolve(() => terminalBufferListeners.delete(handler));
});
const mockEmit = vi.fn((eventName: string, payload: any) => {
  if (eventName === "request-terminal-buffer" && autoReplyTerminalBuffer) {
    queueMicrotask(() => {
      terminalBufferListeners.forEach((handler) =>
        handler({ payload: { sessionId: payload.sessionId, buffer: "" } }),
      );
    });
  }
  return Promise.resolve();
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: (eventName: string, handler: (event: any) => void) =>
    mockListen(eventName, handler),
  emit: (eventName: string, payload: any) => mockEmit(eventName, payload),
}));

const mockSetFocus = vi.fn().mockResolvedValue(undefined);
const mockOnce = vi.fn((_event, cb) => cb());
const mockWebviewCreate = vi.fn();

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class MockWebviewWindow {
    static getByLabel = vi.fn().mockResolvedValue(null);
    constructor(...args: any[]) {
      mockWebviewCreate(args[0], args[1]);
    }
    once = mockOnce;
    setFocus = mockSetFocus;
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  availableMonitors: vi.fn().mockResolvedValue([]),
  currentMonitor: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../src/components/windows/WindowsToolPanel.helpers", () => ({
  isWinmgmtProtocol: vi.fn().mockReturnValue(false),
}));

vi.mock("../../src/utils/core/id", () => ({
  generateId: vi.fn().mockReturnValue("new-id"),
}));

// ── Test data ──────────────────────────────────────────────────────

function makeSession(
  id: string,
  protocol: string = "ssh",
  overrides: Partial<ConnectionSession> = {},
): ConnectionSession {
  return {
    id,
    ownerDatabaseId: "database-session-fixture",
    connectionId: `conn-${id}`,
    protocol: protocol as any,
    name: `Session ${id}`,
    status: "connected",
    backendSessionId: `be-${id}`,
    hostname: `host-${id}`,
    startTime: new Date(),
    reconnectAttempts: 0,
    maxReconnectAttempts: 3,
    ...overrides,
  } as ConnectionSession;
}

function makeConnection(id: string, protocol: string = "ssh"): Connection {
  return {
    id,
    name: `Conn ${id}`,
    hostname: `host-${id}`,
    port: 22,
    protocol: protocol as any,
    isGroup: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as Connection;
}

const sessions = [makeSession("s1"), makeSession("s2", "rdp")];
const connections = [
  makeConnection("conn-s1"),
  makeConnection("conn-s2", "rdp"),
];

function renderDetach(overrides: Record<string, any> = {}) {
  const defaults = {
    sessions,
    connections,
    visibleSessions: sessions,
    activeSessionId: "s1",
    dispatch: vi.fn(),
    setActiveSessionId: vi.fn(),
    registerWindow: vi.fn(),
    reattachWindowSession: vi.fn(),
  };
  const opts = { ...defaults, ...overrides };
  const rendered = renderHook(() =>
    useSessionDetach(
      opts.sessions,
      opts.connections,
      opts.visibleSessions,
      opts.activeSessionId,
      opts.dispatch,
      opts.setActiveSessionId,
      opts.registerWindow,
      opts.reattachWindowSession,
    ),
  );
  return {
    ...rendered,
    dispatch: opts.dispatch,
    setActiveSessionId: opts.setActiveSessionId,
    registerWindow: opts.registerWindow,
    reattachWindowSession: opts.reattachWindowSession,
    updateProps: (next: Record<string, any>) => {
      Object.assign(opts, next);
      rendered.rerender();
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────

describe("useSessionDetach", () => {
  beforeEach(() => {
    database.id = "database-session-fixture";
    database.locked = false;
    resetSessionLifecycleAllocatorForTests();
    vi.clearAllMocks();
    terminalBufferListeners.clear();
    autoReplyTerminalBuffer = true;
    localStorage.clear();
    (invoke as Mock).mockResolvedValue(undefined);
    // Set up Tauri flag
    (window as any).__TAURI__ = true;
  });

  it("returns handleSessionDetach and handleReattachRdpSession", () => {
    const { result } = renderDetach();
    expect(result.current.handleSessionDetach).toBeTypeOf("function");
    expect(result.current.handleReattachRdpSession).toBeTypeOf("function");
  });

  it("does nothing when session ID is not found", async () => {
    const { result, dispatch } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("nonexistent");
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("refuses window-local Internals before any native handoff or window registration", async () => {
    const tab = createRdpInternalsSession(makeSession("rdp-source", "rdp"));
    const { result, dispatch, registerWindow } = renderDetach({
      sessions: [tab],
    });
    await act(async () => {
      await result.current.handleSessionDetach(tab.id);
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(registerWindow).not.toHaveBeenCalled();
    expect(localStorage.getItem(`detached-session-${tab.id}`)).toBeNull();
  });
  it("refuses direct popup detach before native calls, window creation or persistence", async () => {
    const tab = createWebPopupSession("popup", makeSession("source", "https"));
    const { result, dispatch, registerWindow } = renderDetach({
      sessions: [tab],
    });
    await act(async () => result.current.handleSessionDetach(tab.id));
    expect(invoke).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(registerWindow).not.toHaveBeenCalled();
    expect(mockWebviewCreate).not.toHaveBeenCalled();
    expect(localStorage.getItem(`detached-session-${tab.id}`)).toBeNull();
  });
  it("keeps a real-origin browser page in its window when native cannot display it elsewhere: no hand-off, unmount or new window", async () => {
    setNativeDisplayTransportForTests({
      capability: async () => false,
      move: vi.fn(),
      claim: vi.fn(),
      release: vi.fn(),
    });
    nativeDisplayStore.reset();
    const refusal = vi.fn();
    window.addEventListener(DETACH_REFUSED_EVENT, refusal);
    try {
      for (const protocol of ["http", "https"]) {
        const tab = makeSession(`web-${protocol}`, protocol);
        const { result, dispatch, registerWindow } = renderDetach({
          sessions: [tab],
        });
        await act(async () => result.current.handleSessionDetach(tab.id));
        expect(invoke).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        expect(registerWindow).not.toHaveBeenCalled();
        expect(mockWebviewCreate).not.toHaveBeenCalled();
        expect(nativeDisplayStore.get(tab.id)).toBeUndefined();
        expect(localStorage.getItem(`detached-session-${tab.id}`)).toBeNull();
      }
      expect(refusal).toHaveBeenCalledTimes(2);
      expect((refusal.mock.calls[0][0] as CustomEvent).detail.reason).toBe(
        DETACH_REFUSED_NATIVE_BROWSER_MESSAGE,
      );
    } finally {
      window.removeEventListener(DETACH_REFUSED_EVENT, refusal);
    }
  });
  describe("display-only native browser detach", () => {
    const supported = () =>
      setNativeDisplayTransportForTests({
        capability: async () => true,
        move: vi.fn(),
        claim: vi.fn(),
        release: vi.fn(),
      });
    beforeEach(() => nativeDisplayStore.reset());

    it("registers the display request, opens the window and never creates, navigates or closes the page", async () => {
      supported();
      const tab = makeSession("web1", "https");
      const { result, dispatch, registerWindow } = renderDetach({
        sessions: [tab],
        visibleSessions: [tab],
        activeSessionId: "web1",
      });
      await act(async () => result.current.handleSessionDetach(tab.id));
      expect(nativeDisplayStore.get("web1")).toEqual({
        phase: "requested",
        target: "detached-web1",
        slot: null,
      });
      expect(registerWindow).toHaveBeenCalledWith("detached-web1", ["web1"]);
      expect(mockWebviewCreate).toHaveBeenCalledWith(
        "detached-web1",
        expect.objectContaining({ url: "/detached?sessionId=web1" }),
      );
      // No native browser command from the detach path: the page keeps its
      // instance; only the capability probe ran.
      expect(
        (invoke as Mock).mock.calls.filter(([name]) =>
          String(name).startsWith("origin_browser_"),
        ),
      ).toEqual([]);
      const update = dispatch.mock.calls
        .map(([action]) => action)
        .find((action) => action.type === "UPDATE_SESSION");
      expect(update.payload.layout).toEqual(
        expect.objectContaining({
          isDetached: true,
          windowId: "detached-web1",
        }),
      );
      // Authority never moves to the detached window.
      expect(update.payload.lifecycleWriterId).toBeUndefined();
    });

    it("needs an attached page: a connecting tab keeps the refusal", async () => {
      supported();
      const tab = makeSession("web2", "https", { status: "connecting" });
      const { result, dispatch } = renderDetach({
        sessions: [tab],
        visibleSessions: [tab],
      });
      await act(async () => result.current.handleSessionDetach(tab.id));
      expect(dispatch).not.toHaveBeenCalled();
      expect(mockWebviewCreate).not.toHaveBeenCalled();
      expect(nativeDisplayStore.get("web2")).toBeUndefined();
    });

    it("window creation failure keeps the main viewer, restores the tab and shows a popup notice", async () => {
      supported();
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      (WebviewWindow.getByLabel as Mock).mockRejectedValueOnce(
        new Error("no window"),
      );
      const toast = { warning: vi.fn() } as any;
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(
          ToastContext.Provider,
          { value: { toast } as any },
          children,
        );
      const tab = makeSession("web3", "https");
      const dispatch = vi.fn();
      const { result } = renderHook(
        () =>
          useSessionDetach(
            [tab],
            connections,
            [tab],
            "web3",
            dispatch,
            vi.fn(),
            vi.fn(),
            vi.fn(),
          ),
        { wrapper },
      );
      await act(async () => result.current.handleSessionDetach(tab.id));
      expect(nativeDisplayStore.get("web3")).toBeUndefined();
      const layouts = dispatch.mock.calls
        .map(([action]) => action)
        .filter((action) => action.type === "UPDATE_SESSION")
        .map((action) => action.payload.layout);
      expect(layouts[layouts.length - 1]).toEqual(
        expect.objectContaining({ isDetached: false }),
      );
      expect(toast.warning).toHaveBeenCalledOnce();
      expect(localStorage.getItem("detached-session-web3")).toBeNull();
    });
  });
  it("keeps the private vault in main with actionable guidance before unmount or handoff", async () => {
    const tab = createSecurityToolSession("credentialVault", undefined, "db-a");
    const refusal = vi.fn();
    window.addEventListener(DETACH_REFUSED_EVENT, refusal);
    try {
      const { result, dispatch, registerWindow } = renderDetach({
        sessions: [tab],
      });
      await act(async () => result.current.handleSessionDetach(tab.id));
      expect(invoke).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(registerWindow).not.toHaveBeenCalled();
      expect(refusal).toHaveBeenCalledOnce();
      expect((refusal.mock.calls[0][0] as CustomEvent).detail.reason).toContain(
        "main application toolbar",
      );
    } finally {
      window.removeEventListener(DETACH_REFUSED_EVENT, refusal);
    }
  });

  it("persists only bounded opaque detached-session metadata", async () => {
    const { result } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    const stored = localStorage.getItem("detached-session-s1");
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored!);
    expect(parsed).toEqual(
      expect.objectContaining({
        version: 2,
        sessionId: "s1",
        connectionId: "conn-s1",
        ownerWindowId: "detached-s1",
        layout: expect.objectContaining({
          isDetached: true,
          windowId: "detached-s1",
        }),
        savedAt: expect.any(Number),
      }),
    );
    expect(parsed).not.toHaveProperty("session");
    expect(parsed).not.toHaveProperty("connection");
    expect(parsed).not.toHaveProperty("terminalBuffer");
  });

  it("dispatches UPDATE_SESSION with isDetached=true and windowId", async () => {
    const { result, dispatch } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          id: "s1",
          layout: expect.objectContaining({
            isDetached: true,
            windowId: "detached-s1",
          }),
        }),
      }),
    );
  });

  it("switches active session to next visible session on detach", async () => {
    const { result, setActiveSessionId } = renderDetach({
      activeSessionId: "s1",
    });
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    expect(setActiveSessionId).toHaveBeenCalledWith("s2");
  });

  it("does not switch active session when detaching a non-active session", async () => {
    const { result, setActiveSessionId } = renderDetach({
      activeSessionId: "s2",
    });
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    expect(setActiveSessionId).not.toHaveBeenCalled();
  });

  it("calls invoke(detach_rdp_session) for RDP sessions before opening window", async () => {
    const { result } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s2");
    });
    expect(invoke).toHaveBeenCalledWith("detach_rdp_session", {
      sessionId: "be-s2",
    });
  });

  it("detaches a replacement RDP backend that appears while the old detach is in flight", async () => {
    let finishOldDetach!: () => void;
    const oldDetach = new Promise<void>((resolve) => {
      finishOldDetach = resolve;
    });
    (invoke as Mock).mockImplementation((command: string, args: any) => {
      if (command === "detach_rdp_session" && args.sessionId === "be-old") {
        return oldDetach;
      }
      return Promise.resolve();
    });
    const original = makeSession("race-rdp", "rdp", {
      backendSessionId: "be-old",
    });
    const replacement = {
      ...original,
      backendSessionId: "be-new",
      shellId: "replacement-viewer",
    };
    const rendered = renderDetach({
      sessions: [original],
      connections: [makeConnection("conn-race-rdp", "rdp")],
      visibleSessions: [original],
      activeSessionId: "race-rdp",
    });

    let detachPromise!: Promise<void>;
    act(() => {
      detachPromise = rendered.result.current.handleSessionDetach("race-rdp");
    });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("detach_rdp_session", {
        sessionId: "be-old",
      });
    });

    act(() => {
      rendered.updateProps({
        sessions: [replacement],
        visibleSessions: [replacement],
      });
      finishOldDetach();
    });
    await act(async () => detachPromise);

    expect(invoke).toHaveBeenCalledWith("detach_rdp_session", {
      sessionId: "be-new",
    });
    expect(
      JSON.parse(localStorage.getItem("detached-session-race-rdp")!)
        .backendSessionId,
    ).toBe("be-new");
    expect(rendered.dispatch).toHaveBeenLastCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        backendSessionId: "be-new",
        shellId: "replacement-viewer",
      }),
    });
    const replacementDetachOrder = (invoke as Mock).mock.invocationCallOrder[
      (invoke as Mock).mock.calls.findIndex(
        ([command, args]) =>
          command === "detach_rdp_session" && args.sessionId === "be-new",
      )
    ];
    expect(replacementDetachOrder).toBeLessThan(
      mockWebviewCreate.mock.invocationCallOrder[0],
    );
  });

  it("awaits the latest WinRM backend handoff before persisting or opening", async () => {
    const opening = makeSession("ps-race", "winrm", {
      backendSessionId: undefined,
      status: "connecting",
      // The poll gate only applies to a non-abandoned session: a bare
      // "connecting" row with no actor attempt now detaches directly, so this
      // fixture carries an active VPN binding (route up = live transport).
      vpnLeaseBindings: [
        {
          ownerId: "owner-poll",
          backendSessionId: "be-poll",
          protocol: "winrm",
          status: "active",
        },
      ] as any,
    });
    const opened = {
      ...opening,
      backendSessionId: "ps-backend-new",
      status: "connected" as const,
      lastActivity: new Date("2026-07-19T10:00:00.000Z"),
    };
    const rendered = renderDetach({
      sessions: [opening],
      connections: [makeConnection("conn-ps-race", "winrm")],
      visibleSessions: [opening],
      activeSessionId: "ps-race",
    });

    let detachPromise!: Promise<void>;
    act(() => {
      detachPromise = rendered.result.current.handleSessionDetach("ps-race");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    act(() => {
      rendered.updateProps({ sessions: [opened], visibleSessions: [opened] });
    });
    await act(async () => detachPromise);

    expect(invoke).toHaveBeenCalledWith("detach_powershell_session", {
      sessionId: "ps-backend-new",
    });
    const stored = JSON.parse(
      localStorage.getItem("detached-session-ps-race")!,
    );
    expect(stored.backendSessionId).toBe("ps-backend-new");
    expect(stored).not.toHaveProperty("session");
    expect(stored).not.toHaveProperty("terminalBuffer");
    expect(rendered.dispatch).toHaveBeenLastCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        backendSessionId: "ps-backend-new",
        status: "connected",
      }),
    });
    const powershellDetach = (invoke as Mock).mock.invocationCallOrder[
      (invoke as Mock).mock.calls.findIndex(
        ([command]) => command === "detach_powershell_session",
      )
    ];
    expect(powershellDetach).toBeLessThan(
      mockWebviewCreate.mock.invocationCallOrder[0],
    );
  });

  it("does not call detach_rdp_session for SSH sessions", async () => {
    const { result } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "detach_rdp_session",
      expect.anything(),
    );
  });

  it("does not copy terminal buffers into detached persistence", async () => {
    const { result } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    expect(mockEmit).not.toHaveBeenCalledWith(
      "request-terminal-buffer",
      expect.anything(),
    );
    const stored = JSON.parse(localStorage.getItem("detached-session-s1")!);
    expect(stored).not.toHaveProperty("terminalBuffer");
    expect(stored).not.toHaveProperty("session");
  });

  it("does not emit request-terminal-buffer for RDP sessions", async () => {
    const { result } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s2");
    });
    expect(mockEmit).not.toHaveBeenCalledWith(
      "request-terminal-buffer",
      expect.anything(),
    );
  });

  it("detaches Raw Socket before transfer and relies on backend replay", async () => {
    const raw = makeSession("raw1", "raw");
    const preserveSignal = vi.fn();
    window.addEventListener("sorng:session-will-detach", preserveSignal);
    const { result } = renderDetach({
      sessions: [raw],
      connections: [makeConnection("conn-raw1", "raw")],
      visibleSessions: [raw],
      activeSessionId: "raw1",
    });

    await act(async () => result.current.handleSessionDetach("raw1"));

    expect(invoke).toHaveBeenCalledWith("detach_raw_socket", {
      sessionId: "be-raw1",
    });
    expect(mockEmit).not.toHaveBeenCalledWith(
      "request-terminal-buffer",
      expect.anything(),
    );
    expect(preserveSignal).toHaveBeenCalledOnce();
    window.removeEventListener("sorng:session-will-detach", preserveSignal);
  });

  it("preserves RLogin for snapshot reattach without requesting a fake terminal buffer", async () => {
    const rlogin = makeSession("rlogin1", "rlogin");
    const { result } = renderDetach({
      sessions: [rlogin],
      connections: [makeConnection("conn-rlogin1", "rlogin")],
      visibleSessions: [rlogin],
      activeSessionId: "rlogin1",
    });

    await act(async () => result.current.handleSessionDetach("rlogin1"));

    expect(mockEmit).not.toHaveBeenCalledWith(
      "request-terminal-buffer",
      expect.anything(),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "disconnect_rlogin",
      expect.anything(),
    );
  });

  it("returns a tab to main when the webview fails asynchronously", async () => {
    mockOnce.mockImplementationOnce(() => undefined);
    const { result, dispatch } = renderDetach();
    await act(async () => result.current.handleSessionDetach("s1"));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          id: "s1",
          layout: expect.objectContaining({
            isDetached: false,
            windowId: undefined,
          }),
        }),
      }),
    );
    expect(localStorage.getItem("detached-session-s1")).toBeNull();
  });

  it("calls registerWindow when creating a new Tauri window", async () => {
    const { result, registerWindow } = renderDetach();
    await act(async () => {
      await result.current.handleSessionDetach("s1");
    });
    expect(registerWindow).toHaveBeenCalledWith("detached-s1", ["s1"]);
    expect(mockWebviewCreate).toHaveBeenCalledWith(
      "detached-s1",
      expect.objectContaining({ generalAutofillEnabled: false }),
    );
  });

  it("reattachRdpSession activates existing session by backendSessionId", () => {
    const rdpSession = makeSession("rdp1", "rdp", {
      backendSessionId: "be-rdp1",
      status: "connected",
      vpnLeaseOwnerId: "owner-current",
      vpnLeaseOwnerIds: ["owner-old", "owner-current"],
      vpnLeaseBindings: [
        {
          ownerId: "owner-current",
          backendSessionId: "be-rdp1",
          protocol: "rdp",
          status: "active",
        },
      ],
      lifecycleActorGeneration: 4,
      lifecycleWriterId: "detached-rdp1",
      lifecycleRevision: 9,
      layout: {
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        zIndex: 1,
        isDetached: true,
      },
    });
    const { result, dispatch, setActiveSessionId } = renderDetach({
      sessions: [rdpSession],
    });
    act(() => {
      result.current.handleReattachRdpSession("be-rdp1");
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        id: "rdp1",
        ownerDatabaseId: "database-session-fixture",
        reattachOnly: true,
        vpnLeaseOwnerId: "owner-current",
        vpnLeaseOwnerIds: ["owner-old", "owner-current"],
        vpnLeaseBindings: [
          {
            ownerId: "owner-current",
            backendSessionId: "be-rdp1",
            protocol: "rdp",
            status: "active",
          },
        ],
        lifecycleActorGeneration: 5,
        lifecycleWriterId: "main",
        lifecycleRevision: 10,
        layout: expect.objectContaining({
          isDetached: false,
          windowId: undefined,
        }),
      }),
    });
    expect(setActiveSessionId).toHaveBeenCalledWith("rdp1");
  });

  it("refuses an orphan actor instead of guessing a new session from a connection ID", () => {
    const { result, dispatch, setActiveSessionId } = renderDetach({
      sessions: [],
    });
    act(() => {
      result.current.handleReattachRdpSession("be-new", "conn-s2");
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(setActiveSessionId).not.toHaveBeenCalled();
  });

  it.each(["ssh", "rdp"])(
    "reattaches a %s window through one exact authoritative handoff",
    (protocol) => {
      const original = makeSession("window", protocol, {
        layout: {
          x: 0,
          y: 0,
          width: 100,
          height: 100,
          zIndex: 1,
          isDetached: true,
          windowId: "detached-window",
        },
      });
      const view = renderDetach({ sessions: [original] });
      act(() =>
        view.result.current.handleReattachRdpSession(
          original.backendSessionId!,
          original.connectionId,
        ),
      );
      expect(view.reattachWindowSession).toHaveBeenCalledExactlyOnceWith(
        "window",
      );
      expect(view.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(["wrong database", "locked", "unknown owner", "wrong actor"])(
    "refuses reattachment with %s without creating or changing a session",
    (reason) => {
      const original = makeSession("retained", "ssh");
      if (reason === "unknown owner") delete original.ownerDatabaseId;
      const view = renderDetach({ sessions: [original] });
      if (reason === "wrong database") database.id = "other-database";
      if (reason === "locked") database.locked = true;
      act(() =>
        view.result.current.handleReattachRdpSession(
          reason === "wrong actor" ? "other-actor" : original.backendSessionId!,
          original.connectionId,
        ),
      );
      expect(view.dispatch).not.toHaveBeenCalled();
      expect(view.reattachWindowSession).not.toHaveBeenCalled();
      expect(view.setActiveSessionId).not.toHaveBeenCalled();
    },
  );

  it("preserves an explicit zero retry-attempt override when reattaching RDP", () => {
    const zeroRetryConnection = {
      ...makeConnection("conn-zero", "rdp"),
      retryAttempts: 0,
    };
    const { result, dispatch } = renderDetach({
      sessions: [
        makeSession("zero", "rdp", {
          backendSessionId: "be-zero",
          connectionId: "conn-zero",
          maxReconnectAttempts: 0,
        }),
      ],
      connections: [zeroRetryConnection],
    });

    act(() => {
      result.current.handleReattachRdpSession("be-zero", "conn-zero");
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: expect.objectContaining({
        maxReconnectAttempts: 0,
        reattachOnly: true,
        ownerDatabaseId: "database-session-fixture",
      }),
    });
  });

  it.each([
    { protocol: "rdp", command: "detach_rdp_session" },
    { protocol: "raw", command: "detach_raw_socket" },
    { protocol: "winrm", command: "detach_powershell_session" },
  ])(
    "fails closed without persisting or opening when $command fails",
    async ({ protocol, command }) => {
      const failing = makeSession("handoff-failure", protocol);
      const preserveSignal = vi.fn();
      window.addEventListener("sorng:session-will-detach", preserveSignal);
      (invoke as Mock).mockImplementation((invokedCommand: string) =>
        invokedCommand === command
          ? Promise.reject(new Error("backend error"))
          : Promise.resolve(undefined),
      );
      const rendered = renderDetach({
        sessions: [failing],
        connections: [makeConnection("conn-handoff-failure", protocol)],
        visibleSessions: [failing],
        activeSessionId: failing.id,
      });

      await act(async () => {
        await rendered.result.current.handleSessionDetach(failing.id);
      });

      expect(invoke).toHaveBeenCalledWith(
        command,
        expect.objectContaining(
          protocol === "rdp"
            ? { sessionId: failing.backendSessionId }
            : { sessionId: failing.backendSessionId },
        ),
      );
      expect(localStorage.getItem(`detached-session-${failing.id}`)).toBeNull();
      expect(rendered.dispatch).not.toHaveBeenCalled();
      expect(rendered.setActiveSessionId).not.toHaveBeenCalled();
      expect(rendered.registerWindow).not.toHaveBeenCalled();
      expect(mockWebviewCreate).not.toHaveBeenCalled();
      expect(preserveSignal).not.toHaveBeenCalled();
      window.removeEventListener("sorng:session-will-detach", preserveSignal);
    },
  );

  it("waits for a connecting WinRM actor and detaches it before opening", async () => {
    const opening = makeSession("winrm-delayed", "winrm", {
      backendSessionId: undefined,
      status: "connecting",
      // The poll gate only applies to a non-abandoned session: a bare
      // "connecting" row with no actor attempt now detaches directly, so this
      // fixture carries an active VPN binding (route up = live transport).
      vpnLeaseBindings: [
        {
          ownerId: "owner-poll",
          backendSessionId: "be-poll",
          protocol: "winrm",
          status: "active",
        },
      ] as any,
    });
    const opened = {
      ...opening,
      backendSessionId: "powershell-delayed-actor",
      status: "connected" as const,
    };
    const rendered = renderDetach({
      sessions: [opening],
      connections: [makeConnection("conn-winrm-delayed", "winrm")],
      visibleSessions: [opening],
      activeSessionId: opening.id,
    });

    let detachPromise!: Promise<void>;
    act(() => {
      detachPromise = rendered.result.current.handleSessionDetach(opening.id);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    act(() => {
      rendered.updateProps({ sessions: [opened], visibleSessions: [opened] });
    });
    await act(async () => detachPromise);

    expect(invoke).toHaveBeenCalledWith("detach_powershell_session", {
      sessionId: "powershell-delayed-actor",
    });
    expect(mockWebviewCreate).toHaveBeenCalledOnce();
    expect(
      JSON.parse(localStorage.getItem("detached-session-winrm-delayed")!)
        .backendSessionId,
    ).toBe("powershell-delayed-actor");
  });

  it("aborts a still-connecting WinRM detach when no actor becomes available", async () => {
    const opening = makeSession("winrm-unresolved", "winrm", {
      backendSessionId: undefined,
      status: "connecting",
      // The poll gate only applies to a non-abandoned session: a bare
      // "connecting" row with no actor attempt now detaches directly, so this
      // fixture carries an active VPN binding (route up = live transport).
      vpnLeaseBindings: [
        {
          ownerId: "owner-poll",
          backendSessionId: "be-poll",
          protocol: "winrm",
          status: "active",
        },
      ] as any,
    });
    const { result, dispatch, registerWindow } = renderDetach({
      sessions: [opening],
      connections: [makeConnection("conn-winrm-unresolved", "winrm")],
      visibleSessions: [opening],
      activeSessionId: opening.id,
    });
    await act(async () => {
      await result.current.handleSessionDetach(opening.id);
    });

    expect(invoke).not.toHaveBeenCalledWith(
      "detach_powershell_session",
      expect.anything(),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(registerWindow).not.toHaveBeenCalled();
    expect(mockWebviewCreate).not.toHaveBeenCalled();
    expect(
      localStorage.getItem("detached-session-winrm-unresolved"),
    ).toBeNull();
  });

  it("sets disconnected existing RDP session to connecting on reattach", () => {
    const rdpSession = makeSession("rdp1", "rdp", {
      backendSessionId: "be-rdp1",
      status: "disconnected",
    });
    const { result, dispatch } = renderDetach({ sessions: [rdpSession] });
    act(() => {
      result.current.handleReattachRdpSession("be-rdp1");
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({ id: "rdp1", status: "connecting" }),
      }),
    );
  });

  describe("sessions with no live transport (t63 RC5)", () => {
    const expectDetached = (
      rendered: ReturnType<typeof renderDetach>,
      id: string,
    ) => {
      expect(rendered.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "UPDATE_SESSION",
          payload: expect.objectContaining({
            id,
            layout: expect.objectContaining({
              isDetached: true,
              windowId: `detached-${id}`,
            }),
          }),
        }),
      );
      expect(rendered.registerWindow).toHaveBeenCalledWith(`detached-${id}`, [
        id,
      ]);
      expect(mockWebviewCreate).toHaveBeenCalledOnce();
      expect(localStorage.getItem(`detached-session-${id}`)).not.toBeNull();
    };

    it("detaches an errored SSH session without any native handoff", async () => {
      const failed = makeSession("ssh-error", "ssh", {
        status: "error",
        backendSessionId: undefined,
      });
      const preserveSignal = vi.fn();
      window.addEventListener("sorng:session-will-detach", preserveSignal);
      const rendered = renderDetach({
        sessions: [failed],
        connections: [makeConnection("conn-ssh-error")],
        visibleSessions: [failed],
        activeSessionId: failed.id,
      });
      await act(async () =>
        rendered.result.current.handleSessionDetach(failed.id),
      );

      expectDetached(rendered, failed.id);
      expect(invoke).not.toHaveBeenCalled();
      expect(preserveSignal).toHaveBeenCalledOnce();
      window.removeEventListener("sorng:session-will-detach", preserveSignal);
    });

    it("detaches a hung connecting SSH session with no in-flight actor attempt", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const hung = makeSession("ssh-hung", "ssh", {
        status: "connecting",
        backendSessionId: undefined,
      });
      const rendered = renderDetach({
        sessions: [hung],
        connections: [makeConnection("conn-ssh-hung")],
        visibleSessions: [hung],
        activeSessionId: hung.id,
      });
      await act(async () =>
        rendered.result.current.handleSessionDetach(hung.id),
      );

      expectDetached(rendered, hung.id);
      expect(invoke).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("[detach] aborted"),
      );
      warn.mockRestore();
    });

    it("detaches a connecting RDP session immediately without the actor poll", async () => {
      const connectingRdp = makeSession("rdp-connecting", "rdp", {
        status: "connecting",
        backendSessionId: undefined,
      });
      const rendered = renderDetach({
        sessions: [connectingRdp],
        connections: [makeConnection("conn-rdp-connecting", "rdp")],
        visibleSessions: [connectingRdp],
        activeSessionId: connectingRdp.id,
      });
      const started = Date.now();
      await act(async () =>
        rendered.result.current.handleSessionDetach(connectingRdp.id),
      );

      expect(Date.now() - started).toBeLessThan(400);
      expectDetached(rendered, connectingRdp.id);
      expect(invoke).not.toHaveBeenCalledWith(
        "detach_rdp_session",
        expect.anything(),
      );
    });

    it("detaches an errored RDP session that still carries a backend id without detach_rdp_session", async () => {
      const failedRdp = makeSession("rdp-error", "rdp", {
        status: "error",
        backendSessionId: "be-rdp-error",
      });
      const rendered = renderDetach({
        sessions: [failedRdp],
        connections: [makeConnection("conn-rdp-error", "rdp")],
        visibleSessions: [failedRdp],
        activeSessionId: failedRdp.id,
      });
      await act(async () =>
        rendered.result.current.handleSessionDetach(failedRdp.id),
      );

      expectDetached(rendered, failedRdp.id);
      expect(invoke).not.toHaveBeenCalledWith(
        "detach_rdp_session",
        expect.anything(),
      );
      expect(
        JSON.parse(localStorage.getItem("detached-session-rdp-error")!)
          .backendSessionId,
      ).toBe("be-rdp-error");
    });

    it("still refuses a connecting SSH session with a live actor attempt and tells the user why", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const refused = vi.fn();
      window.addEventListener(DETACH_REFUSED_EVENT, refused);
      const inFlight = makeSession("ssh-inflight", "ssh", {
        status: "connecting",
        backendSessionId: undefined,
      });
      reserveSessionLifecycleActorAttempt(inFlight);
      const rendered = renderDetach({
        sessions: [inFlight],
        connections: [makeConnection("conn-ssh-inflight")],
        visibleSessions: [inFlight],
        activeSessionId: inFlight.id,
      });
      await act(async () =>
        rendered.result.current.handleSessionDetach(inFlight.id),
      );

      expect(rendered.dispatch).not.toHaveBeenCalled();
      expect(rendered.registerWindow).not.toHaveBeenCalled();
      expect(mockWebviewCreate).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("[detach] aborted"),
      );
      expect(refused).toHaveBeenCalledOnce();
      expect((refused.mock.calls[0][0] as CustomEvent).detail).toEqual({
        sessionId: inFlight.id,
        reason: DETACH_REFUSED_IN_FLIGHT_MESSAGE,
      });
      window.removeEventListener(DETACH_REFUSED_EVENT, refused);
      warn.mockRestore();
    });

    it("surfaces a refusal as a warning toast when mounted under a ToastProvider", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const refused = vi.fn();
      window.addEventListener(DETACH_REFUSED_EVENT, refused);
      const toast = {
        success: vi.fn(),
        error: vi.fn(),
        warning: vi.fn(),
        info: vi.fn(),
        loading: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      };
      const inFlight = makeSession("ssh-toast", "ssh", {
        status: "connecting",
        backendSessionId: undefined,
      });
      reserveSessionLifecycleActorAttempt(inFlight);
      const dispatch = vi.fn();
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(
          ToastContext.Provider,
          { value: { toast, removeAll: vi.fn() } },
          children,
        );
      const { result } = renderHook(
        () =>
          useSessionDetach(
            [inFlight],
            [makeConnection("conn-ssh-toast")],
            [inFlight],
            inFlight.id,
            dispatch,
            vi.fn(),
            vi.fn(),
          ),
        { wrapper },
      );
      await act(async () => result.current.handleSessionDetach(inFlight.id));

      expect(toast.warning).toHaveBeenCalledWith(
        DETACH_REFUSED_IN_FLIGHT_MESSAGE,
      );
      expect(refused).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      window.removeEventListener(DETACH_REFUSED_EVENT, refused);
      warn.mockRestore();
    });

    it("keeps the fail-closed rule for a connecting session with an active VPN binding", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const routed = makeSession("ssh-vpn-routed", "ssh", {
        status: "connecting",
        backendSessionId: undefined,
        vpnLeaseBindings: [
          {
            ownerId: "owner-1",
            backendSessionId: "be-x",
            protocol: "ssh",
            status: "active",
          },
        ] as any,
      });
      const rendered = renderDetach({
        sessions: [routed],
        connections: [makeConnection("conn-ssh-vpn-routed")],
        visibleSessions: [routed],
        activeSessionId: routed.id,
      });
      await act(async () =>
        rendered.result.current.handleSessionDetach(routed.id),
      );

      expect(rendered.dispatch).not.toHaveBeenCalled();
      expect(mockWebviewCreate).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("[detach] aborted"),
      );
      warn.mockRestore();
    });
  });
});
