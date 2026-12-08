import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useSyncExternalStore } from "react";
import { SessionRenderActivityContext } from "../../src/contexts/SessionRenderActivityContext";
import RDPClient from "../../src/components/rdp/RDPClient";
import {
  ConnectionSession,
  MAX_SESSION_VPN_LEASE_BINDINGS,
} from "../../src/types/connection/connection";
import { ConnectionProvider } from "../../src/contexts/ConnectionContext";
import { ToastProvider } from "../../src/contexts/ToastContext";
import { SessionRenderActivityProvider } from "../../src/components/session/SessionRenderActivity";
import {
  getStoredIdentity,
  type TrustIdentity,
  type TrustRecord,
  type TrustRecordType,
  type TrustVerifyResult,
} from "../../src/utils/auth/trustStore";
import {
  DEAD_VIEWER_SETTLE_MS,
  useRDPClient,
} from "../../src/hooks/rdp/useRDPClient";
import { DatabaseManager } from "../../src/utils/connection/databaseManager";
import { useConnections } from "../../src/contexts/useConnections";
import { RDPInternalsTab } from "../../src/components/rdp/RDPInternalsTab";
import { RDP_INTERNALS_PROTOCOL } from "../../src/components/app/toolSession";
import {
  advanceSessionLifecycleAuthority,
  hasSessionLifecycleActorAttempt,
  mergeLocalSessionUpdate,
  resetSessionLifecycleAllocatorForTests,
} from "../../src/utils/session/sessionLifecycle";
import {
  readForcedSessionCleanupLedger,
  recordForcedSessionCleanupEvidence,
} from "../../src/utils/session/forcedSessionCleanupLedger";

// Mock Tauri invoke + Channel
const tauriCoreMocks = vi.hoisted(() => ({
  channels: [] as Array<{
    onmessage: ((data: unknown) => void) | null;
  }>,
}));
const vaultAttempt = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../../src/hooks/security/useRuntimeCredentialVault", () => ({
  useRuntimeCredentialVault: () => vaultAttempt.resolve,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  SERIALIZE_TO_IPC_FN: "__TAURI_TO_IPC_KEY__",
  Channel: class {
    id = 0;
    onmessage: ((data: unknown) => void) | null = null;
    constructor(handler?: (data: unknown) => void) {
      if (handler) this.onmessage = handler;
      tauriCoreMocks.channels.push(this);
    }
    toJSON() {
      return `__CHANNEL__:${this.id}`;
    }
  },
}));

const rdpBinaryIpcPreflightMocks = vi.hoisted(() => ({
  assert: vi.fn(async () => undefined),
}));

vi.mock("../../src/utils/rdp/rdpBinaryIpcPreflight", () => ({
  assertRdpBinaryIpcPreflight: rdpBinaryIpcPreflightMocks.assert,
}));

// Mock Tauri event API
const mockListeners: Record<string, (event: { payload: unknown }) => void> = {};
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    (eventName: string, handler: (event: { payload: unknown }) => void) => {
      mockListeners[eventName] = handler;
      return Promise.resolve(() => {
        delete mockListeners[eventName];
      });
    },
  ),
}));

const trustStoreMocks = vi.hoisted(() => ({
  records: new Map<
    string,
    import("../../src/utils/auth/trustStore").TrustRecord
  >(),
}));

vi.mock("../../src/utils/auth/trustStore", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/auth/trustStore")>();
  const key = (
    host: string,
    port: number,
    type: TrustRecordType,
    connectionId?: string,
  ) => `${connectionId ?? ""}\0${type}\0${host}\0${port}`;

  return {
    ...actual,
    getStoredIdentity: vi.fn(
      (
        host: string,
        port: number,
        type: TrustRecordType,
        connectionId?: string,
      ): TrustRecord | undefined =>
        trustStoreMocks.records.get(key(host, port, type, connectionId)),
    ),
    verifyIdentity: vi.fn(
      async (
        host: string,
        port: number,
        type: TrustRecordType,
        received: TrustIdentity,
        connectionId?: string,
      ): Promise<TrustVerifyResult> => {
        const stored = trustStoreMocks.records.get(
          key(host, port, type, connectionId),
        );
        if (!stored) return { status: "first-use", identity: received };
        if (stored.identity.fingerprint === received.fingerprint) {
          return { status: "trusted" };
        }
        return {
          status: "mismatch",
          stored: stored.identity,
          received,
        };
      },
    ),
    trustIdentity: vi.fn(
      async (
        host: string,
        port: number,
        type: TrustRecordType,
        identity: TrustIdentity,
        userApproved = true,
        connectionId?: string,
      ): Promise<void> => {
        trustStoreMocks.records.set(key(host, port, type, connectionId), {
          host: `${host}:${port}`,
          hostname: host,
          port,
          type,
          identity,
          userApproved,
        });
      },
    ),
  };
});

vi.mock("../../src/utils/network/vpnRuntimeCapabilities", () => ({
  loadVpnRuntimeCapabilities: vi.fn(async () => [
    { vpnType: "openvpn", executable: true },
    { vpnType: "wireguard", executable: true },
    { vpnType: "tailscale", executable: true },
    { vpnType: "zerotier", executable: true },
    { vpnType: "pptp", executable: true },
    { vpnType: "l2tp", executable: true },
    { vpnType: "ikev2", executable: true },
    {
      vpnType: "ipsec",
      executable: false,
      reason: "Windows RAS cannot safely implement this IPsec profile.",
    },
    { vpnType: "sstp", executable: true },
    {
      vpnType: "softether",
      executable: false,
      reason: "SoftEther has no persisted session runtime.",
    },
  ]),
}));

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];

  private readonly observed = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element) {
    this.observed.add(target);
  }

  unobserve(target: Element) {
    this.observed.delete(target);
  }

  disconnect() {
    this.observed.clear();
  }

  static reset() {
    MockResizeObserver.instances = [];
  }

  static emitAll(width: number, height: number) {
    for (const instance of MockResizeObserver.instances) {
      const entries = Array.from(instance.observed).map((target) => ({
        target,
        contentRect: { width, height },
      })) as ResizeObserverEntry[];

      if (entries.length > 0) {
        instance.callback(entries, instance as unknown as ResizeObserver);
      }
    }
  }
}

globalThis.ResizeObserver =
  MockResizeObserver as unknown as typeof ResizeObserver;

// Mock Tauri window API (getCurrentWindow)
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({
    onMoved: vi.fn(() => Promise.resolve(() => {})),
    onResized: vi.fn(() => Promise.resolve(() => {})),
    onCloseRequested: vi.fn(() => Promise.resolve(() => {})),
  })),
}));

// Mock rdpCanvas (FrameBuffer class used by the live frame listener)
vi.mock("../../src/components/rdp/rdpCanvas", () => ({
  drawSimulatedDesktop: vi.fn(),
  drawDesktopIcon: vi.fn(),
  drawWindow: vi.fn(),
  paintFrame: vi.fn(),
  decodeBase64Rgba: vi.fn(() => new Uint8ClampedArray(0)),
  clearCanvas: vi.fn(),
  FrameBuffer: class {
    offscreen = { width: 1920, height: 1080 };
    ctx = {};
    hasPainted = false;
    paintDirect() {
      this.hasPainted = true;
    }
    syncFromVisible() {}
    applyRegion() {
      this.hasPainted = true;
    }
    resize() {}
    blitTo() {}
    blitFull() {}
  },
}));

const connectionContextMocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  sessions: [] as ConnectionSession[],
  listeners: new Set<() => void>(),
}));

const toolSessionDispatch = (
  action: import("../../src/contexts/ConnectionContextTypes").ConnectionAction,
) => {
  connectionContextMocks.dispatch(action);
  if (
    action.type === "ADD_SESSION" &&
    action.payload.protocol === RDP_INTERNALS_PROTOCOL
  ) {
    connectionContextMocks.sessions = [
      ...connectionContextMocks.sessions,
      action.payload,
    ];
  } else if (
    action.type === "UPDATE_SESSION" &&
    connectionContextMocks.sessions.some(
      (session) => session.id === action.payload.id,
    )
  ) {
    connectionContextMocks.sessions = connectionContextMocks.sessions.map(
      (session) =>
        session.id === action.payload.id
          ? { ...session, ...action.payload }
          : session,
    );
  } else if (action.type === "REMOVE_SESSION") {
    connectionContextMocks.sessions = connectionContextMocks.sessions.filter(
      (session) => session.id !== action.payload,
    );
  } else return;
  connectionContextMocks.listeners.forEach((listener) => listener());
};

const subscribeToolSessions = (listener: () => void) => {
  connectionContextMocks.listeners.add(listener);
  return () => {
    connectionContextMocks.listeners.delete(listener);
  };
};
const getToolSessions = () => connectionContextMocks.sessions;

// Mock useConnections hook
vi.mock("../../src/contexts/useConnections", () => ({
  useConnections: () => ({
    state: {
      connections: [mockConnection],
      sessions: useSyncExternalStore(subscribeToolSessions, getToolSessions),
    },
    dispatch: toolSessionDispatch,
  }),
}));

import { invoke as tauriInvoke, type InvokeArgs } from "@tauri-apps/api/core";

const mockInvoke = vi.mocked(tauriInvoke);

const mockConnection = {
  id: "test-connection",
  name: "Test RDP Server",
  protocol: "rdp" as const,
  hostname: "192.168.1.100",
  port: 3389,
  username: "testuser",
  password: "testpass",
  privateKey: null,
  passphrase: null,
  rdpSettings: {
    performance: {
      frontendRenderer: "canvas2d" as const,
    },
  },
  createdAt: new Date(),
  updatedAt: new Date(),
  isGroup: false,
};

const mockSession: ConnectionSession = {
  id: "test-rdp-session",
  connectionId: "test-connection",
  name: "Test RDP Session",
  protocol: "rdp",
  hostname: "192.168.1.100",
  status: "connecting",
  startTime: new Date(),
};

/** Simulate the backend emitting a status event */
function emitStatus(
  status: string,
  message: string,
  sessionId = "rdp-session-123",
  desktopWidth?: number,
  desktopHeight?: number,
) {
  const handler = mockListeners["rdp://status"];
  if (handler) {
    act(() => {
      handler({
        payload: {
          session_id: sessionId,
          status,
          message,
          desktop_width: desktopWidth,
          desktop_height: desktopHeight,
        },
      });
    });
  }
}

function setDocumentVisibility(
  visibilityState: DocumentVisibilityState,
  emit = true,
): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: visibilityState,
  });
  if (emit) document.dispatchEvent(new Event("visibilitychange"));
}

function sessionActivityResult(
  generation: number,
  active: boolean,
  overrides: Partial<{
    appliedGeneration: number;
    active: boolean;
    applied: boolean;
    stale: boolean;
  }> = {},
) {
  return {
    sessionId: "rdp-session-123",
    requestedGeneration: generation,
    appliedGeneration: overrides.appliedGeneration ?? generation,
    active: overrides.active ?? active,
    applied: overrides.applied ?? true,
    stale: overrides.stale ?? false,
    suppressOutputSupported: true,
    refreshRectangleSupported: true,
    suppressOutputSent: !active,
    allowDisplayUpdatesSent: active,
    refreshRectangleSent: active,
  };
}

function buildClientNalFrame(): ArrayBuffer {
  const annexB = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x22]);
  const frame = new ArrayBuffer(16 + annexB.byteLength);
  const view = new DataView(frame);
  view.setUint32(0, 0x4e414c48, true);
  view.setUint16(10, 1920, true);
  view.setUint16(12, 1080, true);
  new Uint8Array(frame, 16).set(annexB);
  return frame;
}

function InternalsTestTabs() {
  const { state, dispatch } = useConnections();
  return state.sessions
    .filter((session) => session.protocol === RDP_INTERNALS_PROTOCOL)
    .map((session) => (
      <RDPInternalsTab
        key={session.id}
        session={session}
        onClose={() =>
          dispatch({ type: "REMOVE_SESSION", payload: session.id })
        }
      />
    ));
}

const renderWithProviders = (session: ConnectionSession) => {
  return render(
    <ToastProvider>
      <ConnectionProvider>
        <RDPClient session={session} />
        <InternalsTestTabs />
      </ConnectionProvider>
    </ToastProvider>,
  );
};

/** The connected desktop enables remote-session controls only after the
 * backend status transition; the redundant text badge is intentionally absent. */
const expectConnectedDesktop = () => {
  expect(screen.getByTestId("rdp-canvas")).toBeInTheDocument();
  expect(
    document.querySelector('button[data-tooltip="Sign out remote session"]'),
  ).toBeEnabled();
};

const renderWithRenderActivity = (
  session: ConnectionSession,
  initialActive = true,
) => {
  const tree = (isActive: boolean) => (
    <ToastProvider>
      <ConnectionProvider>
        <SessionRenderActivityProvider isActive={isActive}>
          <RDPClient session={session} />
        </SessionRenderActivityProvider>
      </ConnectionProvider>
    </ToastProvider>
  );
  let currentActive = initialActive;
  const view = render(tree(currentActive));
  return {
    view,
    async setActive(isActive: boolean): Promise<void> {
      currentActive = isActive;
      await act(async () => {
        view.rerender(tree(currentActive));
        await Promise.resolve();
      });
    },
  };
};

const hookWrapper = ({ children }: { children: React.ReactNode }) => (
  <ToastProvider>
    <ConnectionProvider>{children}</ConnectionProvider>
  </ToastProvider>
);

const installOpenVpnLeaseRuntime = (
  options: {
    connectError?: Error;
    disconnectError?: Error;
    releaseErrors?: (ownerId: string, attempt: number) => string[];
  } = {},
) => {
  const acquiredOwners: string[] = [];
  const releaseCalls: string[] = [];
  const releaseAttempts = new Map<string, number>();

  mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
    const ownerId = String((args as { ownerId?: string } | undefined)?.ownerId);
    if (cmd === "list_rdp_sessions") return [];
    if (cmd === "list_openvpn_connections") {
      return [
        {
          id: "vpn-office",
          name: "Office VPN",
          config: {},
          status: "disconnected",
          created_at: "2026-07-19T00:00:00.000Z",
        },
      ];
    }
    if (
      cmd === "list_wireguard_connections" ||
      cmd === "list_tailscale_connections" ||
      cmd === "list_zerotier_connections"
    ) {
      return [];
    }
    if (cmd === "acquire_vpn_leases") {
      acquiredOwners.push(ownerId);
      return {
        owner_id: ownerId,
        leases: [
          {
            vpn_type: "openvpn",
            connection_id: "vpn-office",
            was_already_connected: false,
            already_owned: false,
            started_by_lifecycle: true,
            lease_count: 1,
          },
        ],
      };
    }
    if (cmd === "release_vpn_leases") {
      releaseCalls.push(ownerId);
      const attempt = (releaseAttempts.get(ownerId) ?? 0) + 1;
      releaseAttempts.set(ownerId, attempt);
      return {
        owner_id: ownerId,
        released: [],
        errors: options.releaseErrors?.(ownerId, attempt) ?? [],
      };
    }
    if (cmd === "detect_keyboard_layout") return 0x0409;
    if (cmd === "connect_rdp") {
      if (options.connectError) throw options.connectError;
      return "rdp-session-123";
    }
    if (cmd === "disconnect_rdp") {
      if (options.disconnectError) throw options.disconnectError;
      return undefined;
    }
    return undefined;
  });

  return { acquiredOwners, releaseCalls, releaseAttempts };
};

describe("RDPClient", () => {
  beforeEach(() => {
    resetSessionLifecycleAllocatorForTests();
    vaultAttempt.resolve.mockReset().mockResolvedValue(null);
    Reflect.deleteProperty(mockConnection, "credentialSource");
    Reflect.deleteProperty(mockConnection, "domain");
    Reflect.deleteProperty(mockConnection, "totpConfigs");
    vi.clearAllMocks();
    Object.keys(mockListeners).forEach((k) => delete mockListeners[k]);
    MockResizeObserver.reset();
    tauriCoreMocks.channels.length = 0;
    rdpBinaryIpcPreflightMocks.assert.mockReset().mockResolvedValue(undefined);
    connectionContextMocks.dispatch.mockReset();
    connectionContextMocks.sessions = [];
    localStorage.clear();
    setDocumentVisibility("visible", false);
    delete (mockConnection as any).security;
    delete (mockConnection as any).proxyChainId;
    delete (mockConnection as any).tunnelChainId;
    delete (mockConnection as any).connectionChainId;
    (mockConnection as any).rdpSettings = {
      performance: {
        frontendRenderer: "canvas2d",
      },
    };
    // Default mock: list_rdp_sessions returns empty array (no existing session),
    // then connect_rdp returns a session ID.
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "list_rdp_sessions") return [];
      if (cmd === "detect_keyboard_layout") return 0x0409;
      if (cmd === "rdp_set_desktop_size") return { width: 1280, height: 720 };
      return "rdp-session-123";
    });

    // Mock canvas getContext to return a mock context
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      fillStyle: "",
      fillRect: vi.fn(),
      fillText: vi.fn(),
      putImageData: vi.fn(),
      clearRect: vi.fn(),
      font: "",
      textAlign: "",
    })) as any;
  });

  describe("shared RDP connection status", () => {
    const storedSession = (initial = mockSession) =>
      connectionContextMocks.dispatch.mock.calls.reduce(
        (current, [action]) =>
          action.type === "UPDATE_SESSION" && action.payload.id === current.id
            ? mergeLocalSessionUpdate(current, action.payload)
            : current,
        initial,
      );

    it("keeps the tab connecting until native handshake success reaches the reducer", async () => {
      const { result, rerender } = renderHook(
        ({ session }) => useRDPClient(session),
        { wrapper: hookWrapper, initialProps: { session: mockSession } },
      );
      await waitFor(() =>
        expect(result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      expect(storedSession().status).toBe("connecting");
      expect(result.current.isConnected).toBe(false);
      const connecting = storedSession();
      rerender({ session: connecting });

      emitStatus("negotiating", "Authenticating");
      expect(storedSession().status).toBe("connecting");
      emitStatus(
        "connected",
        "Handshake complete",
        "rdp-session-123",
        1920,
        1080,
      );
      const connected = storedSession();
      expect(connected.status).toBe("connected");
      expect(connected.backendSessionId).toBe("rdp-session-123");
      expect(connected.lifecycleRevision).toBeGreaterThan(
        connecting.lifecycleRevision!,
      );
      expect(result.current.isConnected).toBe(true);
      rerender({ session: connected });
      expect(result.current.connectionStatus).toBe("connected");
    });

    it("publishes handshake failure to the tab and clears it after native reconnect succeeds", async () => {
      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      emitStatus("error", "Authentication failed");
      expect(storedSession()).toMatchObject({
        status: "error",
        errorMessage: "Authentication failed",
      });
      expect(result.current.isConnected).toBe(false);

      emitStatus("reconnecting", "Retrying handshake");
      expect(storedSession().status).toBe("connecting");
      expect(storedSession().errorMessage).toBeUndefined();
      expect(result.current.connectionStatus).toBe("reconnecting");
      expect(result.current.isConnected).toBe(false);
      emitStatus("connected", "Reconnected");
      expect(storedSession().status).toBe("connected");
      expect(result.current.isConnected).toBe(true);

      emitStatus("reconnecting", "Transport lost");
      expect(storedSession().status).toBe("connecting");
      expect(result.current.isConnected).toBe(false);
      emitStatus("connected", "Reconnected again");
      expect(storedSession().status).toBe("connected");
    });

    it("publishes command failure even when no native actor or status event exists", async () => {
      const fallback = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((cmd, args) =>
        cmd === "connect_rdp"
          ? Promise.reject(new Error("Connection refused"))
          : fallback(cmd, args),
      );
      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(result.current.connectionStatus).toBe("error"),
      );
      expect(storedSession()).toMatchObject({
        status: "error",
        errorMessage: expect.stringContaining("Connection refused"),
      });
      expect(storedSession().backendSessionId).toBeUndefined();
      expect(result.current.isConnected).toBe(false);
    });

    it("rejects events from the old native actor after a manual reconnect", async () => {
      const fallback = mockInvoke.getMockImplementation()!;
      let connects = 0;
      mockInvoke.mockImplementation((cmd, args) =>
        cmd === "connect_rdp"
          ? Promise.resolve(
              ++connects === 1 ? "rdp-session-123" : "rdp-replacement",
            )
          : fallback(cmd, args),
      );
      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      emitStatus("connected", "Connected");
      await act(async () => {
        await result.current.handleReconnect();
      });
      await waitFor(() =>
        expect(result.current.rdpSessionId).toBe("rdp-replacement"),
      );
      const connectCalls = mockInvoke.mock.calls.filter(
        ([command]) => command === "connect_rdp",
      );
      expect(connectCalls).toHaveLength(2);
      for (const [, args] of connectCalls) {
        expect(args).toEqual(
          expect.objectContaining({
            connectionId: mockSession.connectionId,
            frontendSessionId: mockSession.id,
          }),
        );
      }
      expect(storedSession().status).toBe("connecting");
      const replacement = storedSession();
      for (const status of [
        "connected",
        "error",
        "reconnecting",
        "disconnected",
      ]) {
        emitStatus(status, "Stale actor");
        expect(storedSession()).toEqual(replacement);
      }
      emitStatus(
        "connected",
        "Replacement handshake complete",
        "rdp-replacement",
      );
      expect(storedSession().status).toBe("connected");
    });

    it.each(["rdp-replacement", "rdp-session-123"])(
      "rejects old viewer events after authority moves to %s",
      async (backendSessionId) => {
        const { result, rerender } = renderHook(
          ({ session }) => useRDPClient(session),
          { wrapper: hookWrapper, initialProps: { session: mockSession } },
        );
        await waitFor(() =>
          expect(result.current.rdpSessionId).toBe("rdp-session-123"),
        );
        emitStatus("connected", "Connected");
        const replacement = advanceSessionLifecycleAuthority(
          { ...storedSession(), backendSessionId },
          "replacement-writer",
        );
        rerender({ session: replacement });
        connectionContextMocks.dispatch.mockClear();
        for (const status of [
          "connected",
          "error",
          "reconnecting",
          "negotiating",
        ]) {
          emitStatus(status, "Stale viewer");
        }
        expect(connectionContextMocks.dispatch).not.toHaveBeenCalled();
        expect(result.current.connectionStatus).toBe("connected");
        expect(storedSession(replacement)).toEqual(replacement);
      },
    );
  });

  describe("RDP Connection", () => {
    it("rejects retained local TOTP writes after selecting a vault credential", () => {
      const codes = [
        {
          id: "local",
          account: "Preserved",
          secret: "JBSWY3DPEHPK3PXP",
          issuer: "Fixture",
          digits: 6 as const,
          period: 30,
          algorithm: "sha1" as const,
        },
      ];
      Object.assign(mockConnection, { totpConfigs: codes });
      const view = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      const retained = view.result.current.handleUpdateTotpConfigs;
      Object.assign(mockConnection, {
        credentialSource: {
          kind: "vault",
          credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
      view.rerender();
      connectionContextMocks.dispatch.mockClear();
      act(() => {
        retained([]);
        view.result.current.handleUpdateTotpConfigs([]);
      });
      expect(
        connectionContextMocks.dispatch.mock.calls.some(
          ([action]) => action.type === "UPDATE_CONNECTION",
        ),
      ).toBe(false);
      expect(Reflect.get(mockConnection, "totpConfigs")).toBe(codes);
      expect(view.result.current.connection?.totpConfigs).toBeUndefined();
      view.unmount();
    });
    it("uses an attempt-only vault pair and never falls back to an ignored local domain", async () => {
      Object.assign(mockConnection, {
        credentialSource: {
          kind: "vault",
          credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
        domain: "IGNORED_DOMAIN",
      });
      vaultAttempt.resolve.mockImplementation(
        async (assertCurrent: () => void) => ({
          facets: {
            username: "VAULT_RDP_USER",
            password: "VAULT_RDP_PASSWORD",
          },
          assertCurrent,
        }),
      );
      renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.objectContaining({
            username: "VAULT_RDP_USER",
            password: "VAULT_RDP_PASSWORD",
            domain: undefined,
          }),
        ),
      );
      expect(mockConnection.password).toBe("testpass");
      expect(
        JSON.stringify(connectionContextMocks.dispatch.mock.calls),
      ).not.toContain("VAULT_RDP_PASSWORD");
      expect(
        JSON.stringify(connectionContextMocks.dispatch.mock.calls),
      ).not.toContain("VAULT_RDP_USER");
    });
    it("does not dial or reattach RDP when vault resolution refuses access", async () => {
      Object.assign(mockConnection, {
        credentialSource: {
          kind: "vault",
          credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
      vaultAttempt.resolve.mockRejectedValue(
        new Error("The database vault credential is unavailable."),
      );
      renderWithProviders(mockSession);
      await screen.findByText(/vault credential is unavailable/);
      expect(
        mockInvoke.mock.calls.some(
          ([command]) =>
            command === "connect_rdp" || command === "reattach_rdp_session",
        ),
      ).toBe(false);
      expect(rdpBinaryIpcPreflightMocks.assert).not.toHaveBeenCalled();
    });
    it("creates separate actors for tabs of one saved connection and disconnects only its own actor", async () => {
      const implementation = mockInvoke.getMockImplementation()!;
      const actors: Array<{
        id: string;
        connectionId: string;
        connected: boolean;
      }> = [];
      mockInvoke.mockImplementation(
        async (command: string, args?: InvokeArgs) => {
          if (command === "list_rdp_sessions") return [...actors];
          if (command === "connect_rdp") {
            const actor = {
              id: `same-connection-actor-${actors.length + 1}`,
              connectionId: mockSession.connectionId,
              connected: true,
            };
            actors.push(actor);
            return actor.id;
          }
          return implementation(command, args);
        },
      );
      const first = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(first.result.current.rdpSessionId).toBe(
          "same-connection-actor-1",
        ),
      );
      const secondSession = { ...mockSession, id: "second-rdp-tab" };
      const second = renderHook(() => useRDPClient(secondSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(second.result.current.rdpSessionId).toBe(
          "same-connection-actor-2",
        ),
      );
      const connectCalls = mockInvoke.mock.calls.filter(
        ([command]) => command === "connect_rdp",
      );
      expect(connectCalls).toHaveLength(2);
      expect(connectCalls[0][1]).toEqual(
        expect.objectContaining({
          connectionId: mockSession.connectionId,
          frontendSessionId: mockSession.id,
        }),
      );
      expect(connectCalls[1][1]).toEqual(
        expect.objectContaining({
          connectionId: mockSession.connectionId,
          frontendSessionId: secondSession.id,
        }),
      );
      expect(
        (connectCalls[0][1] as { frameChannel: unknown }).frameChannel,
      ).not.toBe(
        (connectCalls[1][1] as { frameChannel: unknown }).frameChannel,
      );
      expect(
        mockInvoke.mock.calls.some(
          ([command]) => command === "attach_rdp_session",
        ),
      ).toBe(false);

      await act(async () => {
        expect(await second.result.current.handleDisconnect()).toBe(true);
      });
      expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "same-connection-actor-2",
      });
      expect(mockInvoke).not.toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "same-connection-actor-1",
      });
      expect(first.result.current.rdpSessionId).toBe("same-connection-actor-1");
      second.unmount();
      first.unmount();
    });

    it("reattaches the exact backend actor even when a peer of the same saved connection is listed first", async () => {
      const implementation = mockInvoke.getMockImplementation()!;
      const retained = { ...mockSession, backendSessionId: "retained-actor" };
      mockInvoke.mockImplementation(
        async (command: string, args?: InvokeArgs) => {
          if (command === "list_rdp_sessions")
            return ["peer-actor", retained.backendSessionId].map((id) => ({
              id,
              connectionId: mockSession.connectionId,
              connected: true,
            }));
          if (command === "attach_rdp_session")
            return {
              id: (args as { sessionId: string }).sessionId,
              desktopWidth: 1280,
              desktopHeight: 720,
              host: mockConnection.hostname,
              port: mockConnection.port,
            };
          return implementation(command, args);
        },
      );
      const view = renderHook(() => useRDPClient(retained), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(view.result.current.connectionStatus).toBe("connected"),
      );
      expect(view.result.current.rdpSessionId).toBe(retained.backendSessionId);
      expect(mockInvoke).toHaveBeenCalledWith("attach_rdp_session", {
        sessionId: retained.backendSessionId,
        frameChannel: expect.anything(),
      });
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "connect_rdp"),
      ).toBe(false);
      view.unmount();
    });

    it("re-adopts a live session after a full reload with a FRESH frame channel even though the backend still reports a viewer attached", async () => {
      const implementation = mockInvoke.getMockImplementation()!;
      const retained = { ...mockSession, backendSessionId: "live-actor" };
      // The backend never noticed the dead webview channel: viewerAttached
      // stays true and the session is listed as connected.
      mockInvoke.mockImplementation(
        async (command: string, args?: InvokeArgs) => {
          if (command === "list_rdp_sessions")
            return [
              {
                id: "live-actor",
                connectionId: mockSession.connectionId,
                connected: true,
                viewerAttached: true,
              },
            ];
          if (command === "attach_rdp_session")
            return {
              id: (args as { sessionId: string }).sessionId,
              desktopWidth: 1280,
              desktopHeight: 720,
              host: mockConnection.hostname,
              port: mockConnection.port,
            };
          return implementation(command, args);
        },
      );
      const view = renderHook(() => useRDPClient(retained), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(view.result.current.connectionStatus).toBe("connected"),
      );
      // The reloaded document attaches with a brand-new frame channel (the
      // backend queues the full-desktop sync for it) and never dials or
      // disconnects.
      const attaches = mockInvoke.mock.calls.filter(
        ([command]) => command === "attach_rdp_session",
      );
      expect(attaches).toHaveLength(1);
      expect(attaches[0][1]).toEqual({
        sessionId: "live-actor",
        frameChannel: expect.anything(),
      });
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "connect_rdp"),
      ).toBe(false);
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "disconnect_rdp"),
      ).toBe(false);
      view.unmount();
    });

    it("dials a new actor when its previous actor ended without adopting a same-connection peer", async () => {
      const implementation = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation(
        async (command: string, args?: InvokeArgs) =>
          command === "list_rdp_sessions"
            ? [
                {
                  id: "peer-actor",
                  connectionId: mockSession.connectionId,
                  connected: true,
                },
              ]
            : implementation(command, args),
      );
      const retained = { ...mockSession, backendSessionId: "ended-actor" };
      const view = renderHook(() => useRDPClient(retained), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(view.result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      expect(
        mockInvoke.mock.calls.some(
          ([command]) => command === "attach_rdp_session",
        ),
      ).toBe(false);
      expect(mockInvoke).not.toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "peer-actor",
      });
      view.unmount();
    });

    it("never substitutes another same-connection actor or dials anew for explicit reattachment", async () => {
      const manager = DatabaseManager.getInstance();
      const current = vi
        .spyOn(manager, "getCurrentDatabase")
        .mockReturnValue({ id: "reattach-db" } as ReturnType<
          typeof manager.getCurrentDatabase
        >);
      const target = vi
        .spyOn(manager, "captureCurrentDatabaseDataTarget")
        .mockReturnValue({
          databaseId: "reattach-db",
          assertAccessible: () => {},
        } as ReturnType<typeof manager.captureCurrentDatabaseDataTarget>);
      const implementation = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation(
        async (command: string, args?: InvokeArgs) =>
          command === "list_rdp_sessions"
            ? [
                {
                  id: "other-actor",
                  connectionId: mockSession.connectionId,
                  connected: true,
                },
              ]
            : implementation(command, args),
      );
      const retained = {
        ...mockSession,
        ownerDatabaseId: "reattach-db",
        backendSessionId: "ended-actor",
        reattachOnly: true,
      };
      const view = renderHook(() => useRDPClient(retained), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(view.result.current.connectionStatus).toBe("error"),
      );
      expect(view.result.current.statusMessage).toContain(
        "Reconnect explicitly",
      );
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) =>
            command === "connect_rdp" || command === "attach_rdp_session",
        ),
      ).toEqual([]);

      // The viewer is dead, so the shared session the tab bar reads must stop
      // reporting it as alive once the dead state has settled.
      const deadPublication = () =>
        connectionContextMocks.dispatch.mock.calls.some(
          ([action]) =>
            action.type === "UPDATE_SESSION" &&
            action.payload.id === retained.id &&
            action.payload.status === "error" &&
            String(action.payload.errorMessage).includes(
              "Reconnect explicitly",
            ),
        );
      expect(deadPublication()).toBe(false);
      await waitFor(() => expect(deadPublication()).toBe(true), {
        timeout: DEAD_VIEWER_SETTLE_MS + 2000,
      });
      view.unmount();
      current.mockRestore();
      target.mockRestore();
    });
    it("shows an input-stall error without disconnecting video and releases keys once the stalled call settles", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      let completeInput!: () => void;
      let inputCalls = 0;
      mockInvoke.mockImplementation((command: string, args?: InvokeArgs) => {
        if (command === "rdp_send_input") {
          inputCalls++;
          if (inputCalls === 1)
            return new Promise<void>((resolve) => {
              completeInput = resolve;
            });
          return Promise.resolve(undefined);
        }
        return fallbackInvoke?.(command, args) ?? Promise.resolve(undefined);
      });
      const view = renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      await act(async () => {
        emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      });
      const canvas = screen.getByTestId("rdp-canvas");
      act(() => {
        for (let index = 0; index < 600; index++) {
          fireEvent.keyDown(canvas, { key: "a", code: "KeyA", keyCode: 65 });
        }
      });
      const message =
        "Remote input is stalled and has been paused. Disconnect and reconnect to resume input.";
      await waitFor(() =>
        expect(screen.getAllByText(message).length).toBeGreaterThanOrEqual(2),
      );
      expect(inputCalls).toBe(1);
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "disconnect_rdp",
        expect.anything(),
      );
      expect(canvas).toBeInTheDocument();
      await act(async () => {
        completeInput();
        await Promise.resolve();
      });
      await waitFor(() => expect(inputCalls).toBe(2));
      const inputs = mockInvoke.mock.calls.filter(
        ([command]) => command === "rdp_send_input",
      );
      expect(inputs[1][1]).toMatchObject({
        sessionId: "rdp-session-123",
        events: [
          {
            type: "KeyboardKey",
            scancode: 0x1e,
            extended: false,
            pressed: false,
          },
        ],
      });
      fireEvent.keyDown(canvas, { key: "b", code: "KeyB", keyCode: 66 });
      expect(inputCalls).toBe(2);
      view.unmount();
    });

    it("fails closed before session discovery when binary IPC preflight fails", async () => {
      rdpBinaryIpcPreflightMocks.assert.mockRejectedValueOnce(
        new Error("binary channel fetch path is unavailable"),
      );

      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(
          screen.getByText(
            /Connection failed: binary channel fetch path is unavailable/,
          ),
        ).toBeInTheDocument();
      });
      const commands = mockInvoke.mock.calls.map(([command]) => command);
      expect(commands).not.toContain("list_rdp_sessions");
      expect(commands).not.toContain("connect_rdp");
      expect(commands).not.toContain("detect_keyboard_layout");
    });

    it("should call connect_rdp with new parameters", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.objectContaining({
            connectionId: "test-connection",
            host: "192.168.1.100",
            port: 3389,
            username: "testuser",
            password: "testpass",
            width: 1920,
            height: 1080,
          }),
        );
      });
    });

    it("acquires a session VPN before RDP and releases it after target disconnect", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "list_rdp_sessions") return [];
        if (cmd === "list_openvpn_connections") {
          return [
            {
              id: "vpn-office",
              name: "Office VPN",
              config: {},
              status: "disconnected",
              created_at: "2026-07-19T00:00:00.000Z",
            },
          ];
        }
        if (
          cmd === "list_wireguard_connections" ||
          cmd === "list_tailscale_connections" ||
          cmd === "list_zerotier_connections"
        ) {
          return [];
        }
        if (cmd === "acquire_vpn_leases") {
          const ownerId = String((args as { ownerId: string }).ownerId);
          return {
            owner_id: ownerId,
            leases: [
              {
                vpn_type: "openvpn",
                connection_id: "vpn-office",
                was_already_connected: false,
                already_owned: false,
                started_by_lifecycle: true,
                lease_count: 1,
              },
            ],
          };
        }
        if (cmd === "release_vpn_leases") {
          return {
            owner_id: String((args as { ownerId: string }).ownerId),
            released: [],
            errors: [],
          };
        }
        if (cmd === "detect_keyboard_layout") return 0x0409;
        if (cmd === "connect_rdp") return "rdp-session-123";
        return undefined;
      });

      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "acquire_vpn_leases",
          expect.objectContaining({
            ownerId: expect.stringMatching(
              /^test-rdp-session:rdp:[0-9a-f-]+$/i,
            ),
            requests: [
              {
                vpn_type: "openvpn",
                connection_id: "vpn-office",
                auto_connect: true,
              },
            ],
          }),
        );
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      const acquireCallIndex = mockInvoke.mock.calls.findIndex(
        ([command]) => command === "acquire_vpn_leases",
      );
      const acquireOwnerId = (
        mockInvoke.mock.calls[acquireCallIndex]?.[1] as { ownerId: string }
      ).ownerId;
      const ownerSnapshotCallIndex =
        connectionContextMocks.dispatch.mock.calls.findIndex(
          ([action]) =>
            action.type === "UPDATE_SESSION" &&
            action.payload.vpnLeaseOwnerIds?.includes(acquireOwnerId),
        );
      expect(ownerSnapshotCallIndex).toBeGreaterThanOrEqual(0);
      expect(
        connectionContextMocks.dispatch.mock.invocationCallOrder[
          ownerSnapshotCallIndex
        ],
      ).toBeLessThan(mockInvoke.mock.invocationCallOrder[acquireCallIndex]);

      let commands = mockInvoke.mock.calls.map(([command]) => command);
      expect(commands.indexOf("acquire_vpn_leases")).toBeLessThan(
        commands.indexOf("connect_rdp"),
      );

      emitStatus(
        "connected",
        "Connected (1920x1080)",
        "rdp-session-123",
        1920,
        1080,
      );
      const disconnectButton = document.querySelector<HTMLButtonElement>(
        'button[data-tooltip="Disconnect"]',
      );
      expect(disconnectButton).not.toBeNull();
      fireEvent.click(disconnectButton!);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("release_vpn_leases", {
          ownerId: expect.stringMatching(/^test-rdp-session:rdp:[0-9a-f-]+$/i),
        });
      });
      commands = mockInvoke.mock.calls.map(([command]) => command);
      expect(commands.lastIndexOf("disconnect_rdp")).toBeLessThan(
        commands.lastIndexOf("release_vpn_leases"),
      );
    });

    it("preserves IKEv2 ordering when acquiring a legacy VPN path before RDP", async () => {
      (mockConnection as any).security = {
        tunnelChain: [
          {
            id: "ike-layer",
            type: "ikev2",
            enabled: true,
            vpn: { configId: "ike-office" },
          },
          {
            id: "wireguard-layer",
            type: "wireguard",
            enabled: true,
            vpn: { configId: "wireguard-office" },
          },
        ],
      };
      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "list_rdp_sessions") return [];
        if (cmd === "get_vpn_runtime_capabilities") {
          return [
            { vpnType: "ikev2", executable: true },
            { vpnType: "wireguard", executable: true },
          ];
        }
        if (cmd === "list_ikev2_connections") {
          return [
            {
              id: "ike-office",
              name: "IKE Office",
              config: {
                enabled: true,
                server: "ike.example.test",
                routing_mode: "full",
                remote_subnets: [],
              },
              status: "disconnected",
              created_at: "2026-07-21T00:00:00.000Z",
            },
          ];
        }
        if (cmd === "list_wireguard_connections") {
          return [
            {
              id: "wireguard-office",
              name: "WireGuard Office",
              config: { peer: {} },
              secret_presence: { private_key: true },
              status: "disconnected",
              created_at: "2026-07-21T00:00:00.000Z",
            },
          ];
        }
        if (
          [
            "list_openvpn_connections",
            "list_tailscale_connections",
            "list_zerotier_connections",
            "list_pptp_connections",
            "list_l2tp_connections",
            "list_ipsec_connections",
            "list_sstp_connections",
          ].includes(cmd)
        ) {
          return [];
        }
        if (cmd === "acquire_vpn_leases") {
          return {
            owner_id: String((args as { ownerId: string }).ownerId),
            leases: [],
          };
        }
        if (cmd === "release_vpn_leases") {
          return {
            owner_id: String((args as { ownerId: string }).ownerId),
            released: [],
            errors: [],
          };
        }
        if (cmd === "detect_keyboard_layout") return 0x0409;
        if (cmd === "connect_rdp") return "rdp-session-123";
        return undefined;
      });

      renderWithProviders(mockSession);

      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "acquire_vpn_leases",
          expect.objectContaining({
            ownerId: expect.stringMatching(
              /^test-rdp-session:rdp:[0-9a-f-]+$/i,
            ),
            requests: [
              {
                vpn_type: "ikev2",
                connection_id: "ike-office",
                auto_connect: true,
              },
              {
                vpn_type: "wireguard",
                connection_id: "wireguard-office",
                auto_connect: true,
              },
            ],
          }),
        ),
      );

      const commands = mockInvoke.mock.calls.map(([command]) => command);
      expect(commands.indexOf("acquire_vpn_leases")).toBeLessThan(
        commands.indexOf("connect_rdp"),
      );

      emitStatus(
        "connected",
        "Connected (1920x1080)",
        "rdp-session-123",
        1920,
        1080,
      );
      const disconnectButton = document.querySelector<HTMLButtonElement>(
        'button[data-tooltip="Disconnect"]',
      );
      expect(disconnectButton).not.toBeNull();
      fireEvent.click(disconnectButton!);

      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("release_vpn_leases", {
          ownerId: expect.stringMatching(/^test-rdp-session:rdp:[0-9a-f-]+$/i),
        }),
      );
      const commandsAfterDisconnect = mockInvoke.mock.calls.map(
        ([command]) => command,
      );
      expect(
        commandsAfterDisconnect.lastIndexOf("disconnect_rdp"),
      ).toBeLessThan(commandsAfterDisconnect.lastIndexOf("release_vpn_leases"));
    });

    it("clears a persisted VPN owner without releasing it again on a stale rerender", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime();
      const { result, rerender } = renderHook(
        ({ activeSession }: { activeSession: ConnectionSession }) =>
          useRDPClient(activeSession),
        {
          initialProps: { activeSession: mockSession },
          wrapper: hookWrapper,
        },
      );

      await waitFor(() => expect(acquiredOwners).toHaveLength(1));
      const ownerId = acquiredOwners[0];
      rerender({
        activeSession: { ...mockSession, vpnLeaseOwnerId: ownerId },
      });

      await act(async () => {
        await result.current.handleDisconnect();
      });
      expect(releaseCalls).toEqual([ownerId]);
      expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({ vpnLeaseOwnerId: undefined }),
      });

      // Simulate a stale parent render that still carries the released token.
      rerender({
        activeSession: { ...mockSession, vpnLeaseOwnerId: ownerId },
      });
      await act(async () => {
        await result.current.handleDisconnect();
      });
      expect(releaseCalls).toEqual([ownerId]);
    });

    it("retains a failed attempt owner and releases it after a later retry", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime({
        connectError: new Error("RDP target refused the connection"),
        releaseErrors: (_ownerId, attempt) =>
          attempt === 1 ? ["OpenVPN remained active after disconnect"] : [],
      });
      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });

      await waitFor(() =>
        expect(result.current.connectionStatus).toBe("error"),
      );
      expect(acquiredOwners).toHaveLength(1);
      expect(releaseCalls).toEqual([acquiredOwners[0]]);

      await act(async () => {
        await result.current.handleDisconnect();
      });
      expect(releaseCalls).toEqual([acquiredOwners[0], acquiredOwners[0]]);

      await act(async () => {
        await result.current.handleDisconnect();
      });
      expect(releaseCalls).toHaveLength(2);
    });

    it("closes a post-create RDP actor before releasing its VPN when binding throws", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const invalidOwnershipSession: ConnectionSession = {
        ...mockSession,
        vpnLeaseBindings: [
          {
            ownerId: "",
            backendSessionId: "invalid-existing-actor",
            protocol: "rdp",
            status: "active",
          },
        ],
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime();
      const { result } = renderHook(
        () => useRDPClient(invalidOwnershipSession),
        { wrapper: hookWrapper },
      );

      await waitFor(() =>
        expect(result.current.connectionStatus).toBe("error"),
      );
      expect(acquiredOwners).toHaveLength(1);
      expect(releaseCalls).toEqual([acquiredOwners[0]]);
      const commands = mockInvoke.mock.calls.map(([command]) => command);
      expect(commands.indexOf("connect_rdp")).toBeGreaterThanOrEqual(0);
      expect(commands.indexOf("connect_rdp")).toBeLessThan(
        commands.indexOf("disconnect_rdp"),
      );
      expect(commands.indexOf("disconnect_rdp")).toBeLessThan(
        commands.indexOf("release_vpn_leases"),
      );
      expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "rdp-session-123",
      });
    });

    it("fails before VPN acquisition or RDP creation at the binding safety cap", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const cappedSession: ConnectionSession = {
        ...mockSession,
        vpnLeaseBindings: Array.from(
          { length: MAX_SESSION_VPN_LEASE_BINDINGS },
          (_, index) => ({
            ownerId: `capped-owner-${index}`,
            backendSessionId: `capped-backend-${index}`,
            protocol: "rdp" as const,
            status: "cleanup-pending" as const,
          }),
        ),
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime();
      const { result } = renderHook(() => useRDPClient(cappedSession), {
        wrapper: hookWrapper,
      });

      await waitFor(() =>
        expect(result.current.connectionStatus).toBe("error"),
      );
      expect(acquiredOwners).toEqual([]);
      expect(releaseCalls).toEqual([]);
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "connect_rdp",
        expect.anything(),
      );
    });

    it("does not release the RDP owner when native disconnect fails", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime({
        disconnectError: new Error("native session still active"),
      });
      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() => {
        expect(acquiredOwners).toHaveLength(1);
        expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
          type: "UPDATE_SESSION",
          payload: expect.objectContaining({
            backendSessionId: "rdp-session-123",
          }),
        });
      });

      let disconnected = true;
      await act(async () => {
        disconnected = await result.current.handleDisconnect();
      });
      expect(disconnected).toBe(false);
      expect(releaseCalls).toEqual([]);
      expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          status: "error",
          errorMessage: expect.stringMatching(/RDP disconnect failed/i),
          vpnLeaseOwnerIds: [acquiredOwners[0]],
        }),
      });
    });

    it("offers the managed close flow after toolbar disconnect fails", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const { releaseCalls } = installOpenVpnLeaseRuntime({
        disconnectError: new Error("RDP worker is still closing"),
      });
      const onClose = vi.fn();
      render(<RDPClient session={mockSession} onClose={onClose} />, {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.anything(),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      expect(
        screen.queryByRole("button", { name: "Close tab" }),
      ).not.toBeInTheDocument();
      const disconnectButton = document.querySelector<HTMLButtonElement>(
        'button[data-tooltip="Disconnect"]',
      );
      expect(disconnectButton).not.toBeNull();
      fireEvent.click(disconnectButton!);

      const closeButton = await screen.findByRole("button", {
        name: "Close tab",
      });
      expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "rdp-session-123",
      });
      expect(onClose).not.toHaveBeenCalled();
      mockInvoke.mockClear();
      connectionContextMocks.dispatch.mockClear();

      fireEvent.click(closeButton);

      expect(onClose).toHaveBeenCalledOnce();
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(connectionContextMocks.dispatch).not.toHaveBeenCalled();
      expect(releaseCalls).toEqual([]);
      expect(screen.getByTestId("rdp-error-screen")).toBeInTheDocument();
    });

    it("keeps a failed post-disconnect owner visible and clears it on retry", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime({
        releaseErrors: (_ownerId, attempt) =>
          attempt === 1 ? ["provider still stopping"] : [],
      });
      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() => expect(acquiredOwners).toHaveLength(1));

      let disconnected = true;
      await act(async () => {
        disconnected = await result.current.handleDisconnect();
      });
      expect(disconnected).toBe(false);
      expect(releaseCalls).toEqual([acquiredOwners[0]]);
      expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          backendSessionId: undefined,
          status: "error",
          errorMessage: expect.stringMatching(/VPN cleanup needs attention/i),
          vpnLeaseOwnerIds: [acquiredOwners[0]],
        }),
      });

      await act(async () => {
        disconnected = await result.current.handleDisconnect();
      });
      expect(disconnected).toBe(true);
      expect(releaseCalls).toEqual([acquiredOwners[0], acquiredOwners[0]]);
      expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          status: "disconnected",
          vpnLeaseOwnerId: undefined,
          vpnLeaseOwnerIds: undefined,
        }),
      });
    });

    it("keeps a new current owner while a prior handoff cleanup remains pending", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const oldOwnerId = "rdp-old-owner";
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime({
        releaseErrors: (ownerId, attempt) =>
          ownerId === oldOwnerId && attempt === 1
            ? ["OpenVPN remained active after disconnect"]
            : [],
      });
      const sessionWithOldOwner = {
        ...mockSession,
        vpnLeaseOwnerId: oldOwnerId,
      };
      const { result } = renderHook(() => useRDPClient(sessionWithOldOwner), {
        wrapper: hookWrapper,
      });

      await waitFor(() => {
        expect(acquiredOwners).toHaveLength(1);
        expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
          type: "UPDATE_SESSION",
          payload: expect.objectContaining({
            vpnLeaseOwnerId: acquiredOwners[0],
            vpnLeaseOwnerIds: expect.arrayContaining([
              oldOwnerId,
              acquiredOwners[0],
            ]),
          }),
        });
      });
      const currentOwnerId = acquiredOwners[0];
      expect(releaseCalls).toEqual([oldOwnerId]);

      emitStatus("disconnected", "Remote session closed", "rdp-session-123");
      const terminalPayload = connectionContextMocks.dispatch.mock.calls
        .map(([action]) => action.payload as ConnectionSession)
        .find(
          (payload) =>
            payload?.status === "disconnected" &&
            payload.backendSessionId == null,
        )!;
      expect(terminalPayload.vpnLeaseOwnerIds).toEqual(
        expect.arrayContaining([oldOwnerId, currentOwnerId]),
      );
      expect(terminalPayload.vpnLeaseBindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ownerId: oldOwnerId,
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
            status: "backend-closed",
          }),
          expect.objectContaining({
            ownerId: currentOwnerId,
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
            status: "backend-closed",
          }),
        ]),
      );
      await waitFor(() => {
        expect(releaseCalls).toHaveLength(3);
      });
      expect(
        releaseCalls.filter((ownerId) => ownerId === oldOwnerId),
      ).toHaveLength(2);
      expect(
        releaseCalls.filter((ownerId) => ownerId === currentOwnerId),
      ).toHaveLength(1);

      // Pending/current/persisted sources are deduplicated, and successful
      // cleanup removes both tokens from every source.
      await act(async () => {
        await result.current.handleDisconnect();
      });
      expect(releaseCalls).toHaveLength(3);
    });

    it("persists a failed prior owner with its replacement across a view-only unmount", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const oldOwnerId = "rdp-old-owner-for-detach";
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime({
        releaseErrors: (ownerId) =>
          ownerId === oldOwnerId ? ["provider still stopping"] : [],
      });
      const sessionWithOldOwner = {
        ...mockSession,
        vpnLeaseOwnerId: oldOwnerId,
        vpnLeaseOwnerIds: [oldOwnerId],
      };
      const view = renderHook(() => useRDPClient(sessionWithOldOwner), {
        wrapper: hookWrapper,
      });

      await waitFor(() => {
        expect(acquiredOwners).toHaveLength(1);
        expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
          type: "UPDATE_SESSION",
          payload: expect.objectContaining({
            vpnLeaseOwnerId: acquiredOwners[0],
            vpnLeaseOwnerIds: expect.arrayContaining([
              oldOwnerId,
              acquiredOwners[0],
            ]),
          }),
        });
      });

      view.unmount();
      await act(async () => Promise.resolve());
      expect(releaseCalls).toEqual([oldOwnerId]);
      expect(releaseCalls).not.toContain(acquiredOwners[0]);
    });

    it("releases a stale handed-off VPN owner without touching its replacement", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const overlapSession = {
        ...mockSession,
        vpnLeaseOwnerId: "rdp-old-owner",
      };
      const liveOwners = new Set<string>(["rdp-old-owner"]);
      const acquiredOwners: string[] = [];
      const releaseCalls: string[] = [];
      let allowOldOwnerRelease!: () => void;
      const oldOwnerReleaseGate = new Promise<void>((resolve) => {
        allowOldOwnerRelease = resolve;
      });
      let connectCount = 0;

      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        const invokeArgs = args as
          { ownerId?: string; sessionId?: string } | undefined;
        const ownerId = String(invokeArgs?.ownerId);
        if (cmd === "list_rdp_sessions") return [];
        if (cmd === "list_openvpn_connections") {
          return [
            {
              id: "vpn-office",
              name: "Office VPN",
              config: {},
              status: "disconnected",
              created_at: "2026-07-19T00:00:00.000Z",
            },
          ];
        }
        if (
          cmd === "list_wireguard_connections" ||
          cmd === "list_tailscale_connections" ||
          cmd === "list_zerotier_connections"
        ) {
          return [];
        }
        if (cmd === "acquire_vpn_leases") {
          acquiredOwners.push(ownerId);
          liveOwners.add(ownerId);
          return {
            owner_id: ownerId,
            leases: [
              {
                vpn_type: "openvpn",
                connection_id: "vpn-office",
                was_already_connected: true,
                already_owned: false,
                started_by_lifecycle: true,
                lease_count: liveOwners.size,
              },
            ],
          };
        }
        if (cmd === "release_vpn_leases") {
          releaseCalls.push(ownerId);
          if (ownerId === "rdp-old-owner") await oldOwnerReleaseGate;
          liveOwners.delete(ownerId);
          return { owner_id: ownerId, released: [], errors: [] };
        }
        if (cmd === "detect_keyboard_layout") return 0x0409;
        if (cmd === "connect_rdp") {
          connectCount += 1;
          return `rdp-overlap-${connectCount}`;
        }
        return undefined;
      });

      let model: ReturnType<typeof useRDPClient> | null = null;
      const HookHarness = () => {
        model = useRDPClient(overlapSession);
        return null;
      };
      render(
        <ToastProvider>
          <ConnectionProvider>
            <HookHarness />
          </ConnectionProvider>
        </ToastProvider>,
      );

      await waitFor(() => {
        expect(connectCount).toBe(1);
        expect(releaseCalls).toContain("rdp-old-owner");
      });

      let replacementInit!: Promise<void>;
      act(() => {
        replacementInit = model!.initializeRDPConnection();
      });
      await waitFor(() => expect(connectCount).toBe(2));

      await act(async () => {
        allowOldOwnerRelease();
        await oldOwnerReleaseGate;
        await replacementInit;
      });
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
          sessionId: "rdp-overlap-1",
        });
      });

      expect(acquiredOwners).toHaveLength(2);
      expect(acquiredOwners[0]).not.toBe(acquiredOwners[1]);
      expect(liveOwners).toEqual(new Set([acquiredOwners[1]]));
      expect(
        releaseCalls.filter((ownerId) => ownerId === "rdp-old-owner"),
      ).toHaveLength(1);
      expect(
        releaseCalls.filter((ownerId) => ownerId === acquiredOwners[0]),
      ).toHaveLength(1);
      expect(releaseCalls).not.toContain(acquiredOwners[1]);
    });

    it("retains a stale RDP backend and its owner until native cleanup retry succeeds", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const acquiredOwners: string[] = [];
      const liveOwners = new Set<string>();
      const releaseCalls: string[] = [];
      let finishStaleConnect!: (sessionId: string) => void;
      const staleConnect = new Promise<string>((resolve) => {
        finishStaleConnect = resolve;
      });
      let connectCount = 0;
      let staleDisconnectAttempts = 0;

      mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
        const invokeArgs = args as
          { ownerId?: string; sessionId?: string } | undefined;
        const ownerId = String(invokeArgs?.ownerId);
        if (cmd === "list_rdp_sessions") return [];
        if (cmd === "list_openvpn_connections") {
          return [
            {
              id: "vpn-office",
              name: "Office VPN",
              config: {},
              status: "disconnected",
              created_at: "2026-07-19T00:00:00.000Z",
            },
          ];
        }
        if (
          cmd === "list_wireguard_connections" ||
          cmd === "list_tailscale_connections" ||
          cmd === "list_zerotier_connections"
        ) {
          return [];
        }
        if (cmd === "acquire_vpn_leases") {
          acquiredOwners.push(ownerId);
          liveOwners.add(ownerId);
          return { owner_id: ownerId, leases: [] };
        }
        if (cmd === "release_vpn_leases") {
          releaseCalls.push(ownerId);
          liveOwners.delete(ownerId);
          return { owner_id: ownerId, released: [], errors: [] };
        }
        if (cmd === "detect_keyboard_layout") return 0x0409;
        if (cmd === "connect_rdp") {
          connectCount += 1;
          return connectCount === 1 ? staleConnect : "rdp-replacement";
        }
        if (cmd === "disconnect_rdp") {
          if (invokeArgs?.sessionId === "rdp-stale") {
            staleDisconnectAttempts += 1;
            if (staleDisconnectAttempts === 1) {
              throw new Error("stale RDP backend still active");
            }
          }
          return undefined;
        }
        return undefined;
      });

      const { result } = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() => expect(connectCount).toBe(1));

      let replacementInit!: Promise<void>;
      act(() => {
        replacementInit = result.current.initializeRDPConnection();
      });
      await waitFor(() => expect(connectCount).toBe(2));
      await act(async () => replacementInit);
      expect(liveOwners).toEqual(new Set(acquiredOwners));

      await act(async () => {
        finishStaleConnect("rdp-stale");
        await staleConnect;
      });
      await waitFor(() => expect(staleDisconnectAttempts).toBe(1));
      expect(releaseCalls).not.toContain(acquiredOwners[0]);
      expect(liveOwners).toEqual(new Set(acquiredOwners));
      expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          backendSessionId: "rdp-stale",
          status: "error",
          errorMessage: expect.stringMatching(/cleanup failed/i),
          vpnLeaseOwnerIds: expect.arrayContaining(acquiredOwners),
        }),
      });

      let disconnected = false;
      await act(async () => {
        disconnected = await result.current.handleDisconnect();
      });
      expect(disconnected).toBe(true);
      expect(staleDisconnectAttempts).toBe(2);
      expect(liveOwners).toEqual(new Set());
      expect(releaseCalls).toEqual(expect.arrayContaining(acquiredOwners));
      const staleDisconnectCallOrders = mockInvoke.mock.calls
        .map(([command, args], index) => ({ command, args, index }))
        .filter(
          ({ command, args }) =>
            command === "disconnect_rdp" &&
            (args as { sessionId?: string })?.sessionId === "rdp-stale",
        )
        .map(({ index }) => index);
      const staleOwnerReleaseIndex = mockInvoke.mock.calls.findIndex(
        ([command, args]) =>
          command === "release_vpn_leases" &&
          (args as { ownerId?: string })?.ownerId === acquiredOwners[0],
      );
      expect(staleOwnerReleaseIndex).toBeGreaterThan(
        staleDisconnectCallOrders[1],
      );
    });

    it.each([false, true])(
      "retains a late native actor after force-removal (VPN=%s)",
      async (withVpn) => {
        if (withVpn) {
          (mockConnection as any).security = {
            openvpn: { enabled: true, configId: "vpn-office" },
          };
        }
        const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime({
          disconnectError: new Error("RDP worker is still closing"),
        });
        const fallbackInvoke = mockInvoke.getMockImplementation()!;
        let finishConnect!: (id: string) => void;
        const pendingConnect = new Promise<string>((resolve) => {
          finishConnect = resolve;
        });
        mockInvoke.mockImplementation((command, args) =>
          command === "connect_rdp"
            ? pendingConnect
            : fallbackInvoke(command, args),
        );
        const view = renderHook(() => useRDPClient(mockSession), {
          wrapper: hookWrapper,
        });
        await waitFor(() =>
          expect(mockInvoke).toHaveBeenCalledWith(
            "connect_rdp",
            expect.anything(),
          ),
        );
        const snapshot = [...connectionContextMocks.dispatch.mock.calls]
          .reverse()
          .find(([action]) => action.type === "UPDATE_SESSION")![0]
          .payload as ConnectionSession;
        expect(snapshot.backendSessionId).toBeUndefined();
        const forced = recordForcedSessionCleanupEvidence(snapshot, 17);
        view.unmount();
        connectionContextMocks.dispatch.mockClear();

        await act(async () => {
          finishConnect("late-actor-a");
          await pendingConnect;
        });
        await waitFor(() =>
          expect(readForcedSessionCleanupLedger()[0].backendSessionId).toBe(
            "late-actor-a",
          ),
        );
        expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
          sessionId: "late-actor-a",
        });
        expect(readForcedSessionCleanupLedger()[0].id).toBe(forced.record.id);
        if (withVpn) {
          expect(readForcedSessionCleanupLedger()[0].vpnLeaseBindings).toEqual([
            {
              ownerId: acquiredOwners[0],
              backendSessionId: "late-actor-a",
              protocol: "rdp",
              status: "cleanup-pending",
            },
          ]);
        }
        expect(releaseCalls).toEqual([]);
        expect(connectionContextMocks.dispatch).not.toHaveBeenCalled();
      },
    );

    it("retains deferred disconnect proofs after force-close without touching a replacement", async () => {
      (mockConnection as any).security = {
        openvpn: { enabled: true, configId: "vpn-office" },
      };
      const { acquiredOwners, releaseCalls } = installOpenVpnLeaseRuntime();
      const fallbackInvoke = mockInvoke.getMockImplementation()!;
      let finishDisconnect!: () => void;
      const pendingDisconnect = new Promise<void>((resolve) => {
        finishDisconnect = resolve;
      });
      let connects = 0;
      mockInvoke.mockImplementation((command, args) => {
        if (command === "connect_rdp") {
          return Promise.resolve(++connects === 1 ? "actor-a" : "actor-b");
        }
        if (
          command === "disconnect_rdp" &&
          (args as { sessionId?: string } | undefined)?.sessionId === "actor-a"
        ) {
          return pendingDisconnect;
        }
        return fallbackInvoke(command, args);
      });
      const original = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      const latestActor = (backendSessionId: string) =>
        [...connectionContextMocks.dispatch.mock.calls]
          .reverse()
          .find(
            ([action]) =>
              action.type === "UPDATE_SESSION" &&
              action.payload.backendSessionId === backendSessionId,
          )?.[0].payload as ConnectionSession | undefined;
      await waitFor(() => expect(latestActor("actor-a")).toBeDefined());
      const actorA = latestActor("actor-a")!;
      let closing!: Promise<boolean>;
      act(() => {
        closing = original.result.current.handleDisconnect();
      });
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
          sessionId: "actor-a",
        }),
      );
      recordForcedSessionCleanupEvidence(actorA, 18);
      original.unmount();

      const replacementSession: ConnectionSession = {
        ...mockSession,
        lifecycleActorGeneration: actorA.lifecycleActorGeneration! + 1,
      };
      connectionContextMocks.sessions = [replacementSession];
      const replacement = renderHook(() => useRDPClient(replacementSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() => expect(latestActor("actor-b")).toBeDefined());
      const beforeCleanup = connectionContextMocks.sessions[0];
      connectionContextMocks.dispatch.mockClear();
      await act(async () => {
        finishDisconnect();
        expect(await closing).toBe(true);
      });

      expect(readForcedSessionCleanupLedger()[0]).toMatchObject({
        backendSessionId: "actor-a",
        vpnLeaseReleaseTombstones: [
          {
            ownerId: acquiredOwners[0],
            backendSessionId: "actor-a",
            protocol: "rdp",
          },
        ],
      });
      expect(
        readForcedSessionCleanupLedger()[0].vpnLeaseOwnerIds,
      ).toBeUndefined();
      expect(releaseCalls).toEqual([acquiredOwners[0]]);
      expect(mockInvoke).not.toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "actor-b",
      });
      expect(connectionContextMocks.dispatch).not.toHaveBeenCalled();
      expect(connectionContextMocks.sessions[0]).toEqual(beforeCleanup);
      expect(connectionContextMocks.sessions[0].backendSessionId).toBe(
        "actor-b",
      );
      replacement.unmount();
    });

    it("creates the resolved final SSH bastion before connecting RDP", async () => {
      (mockConnection as any).security = {
        tunnelChain: [
          {
            id: "proxy-hop",
            type: "proxy",
            enabled: true,
            proxy: {
              proxyType: "socks5",
              host: "proxy.example.test",
              port: 1080,
              password: "proxy-secret",
            },
          },
          {
            id: "bastion-hop",
            type: "ssh-tunnel",
            enabled: true,
            sshTunnel: {
              host: "bastion.example.test",
              port: 2200,
              username: "jump-user",
              password: "jump-secret",
              forwardType: "local",
            },
          },
        ],
      };
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "list_rdp_sessions") return [];
        if (cmd === "detect_keyboard_layout") return 0x0409;
        if (cmd === "connect_ssh") return "ssh-path-session";
        if (cmd === "setup_rdp_tunnel") {
          return { tunnel_id: "rdp-path-tunnel", local_port: 43189 };
        }
        if (cmd === "connect_rdp") return "rdp-session-123";
        return undefined;
      });

      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("connect_ssh", {
          config: expect.objectContaining({
            host: "bastion.example.test",
            port: 2200,
            username: "jump-user",
            password: "jump-secret",
            proxy_config: expect.objectContaining({
              proxy_type: "socks5",
              host: "proxy.example.test",
              port: 1080,
              password: "proxy-secret",
            }),
          }),
        });
        expect(mockInvoke).toHaveBeenCalledWith(
          "setup_rdp_tunnel",
          expect.objectContaining({
            sessionId: "ssh-path-session",
            config: expect.objectContaining({
              local_port: 0,
              remote_rdp_host: "192.168.1.100",
              remote_rdp_port: 3389,
            }),
          }),
        );
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.objectContaining({
            host: "127.0.0.1",
            port: 43189,
            targetHost: "192.168.1.100",
            targetPort: 3389,
          }),
        );
      });
    });

    it("isolates concurrent same-destination RDP tunnels with ephemeral ports and independent cleanup", async () => {
      (mockConnection as any).security = {
        tunnelChain: [
          {
            id: "shared-bastion",
            type: "ssh-tunnel",
            enabled: true,
            sshTunnel: {
              host: "bastion.example.test",
              port: 2200,
              username: "fixture-user",
              password: "SYNTHETIC_SSH_PASSWORD",
              forwardType: "local",
            },
          },
        ],
      };
      const allocations = [
        {
          sshSessionId: "same-target-ssh-1",
          tunnel_id: "same-target-tunnel-1",
          local_port: 43189,
          backendSessionId: "same-target-rdp-1",
        },
        {
          sshSessionId: "same-target-ssh-2",
          tunnel_id: "same-target-tunnel-2",
          local_port: 43190,
          backendSessionId: "same-target-rdp-2",
        },
      ];
      const finishSetup = new Map<string, () => void>();
      let sshCount = 0;
      mockInvoke.mockImplementation(async (command: string, args?: unknown) => {
        const params = args as
          { sessionId?: string; port?: number } | undefined;
        if (command === "list_rdp_sessions") return [];
        if (command === "detect_keyboard_layout") return 0x0409;
        if (command === "connect_ssh")
          return allocations[sshCount++].sshSessionId;
        if (command === "setup_rdp_tunnel") {
          const allocation = allocations.find(
            (item) => item.sshSessionId === params?.sessionId,
          );
          if (!allocation) throw new Error("Unexpected synthetic SSH owner");
          return new Promise<{ tunnel_id: string; local_port: number }>(
            (resolve) => {
              finishSetup.set(allocation.sshSessionId, () =>
                resolve({
                  tunnel_id: allocation.tunnel_id,
                  local_port: allocation.local_port,
                }),
              );
            },
          );
        }
        if (command === "connect_rdp") {
          const allocation = allocations.find(
            (item) => item.local_port === params?.port,
          );
          if (!allocation)
            throw new Error("RDP did not use a returned tunnel port");
          return allocation.backendSessionId;
        }
        return undefined;
      });
      const firstSession = { ...mockSession, id: "same-target-session-1" };
      const secondSession = { ...mockSession, id: "same-target-session-2" };
      const first = renderHook(() => useRDPClient(firstSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(finishSetup.has(allocations[0].sshSessionId)).toBe(true),
      );
      const second = renderHook(() => useRDPClient(secondSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() => expect(finishSetup.size).toBe(2));

      expect(sshCount).toBe(2);
      const setupCalls = mockInvoke.mock.calls.filter(
        ([command]) => command === "setup_rdp_tunnel",
      );
      expect(setupCalls).toHaveLength(2);
      for (const allocation of allocations) {
        expect(mockInvoke).toHaveBeenCalledWith("setup_rdp_tunnel", {
          sessionId: allocation.sshSessionId,
          config: expect.objectContaining({
            local_port: 0,
            bind_interface: "127.0.0.1",
            remote_rdp_host: mockConnection.hostname,
            remote_rdp_port: mockConnection.port,
          }),
        });
      }
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "connect_rdp"),
      ).toBe(false);

      // Both setups are in flight. Complete them out of order to catch shared
      // destination/port bookkeeping leaking one session's listener to another.
      await act(async () => {
        finishSetup.get(allocations[1].sshSessionId)!();
      });
      await waitFor(() =>
        expect(second.result.current.rdpSessionId).toBe(
          allocations[1].backendSessionId,
        ),
      );
      expect(first.result.current.rdpSessionId).toBeNull();
      await act(async () => {
        finishSetup.get(allocations[0].sshSessionId)!();
      });
      await waitFor(() =>
        expect(first.result.current.rdpSessionId).toBe(
          allocations[0].backendSessionId,
        ),
      );
      const connectCalls = mockInvoke.mock.calls.filter(
        ([command]) => command === "connect_rdp",
      );
      expect(connectCalls).toHaveLength(2);
      expect(
        connectCalls.map(([, args]) => (args as { port: number }).port),
      ).toEqual([43190, 43189]);
      for (const allocation of allocations) {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.objectContaining({
            host: "127.0.0.1",
            port: allocation.local_port,
            targetHost: mockConnection.hostname,
            targetPort: mockConnection.port,
          }),
        );
      }

      await act(async () => {
        expect(await first.result.current.handleDisconnect()).toBe(true);
      });
      expect(mockInvoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: allocations[0].backendSessionId,
      });
      expect(mockInvoke).toHaveBeenCalledWith("stop_rdp_tunnel", {
        tunnelId: allocations[0].tunnel_id,
      });
      expect(mockInvoke).toHaveBeenCalledWith("disconnect_ssh", {
        sessionId: allocations[0].sshSessionId,
      });
      expect(mockInvoke).not.toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: allocations[1].backendSessionId,
      });
      expect(mockInvoke).not.toHaveBeenCalledWith("stop_rdp_tunnel", {
        tunnelId: allocations[1].tunnel_id,
      });
      expect(mockInvoke).not.toHaveBeenCalledWith("disconnect_ssh", {
        sessionId: allocations[1].sshSessionId,
      });
      expect(second.result.current.rdpSessionId).toBe(
        allocations[1].backendSessionId,
      );

      await act(async () => {
        expect(await second.result.current.handleDisconnect()).toBe(true);
      });
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) => command === "stop_rdp_tunnel",
        ),
      ).toEqual(
        allocations.map((allocation) => [
          "stop_rdp_tunnel",
          { tunnelId: allocation.tunnel_id },
        ]),
      );
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) => command === "disconnect_ssh",
        ),
      ).toEqual(
        allocations.map((allocation) => [
          "disconnect_ssh",
          { sessionId: allocation.sshSessionId },
        ]),
      );
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) => command === "disconnect_rdp",
        ),
      ).toEqual(
        allocations.map((allocation) => [
          "disconnect_rdp",
          { sessionId: allocation.backendSessionId },
        ]),
      );
      first.unmount();
      second.unmount();
    });

    it("blocks proxy-only RDP paths instead of bypassing them", async () => {
      (mockConnection as any).security = {
        tunnelChain: [
          {
            id: "proxy-only",
            type: "proxy",
            enabled: true,
            proxy: {
              proxyType: "socks5",
              host: "proxy.example.test",
              port: 1080,
            },
          },
        ],
      };

      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(screen.getByText("Connection Failed")).toBeInTheDocument();
      });
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "connect_rdp"),
      ).toBe(false);
      expect(
        mockInvoke.mock.calls.some(([command]) => command === "connect_ssh"),
      ).toBe(false);
    });

    it("should display connecting status initially", () => {
      renderWithProviders(mockSession);
      expect(
        screen.getByText("Connecting to RDP server..."),
      ).toBeInTheDocument();
      expect(
        document.querySelector(
          'button[data-tooltip="Sign out remote session"]',
        ),
      ).toBeDisabled();
    });

    it("enables desktop controls when the backend emits a connected event", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      // Simulate backend connected event
      emitStatus(
        "connected",
        "Connected (1920x1080)",
        "rdp-session-123",
        1920,
        1080,
      );

      await waitFor(() => {
        expectConnectedDesktop();
      });
    });

    it("publishes a terminal session row before asynchronous disconnect cleanup", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      mockInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
        if (cmd === "release_vpn_leases") {
          return Promise.resolve({
            owner_id: (args as { ownerId: string }).ownerId,
            released: [],
            errors: [],
          });
        }
        return fallbackInvoke!(cmd, args);
      });
      const view = renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });
      const actorA = [...connectionContextMocks.dispatch.mock.calls]
        .reverse()
        .map(([action]) => action.payload as ConnectionSession)
        .find((updated) => updated.backendSessionId === "rdp-session-123")!;
      const multiBindingSession: ConnectionSession = {
        ...actorA,
        status: "connected",
        vpnLeaseOwnerId: "owner-a",
        vpnLeaseOwnerIds: ["owner-a", "owner-c"],
        vpnLeaseBindings: [
          {
            ownerId: "owner-a",
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
            status: "active",
          },
          {
            ownerId: "owner-c",
            backendSessionId: "rdp-session-older",
            protocol: "rdp",
            status: "cleanup-pending",
          },
        ],
      };
      await act(async () => {
        view.rerender(
          <ToastProvider>
            <ConnectionProvider>
              <RDPClient session={multiBindingSession} />
            </ConnectionProvider>
          </ToastProvider>,
        );
        await Promise.resolve();
      });
      connectionContextMocks.dispatch.mockClear();

      emitStatus("disconnected", "Session ended", "rdp-session-123");

      expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          id: mockSession.id,
          status: "disconnected",
          backendSessionId: undefined,
        }),
      });
      expect(screen.getByText("Disconnected")).toBeInTheDocument();

      const terminalPayload = connectionContextMocks.dispatch.mock.calls
        .map(([action]) => action)
        .find(
          (action) =>
            action.type === "UPDATE_SESSION" &&
            action.payload.status === "disconnected" &&
            action.payload.backendSessionId == null,
        )?.payload as ConnectionSession;
      const terminalRevision = terminalPayload.lifecycleRevision!;
      const terminalGeneration = terminalPayload.lifecycleActorGeneration!;
      const terminalWriter = terminalPayload.lifecycleWriterId!;
      expect(terminalRevision).toBeGreaterThan(0);
      expect(terminalGeneration).toBeGreaterThan(0);
      expect(terminalWriter).toBeTruthy();
      expect(terminalPayload.lifecycleActorReservationId).toBeUndefined();
      expect(terminalPayload.vpnLeaseBindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ownerId: "owner-a",
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
            status: "backend-closed",
          }),
          expect.objectContaining({
            ownerId: "owner-c",
            backendSessionId: "rdp-session-older",
            protocol: "rdp",
            status: "cleanup-pending",
          }),
        ]),
      );

      const reducerResult = mergeLocalSessionUpdate(
        {
          ...mockSession,
          status: "connected",
          backendSessionId: "rdp-session-123",
          lifecycleRevision: terminalRevision - 1,
          lifecycleActorGeneration: terminalGeneration - 1,
          lifecycleWriterId: terminalWriter,
        },
        terminalPayload,
      );
      expect(reducerResult.status).toBe("disconnected");
      expect(reducerResult.backendSessionId).toBeUndefined();
      expect(reducerResult.lifecycleRevision).toBe(terminalRevision);
    });

    it("correlates and releases a legacy owner-only lease from a private terminal cleanup seed", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      mockInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
        if (cmd === "release_vpn_leases") {
          return Promise.resolve({
            owner_id: (args as { ownerId: string }).ownerId,
            released: [],
            errors: [],
          });
        }
        return fallbackInvoke!(cmd, args);
      });
      const view = renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });

      const legacyOwnerSession: ConnectionSession = {
        ...mockSession,
        status: "connected",
        backendSessionId: "rdp-session-123",
        vpnLeaseOwnerId: "legacy-owner-only",
        vpnLeaseOwnerIds: ["legacy-owner-only"],
      };
      await act(async () => {
        view.rerender(
          <ToastProvider>
            <ConnectionProvider>
              <RDPClient session={legacyOwnerSession} />
            </ConnectionProvider>
          </ToastProvider>,
        );
        await Promise.resolve();
      });
      connectionContextMocks.dispatch.mockClear();

      emitStatus("disconnected", "Session ended", "rdp-session-123");

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("release_vpn_leases", {
          ownerId: "legacy-owner-only",
        });
      });
      const terminalUpdates = connectionContextMocks.dispatch.mock.calls
        .filter(([action]) => action.type === "UPDATE_SESSION")
        .map(([action]) => action.payload as ConnectionSession);
      expect(terminalUpdates.length).toBeGreaterThan(0);
      expect(
        terminalUpdates.every((updated) => updated.backendSessionId == null),
      ).toBe(true);
    });

    it("keeps ambiguous legacy terminal owners visible and fails closed", async () => {
      const view = renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });

      const actorA = [...connectionContextMocks.dispatch.mock.calls]
        .reverse()
        .map(([action]) => action.payload as ConnectionSession)
        .find((updated) => updated.backendSessionId === "rdp-session-123")!;
      const ambiguousOwnerSession: ConnectionSession = {
        ...actorA,
        status: "connected",
        vpnLeaseOwnerId: "bound-owner",
        vpnLeaseOwnerIds: [
          "bound-owner",
          "legacy-owner-one",
          "legacy-owner-two",
        ],
        vpnLeaseBindings: [
          {
            ownerId: "bound-owner",
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
            status: "active",
          },
        ],
      };
      await act(async () => {
        view.rerender(
          <ToastProvider>
            <ConnectionProvider>
              <RDPClient session={ambiguousOwnerSession} />
            </ConnectionProvider>
          </ToastProvider>,
        );
        await Promise.resolve();
      });
      connectionContextMocks.dispatch.mockClear();
      mockInvoke.mockClear();

      emitStatus("disconnected", "Session ended", "rdp-session-123");

      const terminalPayload = connectionContextMocks.dispatch.mock.calls
        .map(([action]) => action.payload as ConnectionSession)
        .find(
          (payload) =>
            payload?.status === "disconnected" &&
            payload.backendSessionId == null,
        )!;
      expect(terminalPayload.vpnLeaseOwnerIds).toEqual(
        expect.arrayContaining([
          "bound-owner",
          "legacy-owner-one",
          "legacy-owner-two",
        ]),
      );
      expect(terminalPayload.vpnLeaseBindings).toEqual([
        expect.objectContaining({
          ownerId: "bound-owner",
          backendSessionId: "rdp-session-123",
          protocol: "rdp",
          status: "backend-closed",
        }),
      ]);
      await waitFor(() => {
        expect(connectionContextMocks.dispatch).toHaveBeenCalledWith({
          type: "UPDATE_SESSION",
          payload: expect.objectContaining({
            status: "error",
            backendSessionId: undefined,
            errorMessage: expect.stringMatching(
              /multiple uncorrelated lease owners/i,
            ),
            vpnLeaseOwnerIds: expect.arrayContaining([
              "bound-owner",
              "legacy-owner-one",
              "legacy-owner-two",
            ]),
          }),
        });
      });
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "release_vpn_leases",
        expect.anything(),
      );
    });

    it("cleans stale actor A without terminalizing replacement B", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      mockInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
        if (cmd === "release_vpn_leases") {
          return Promise.resolve({
            owner_id: (args as { ownerId: string }).ownerId,
            released: [],
            errors: [],
          });
        }
        return fallbackInvoke!(cmd, args);
      });
      const view = renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });

      const actorA = [...connectionContextMocks.dispatch.mock.calls]
        .reverse()
        .map(([action]) => action.payload as ConnectionSession)
        .find((updated) => updated.backendSessionId === "rdp-session-123")!;
      const actorAWithOwner: ConnectionSession = {
        ...actorA,
        status: "connected",
        vpnLeaseOwnerId: "stale-owner",
        vpnLeaseOwnerIds: ["stale-owner"],
        vpnLeaseBindings: [
          {
            ownerId: "stale-owner",
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
            status: "active",
          },
        ],
      };
      await act(async () => {
        view.rerender(
          <ToastProvider>
            <ConnectionProvider>
              <RDPClient session={actorAWithOwner} />
            </ConnectionProvider>
          </ToastProvider>,
        );
        await Promise.resolve();
      });
      const replacementB = advanceSessionLifecycleAuthority(
        {
          ...actorAWithOwner,
          status: "connected",
          backendSessionId: "rdp-session-replacement",
          vpnLeaseOwnerId: "replacement-owner",
          vpnLeaseOwnerIds: ["replacement-owner"],
          vpnLeaseBindings: [
            {
              ownerId: "replacement-owner",
              backendSessionId: "rdp-session-replacement",
              protocol: "rdp",
              status: "active",
            },
          ],
        },
        "replacement-writer",
      );
      await act(async () => {
        view.rerender(
          <ToastProvider>
            <ConnectionProvider>
              <RDPClient session={replacementB} />
            </ConnectionProvider>
          </ToastProvider>,
        );
        await Promise.resolve();
      });
      connectionContextMocks.dispatch.mockClear();
      mockInvoke.mockClear();

      emitStatus("disconnected", "Stale actor ended", "rdp-session-123");

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("release_vpn_leases", {
          ownerId: "stale-owner",
        });
      });
      await waitFor(() => {
        expect(
          connectionContextMocks.dispatch.mock.calls.some(
            ([action]) =>
              action.type === "UPDATE_SESSION" &&
              action.payload.vpnLeaseReleaseTombstones?.some(
                (proof: { ownerId: string }) => proof.ownerId === "stale-owner",
              ),
          ),
        ).toBe(true);
      });
      const terminalUpdates = connectionContextMocks.dispatch.mock.calls
        .filter(([action]) => action.type === "UPDATE_SESSION")
        .map(([action]) => action.payload as ConnectionSession);
      const reducerResult = terminalUpdates.reduce(
        (current, update) => mergeLocalSessionUpdate(current, update),
        replacementB,
      );
      expect(terminalUpdates.length).toBeGreaterThan(0);
      expect(
        terminalUpdates.every(
          (updated) =>
            updated.lifecycleActorGeneration ===
              actorAWithOwner.lifecycleActorGeneration &&
            updated.lifecycleWriterId === actorAWithOwner.lifecycleWriterId,
        ),
      ).toBe(true);
      expect(
        terminalUpdates.some(
          (updated) =>
            updated.status === "disconnected" ||
            updated.backendSessionId == null,
        ),
      ).toBe(false);
      expect(reducerResult.status).toBe("connected");
      expect(reducerResult.backendSessionId).toBe("rdp-session-replacement");
      expect(reducerResult.lifecycleActorGeneration).toBe(
        replacementB.lifecycleActorGeneration,
      );
      expect(reducerResult.vpnLeaseReleaseTombstones).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ownerId: "stale-owner",
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
          }),
        ]),
      );
      expectConnectedDesktop();
    });

    it("does not let deferred terminal cleanup overwrite a replacement lifecycle actor", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      let resolveRelease!: (result: {
        owner_id: string;
        released: never[];
        errors: never[];
      }) => void;
      const deferredRelease = new Promise<{
        owner_id: string;
        released: never[];
        errors: never[];
      }>((resolve) => {
        resolveRelease = resolve;
      });
      mockInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
        if (cmd === "release_vpn_leases") return deferredRelease;
        return fallbackInvoke!(cmd, args);
      });
      const view = renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });

      const closingActor: ConnectionSession = {
        ...mockSession,
        status: "connected",
        backendSessionId: "rdp-session-123",
        vpnLeaseOwnerId: "closing-owner",
        vpnLeaseOwnerIds: ["closing-owner"],
      };
      await act(async () => {
        view.rerender(
          <ToastProvider>
            <ConnectionProvider>
              <RDPClient session={closingActor} />
            </ConnectionProvider>
          </ToastProvider>,
        );
        await Promise.resolve();
      });
      emitStatus("disconnected", "Session ended", "rdp-session-123");
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("release_vpn_leases", {
          ownerId: "closing-owner",
        });
      });

      const terminalEpoch = connectionContextMocks.dispatch.mock.calls
        .filter(([action]) => action.type === "UPDATE_SESSION")
        .map(([action]) => action.payload as ConnectionSession)
        .find(
          (updated) =>
            updated.status === "disconnected" &&
            updated.backendSessionId == null,
        )!;
      const replacementActor: ConnectionSession = {
        ...mockSession,
        status: "connected",
        backendSessionId: "rdp-session-replacement",
        lifecycleActorGeneration: terminalEpoch.lifecycleActorGeneration! + 1,
        lifecycleWriterId: "replacement-writer",
        lifecycleRevision: terminalEpoch.lifecycleRevision! + 1,
      };
      connectionContextMocks.dispatch.mockClear();

      await act(async () => {
        resolveRelease({
          owner_id: "closing-owner",
          released: [],
          errors: [],
        });
        await deferredRelease;
        await Promise.resolve();
        await Promise.resolve();
      });

      const lateCleanupPayloads = connectionContextMocks.dispatch.mock.calls
        .filter(([action]) => action.type === "UPDATE_SESSION")
        .map(([action]) => action.payload as ConnectionSession);
      const lateCleanupPayload =
        lateCleanupPayloads[lateCleanupPayloads.length - 1]!;
      expect(lateCleanupPayload.lifecycleActorGeneration).toBe(
        terminalEpoch.lifecycleActorGeneration,
      );
      expect(lateCleanupPayload.lifecycleRevision).toBeGreaterThan(
        terminalEpoch.lifecycleRevision!,
      );
      expect(lateCleanupPayload.vpnLeaseReleaseTombstones).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ownerId: "closing-owner",
            backendSessionId: "rdp-session-123",
            protocol: "rdp",
          }),
        ]),
      );

      // Simulate the real context having accepted a reconnect before this hook
      // receives the rerender. The reducer rejects the older terminal epoch.
      const reducerResult = mergeLocalSessionUpdate(
        replacementActor,
        lateCleanupPayload,
      );
      expect(reducerResult.backendSessionId).toBe("rdp-session-replacement");
      expect(reducerResult.status).toBe("connected");
      expect(reducerResult.lifecycleActorGeneration).toBe(
        replacementActor.lifecycleActorGeneration,
      );
      expect(reducerResult.vpnLeaseReleaseTombstones).toEqual(
        lateCleanupPayload.vpnLeaseReleaseTombstones,
      );
    });

    it("should display error status when backend emits error event", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("error", "Authentication failed", "rdp-session-123");

      await waitFor(() => {
        expect(screen.getByTestId("rdp-error-screen")).toBeInTheDocument();
        expect(screen.getAllByText("Authentication failed")).not.toHaveLength(
          0,
        );
        expect(
          document.querySelector(
            'button[data-tooltip="Sign out remote session"]',
          ),
        ).toBeDisabled();
      });
    });

    it("should display error when connect_rdp command fails", async () => {
      // list_rdp_sessions returns empty (no existing session),
      // detect_keyboard_layout succeeds, then connect_rdp rejects.
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "list_rdp_sessions") return [];
        if (cmd === "detect_keyboard_layout") return 0x0409;
        if (cmd === "connect_rdp") throw new Error("RDP connection failed");
        return "rdp-session-123";
      });

      renderWithProviders(mockSession);

      await waitFor(
        () => {
          expect(screen.getByText("Connection Failed")).toBeInTheDocument();
        },
        { timeout: 5000 },
      );
    });
  });

  describe("Canvas Rendering", () => {
    it("should render canvas element", () => {
      renderWithProviders(mockSession);
      const canvas = document.querySelector("canvas");
      expect(canvas).toBeInTheDocument();
    });

    // React's root wheel listener is passive, so a React `onWheel` cannot call
    // preventDefault(): the browser would warn and scroll the canvas container
    // while the same wheel tick is forwarded to the remote desktop.
    it("registers the canvas wheel listener as non-passive", async () => {
      const registrations: { target: EventTarget; options: unknown }[] = [];
      const original = HTMLCanvasElement.prototype.addEventListener;
      const spy = vi
        .spyOn(HTMLCanvasElement.prototype, "addEventListener")
        .mockImplementation(function (
          this: HTMLCanvasElement,
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ) {
          if (type === "wheel") registrations.push({ target: this, options });
          return original.call(this, type, listener, options);
        } as typeof HTMLCanvasElement.prototype.addEventListener);

      try {
        renderWithProviders(mockSession);
        await waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith(
            "connect_rdp",
            expect.any(Object),
          );
        });
        emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
        await waitFor(() => {
          expectConnectedDesktop();
        });

        const canvas = screen.getByTestId("rdp-canvas") as HTMLCanvasElement;
        const registration = registrations.find(
          (entry) => entry.target === canvas,
        );
        expect(registration).toBeDefined();
        expect(registration!.options).toEqual({ passive: false });

        vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
          left: 0,
          top: 0,
          right: 1000,
          bottom: 1000,
          width: 1000,
          height: 1000,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        });
        mockInvoke.mockClear();

        const event = new WheelEvent("wheel", {
          clientX: 500,
          clientY: 500,
          deltaY: -120,
          bubbles: true,
          cancelable: true,
        });
        await act(async () => {
          canvas.dispatchEvent(event);
        });

        expect(event.defaultPrevented).toBe(true);
        await waitFor(() => {
          const inputCalls = mockInvoke.mock.calls.filter(
            ([command]) => command === "rdp_send_input",
          );
          expect(inputCalls).toHaveLength(1);
          expect(
            (inputCalls[0][1] as { events: unknown[] }).events[0],
          ).toMatchObject({
            type: "Wheel",
            delta: 120,
            horizontal: false,
          });
        });
      } finally {
        spy.mockRestore();
      }
    });

    it("should expose an accessible canvas label and release shortcut", () => {
      renderWithProviders(mockSession);

      const canvas = screen.getByTestId("rdp-canvas");
      expect(canvas).toHaveAttribute(
        "aria-label",
        "Remote desktop session to 192.168.1.100. Press Ctrl+Alt+End to release keyboard focus.",
      );
      expect(canvas).toHaveAttribute("aria-keyshortcuts", "Control+Alt+End");
    });

    it("should set canvas dimensions from desktop size event", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      await act(async () => {
        emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      });

      await waitFor(() => {
        const canvas = document.querySelector("canvas") as HTMLCanvasElement;
        expect(canvas.width).toBe(1920);
        expect(canvas.height).toBe(1080);
      });
    });

    it("rejects fullscreen letterbox input and maps every pointer handler to contained content", async () => {
      (mockConnection as any).rdpSettings = {
        display: {
          width: 1920,
          height: 1080,
          resizeToWindow: false,
          smartSizing: true,
        },
      };
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });

      fireEvent.click(
        document.querySelector('[data-tooltip="Fullscreen"]') as HTMLElement,
      );
      const canvas = screen.getByTestId("rdp-canvas") as HTMLCanvasElement;
      await waitFor(() => expect(canvas).toHaveClass("max-h-full"));
      vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        right: 1000,
        bottom: 1000,
        width: 1000,
        height: 1000,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      mockInvoke.mockClear();

      fireEvent.mouseMove(canvas, { clientX: 500, clientY: 100 });
      fireEvent.mouseDown(canvas, {
        button: 0,
        clientX: 500,
        clientY: 900,
      });
      fireEvent.mouseUp(canvas, {
        button: 0,
        clientX: 500,
        clientY: 100,
      });
      fireEvent.wheel(canvas, {
        clientX: 500,
        clientY: 900,
        deltaY: -120,
      });
      await act(async () => Promise.resolve());
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "rdp_send_input",
        expect.anything(),
      );

      const expectOnlyInputEvent = async (
        expected: Record<string, unknown>,
      ) => {
        await waitFor(() => {
          const inputCalls = mockInvoke.mock.calls.filter(
            ([command]) => command === "rdp_send_input",
          );
          expect(inputCalls).toHaveLength(1);
          expect(inputCalls[0][1]).toMatchObject({
            sessionId: "rdp-session-123",
            events: [expected],
          });
        });
        mockInvoke.mockClear();
      };

      fireEvent.mouseMove(canvas, { clientX: 500, clientY: 500 });
      await expectOnlyInputEvent({ type: "MouseMove", x: 960, y: 540 });

      fireEvent.mouseDown(canvas, {
        button: 0,
        clientX: 500,
        clientY: 500,
      });
      await expectOnlyInputEvent({
        type: "MouseButton",
        x: 960,
        y: 540,
        pressed: true,
      });

      fireEvent.mouseUp(canvas, {
        button: 0,
        clientX: 500,
        clientY: 500,
      });
      await expectOnlyInputEvent({
        type: "MouseButton",
        x: 960,
        y: 540,
        pressed: false,
      });

      fireEvent.wheel(canvas, {
        clientX: 500,
        clientY: 500,
        deltaY: -120,
      });
      await expectOnlyInputEvent({
        type: "Wheel",
        x: 960,
        y: 540,
        horizontal: false,
      });
    });

    it("should request backend desktop resize when the connected container changes size", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      await waitFor(() => {
        expectConnectedDesktop();
      });

      await act(async () => {
        MockResizeObserver.emitAll(1280, 720);
      });

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("rdp_set_desktop_size", {
          sessionId: "rdp-session-123",
          width: 1280,
          height: 720,
        });
      });
    });

    it("uses the embedded viewport for initial adaptive resolution and bounds the canvas", async () => {
      (mockConnection as any).rdpSettings = {
        performance: { frontendRenderer: "canvas2d" },
        display: {
          width: 1920,
          height: 1080,
          resizeToWindow: true,
          smartSizing: true,
        },
      };
      const widthSpy = vi
        .spyOn(HTMLElement.prototype, "clientWidth", "get")
        .mockReturnValue(1280);
      const heightSpy = vi
        .spyOn(HTMLElement.prototype, "clientHeight", "get")
        .mockReturnValue(720);

      try {
        renderWithProviders(mockSession);

        await waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith(
            "connect_rdp",
            expect.objectContaining({
              width: 1280,
              height: 720,
              rdpSettings: expect.objectContaining({
                display: expect.objectContaining({
                  resizeToWindow: true,
                  smartSizing: false,
                }),
              }),
            }),
          );
        });

        const viewport = screen.getByTestId("rdp-canvas-viewport");
        const canvas = screen.getByTestId("rdp-canvas");
        expect(viewport).toHaveAttribute("data-resolution-mode", "adaptive");
        expect(viewport).toHaveClass("w-full", "min-w-0", "max-w-full");
        expect(viewport).toHaveStyle({ overflow: "hidden" });
        expect(canvas.style.width).not.toBe("100%");
        expect(canvas.style.height).not.toBe("100%");
        expect(canvas).toHaveStyle({ boxSizing: "border-box" });
      } finally {
        widthSpy.mockRestore();
        heightSpy.mockRestore();
      }
    });

    it("keeps fixed resolution independent from viewport resize observations", async () => {
      (mockConnection as any).rdpSettings = {
        performance: { frontendRenderer: "canvas2d" },
        display: {
          width: 1600,
          height: 900,
          resizeToWindow: false,
          smartSizing: false,
        },
      };
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.objectContaining({ width: 1600, height: 900 }),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1600, 900);
      await waitFor(() => {
        expect(screen.getByTestId("rdp-canvas")).toHaveAttribute(
          "width",
          "1600",
        );
      });
      mockInvoke.mockClear();

      act(() => {
        MockResizeObserver.emitAll(1024, 640);
      });
      await act(async () => Promise.resolve());

      expect(mockInvoke).not.toHaveBeenCalledWith(
        "rdp_set_desktop_size",
        expect.anything(),
      );
      expect(screen.getByTestId("rdp-canvas-viewport")).toHaveAttribute(
        "data-resolution-mode",
        "fixed",
      );
      expect(screen.getByTestId("rdp-canvas")).toHaveAttribute("width", "1600");
    });

    it("debounces adaptive resize requests and waits for negotiated status dimensions", async () => {
      const resizeCalls = () =>
        mockInvoke.mock.calls.filter(
          ([name]) => name === "rdp_set_desktop_size",
        );
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expectConnectedDesktop();
      });
      mockInvoke.mockClear();
      vi.useFakeTimers();

      try {
        act(() => {
          MockResizeObserver.emitAll(1400, 800);
          MockResizeObserver.emitAll(1280, 720);
          vi.advanceTimersByTime(149);
        });
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "rdp_set_desktop_size",
          expect.anything(),
        );

        await act(async () => {
          vi.advanceTimersByTime(1);
          await Promise.resolve();
        });
        expect(resizeCalls()).toHaveLength(1);
        expect(mockInvoke).toHaveBeenCalledWith("rdp_set_desktop_size", {
          sessionId: "rdp-session-123",
          width: 1280,
          height: 720,
        });

        // A write receipt does not confirm negotiation. The canvas keeps the last
        // negotiated size until the backend completes RDP reactivation.
        expect(screen.getByTestId("rdp-canvas")).toHaveAttribute(
          "width",
          "1920",
        );
        expect(screen.getByTestId("rdp-canvas")).toHaveStyle({
          width: "1920px",
          height: "1080px",
        });
        emitStatus("connected", "Reconnected", "rdp-session-123", 1280, 720);
        expect(screen.getByTestId("rdp-canvas")).toHaveAttribute(
          "width",
          "1280",
        );
        expect(screen.getByTestId("rdp-canvas")).toHaveStyle({
          width: "1280px",
          height: "720px",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps negotiated pixel geometry after unavailable resize and permits a later layout retry", async () => {
      renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() =>
        expect(screen.getByTestId("rdp-canvas")).toHaveAttribute(
          "width",
          "1920",
        ),
      );
      const fallback = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((cmd, args) =>
        cmd === "rdp_set_desktop_size"
          ? Promise.reject(new Error("Display Control is not available"))
          : fallback(cmd, args),
      );
      mockInvoke.mockClear();
      act(() => MockResizeObserver.emitAll(1280, 720));
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("rdp_set_desktop_size", {
          sessionId: "rdp-session-123",
          width: 1280,
          height: 720,
        }),
      );
      await waitFor(() =>
        expect(
          screen.getByText(
            "Remote desktop resize could not be confirmed. Showing the last negotiated resolution.",
          ),
        ).toBeInTheDocument(),
      );
      expect(screen.getByTestId("rdp-canvas")).toHaveStyle({
        width: "1920px",
        height: "1080px",
      });
      mockInvoke.mockImplementation(fallback);
      mockInvoke.mockClear();
      act(() => MockResizeObserver.emitAll(1280, 720));
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("rdp_set_desktop_size", {
          sessionId: "rdp-session-123",
          width: 1280,
          height: 720,
        }),
      );
      // No server status yet: even a successful transport write cannot resize
      // or stretch the old pixels to look like a completed desktop resize.
      expect(screen.getByTestId("rdp-canvas")).toHaveStyle({
        width: "1920px",
        height: "1080px",
      });
    });

    it.each(["written", "unavailable"])(
      "serializes a corrective fixed resize behind an adaptive request that becomes %s",
      async (outcome) => {
        const resizeCalls = () =>
          mockInvoke.mock.calls.filter(
            ([name]) => name === "rdp_set_desktop_size",
          );
        const view = renderWithProviders(mockSession);

        await waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith(
            "connect_rdp",
            expect.any(Object),
          );
        });
        emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
        await waitFor(() => {
          expectConnectedDesktop();
        });
        const fallbackInvoke = mockInvoke.getMockImplementation();
        let resolveAdaptive!: () => void;
        let rejectAdaptive!: (error: Error) => void;
        const adaptiveResize = new Promise<void>((resolve, reject) => {
          resolveAdaptive = resolve;
          rejectAdaptive = reject;
        });
        mockInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
          if (cmd === "rdp_set_desktop_size") {
            const width = (args as { width: number }).width;
            if (width === 1200) {
              return adaptiveResize.then(() => ({ width: 1200, height: 700 }));
            }
            return Promise.resolve(args);
          }
          return fallbackInvoke!(cmd, args);
        });
        mockInvoke.mockClear();
        vi.useFakeTimers();

        try {
          await act(async () => {
            MockResizeObserver.emitAll(1200, 700);
            vi.advanceTimersByTime(150);
            await Promise.resolve();
          });
          expect(resizeCalls()).toHaveLength(1);
          expect(resizeCalls()[0]).toEqual([
            "rdp_set_desktop_size",
            {
              sessionId: "rdp-session-123",
              width: 1200,
              height: 700,
            },
          ]);

          (mockConnection as any).rdpSettings = {
            performance: { frontendRenderer: "canvas2d" },
            display: {
              width: 1600,
              height: 900,
              resizeToWindow: false,
              smartSizing: false,
            },
          };
          await act(async () => {
            view.rerender(
              <ToastProvider>
                <ConnectionProvider>
                  <RDPClient session={mockSession} />
                </ConnectionProvider>
              </ToastProvider>,
            );
            await Promise.resolve();
          });

          // Fixed is queued, not sent concurrently with the adaptive request.
          expect(resizeCalls()).toHaveLength(1);
          await act(async () => {
            if (outcome === "written") resolveAdaptive();
            else
              rejectAdaptive(new Error("old adaptive request is unavailable"));
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
          });
          expect(resizeCalls()[1]).toEqual([
            "rdp_set_desktop_size",
            {
              sessionId: "rdp-session-123",
              width: 1600,
              height: 900,
            },
          ]);
          expect(
            screen.queryByText(
              "Remote desktop resize could not be confirmed. Showing the last negotiated resolution.",
            ),
          ).not.toBeInTheDocument();
          expect(screen.getByTestId("rdp-canvas-viewport")).toHaveAttribute(
            "data-resolution-mode",
            "fixed",
          );

          // Width/height changes in fixed mode are effect dependencies and queue
          // a new fixed request without requiring a mode toggle.
          (mockConnection as any).rdpSettings = {
            performance: { frontendRenderer: "canvas2d" },
            display: {
              width: 1366,
              height: 768,
              resizeToWindow: false,
              smartSizing: false,
            },
          };
          await act(async () => {
            view.rerender(
              <ToastProvider>
                <ConnectionProvider>
                  <RDPClient session={mockSession} />
                </ConnectionProvider>
              </ToastProvider>,
            );
            await Promise.resolve();
            await Promise.resolve();
          });
          expect(resizeCalls()[2]).toEqual([
            "rdp_set_desktop_size",
            {
              sessionId: "rdp-session-123",
              width: 1366,
              height: 768,
            },
          ]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("should release canvas focus on Ctrl+Alt+End without sending input", () => {
      renderWithProviders(mockSession);

      const canvas = screen.getByTestId("rdp-canvas") as HTMLCanvasElement;
      canvas.focus();
      expect(document.activeElement).toBe(canvas);

      fireEvent.keyDown(canvas, {
        key: "End",
        code: "End",
        ctrlKey: true,
        altKey: true,
      });

      expect(document.activeElement).not.toBe(canvas);
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "rdp_send_input",
        expect.anything(),
      );
    });
  });

  describe("UI Controls", () => {
    it("should render control buttons", () => {
      renderWithProviders(mockSession);
      expect(
        document.querySelector('[data-tooltip="Fullscreen"]'),
      ).toBeInTheDocument();
      expect(
        document.querySelector('[data-tooltip="RDP Settings"]'),
      ).toBeInTheDocument();
    });

    it("should toggle fullscreen mode", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      await waitFor(() => {
        expectConnectedDesktop();
      });

      const fullscreenButton = document.querySelector(
        '[data-tooltip="Fullscreen"]',
      ) as HTMLElement;
      const resizeListener = vi.fn();
      window.addEventListener("resize", resizeListener);
      fireEvent.click(fullscreenButton);

      const canvas = screen.getByTestId("rdp-canvas");
      await waitFor(() => {
        expect(canvas).toHaveClass("border-0");
        expect(canvas).not.toHaveClass("max-h-full", "max-w-full");
        expect(canvas).toHaveStyle({
          width: "1920px",
          height: "1080px",
          flexShrink: 0,
        });
        expect(canvas).not.toHaveClass("h-full", "w-full");
        expect(resizeListener).toHaveBeenCalledTimes(1);
      });
      resizeListener.mockClear();

      fireEvent.click(
        screen.getByRole("button", {
          name: "Exit no-distraction fullscreen for Test RDP Session",
        }),
      );
      await waitFor(() => {
        expect(resizeListener).toHaveBeenCalledTimes(1);
        expectConnectedDesktop();
      });
      window.removeEventListener("resize", resizeListener);
    });
  });

  describe("Settings", () => {
    it("opens settings in an Internals tab while preserving the desktop", async () => {
      renderWithProviders(mockSession);

      const settingsButton = document.querySelector(
        '[data-tooltip="RDP Settings"]',
      ) as HTMLElement;
      settingsButton.click();

      await waitFor(() => {
        expect(screen.getByText("Current resolution")).toBeInTheDocument();
        expect(screen.getByTestId("rdp-internals-tab")).toBeInTheDocument();
        expect(screen.getByTestId("rdp-canvas")).toBeInTheDocument();
      });
    });
  });

  describe("RDP Internals", () => {
    it("opens the Internals tool tab", async () => {
      renderWithProviders(mockSession);

      const internalsButton = document.querySelector(
        '[data-tooltip="RDP Internals"]',
      ) as HTMLElement;
      internalsButton.click();

      await waitFor(() => {
        expect(screen.getByText("RDP Session Internals")).toBeInTheDocument();
        expect(
          screen.getByText("Waiting for session statistics..."),
        ).toBeInTheDocument();
      });
    });

    it("should display stats when rdp://stats event is received", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      // Open internals panel
      const internalsButton = document.querySelector(
        '[data-tooltip="RDP Internals"]',
      ) as HTMLElement;
      internalsButton.click();

      // Simulate stats event
      const statsHandler = mockListeners["rdp://stats"];
      if (statsHandler) {
        statsHandler({
          payload: {
            session_id: "rdp-session-123",
            uptime_secs: 42,
            bytes_received: 1048576, // 1MB
            bytes_sent: 65536, // 64KB
            pdus_received: 500,
            pdus_sent: 100,
            frame_count: 300,
            fps: 25.0,
            presented_fps: 25.0,
            input_events: 150,
            errors_recovered: 2,
            reactivations: 1,
            phase: "active",
            last_error: null,
          },
        });
      }

      await waitFor(() => {
        expect(screen.getByText("active")).toBeInTheDocument();
        expect(screen.getByText("25.0")).toBeInTheDocument();
        expect(screen.getByText("300")).toBeInTheDocument();
      });
    });

    it("should display lifecycle snapshots from rdp://lifecycle", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      const internalsButton = document.querySelector(
        '[data-tooltip="RDP Internals"]',
      ) as HTMLElement;
      internalsButton.click();

      await act(async () => {
        mockListeners["rdp://stats"]?.({
          payload: {
            session_id: "rdp-session-123",
            uptime_secs: 42,
            bytes_received: 1048576,
            bytes_sent: 65536,
            pdus_received: 500,
            pdus_sent: 100,
            frame_count: 300,
            fps: 25.0,
            input_events: 150,
            errors_recovered: 2,
            reactivations: 1,
            phase: "active",
            last_error: null,
          },
        });
        mockListeners["rdp://lifecycle"]?.({
          payload: {
            sessionId: "rdp-session-123",
            state: "active",
            activeSubstate: "running",
            phaseStartedAtMs: 10,
            transitionCount: 7,
            reconnectAttempt: 0,
            channelSummary: {
              enabledCount: 2,
              readyCount: 2,
              failedCount: 0,
            },
            frameFlowSummary: {
              queuedFrames: 0,
              deliveredFrames: 300,
              droppedFrames: 0,
            },
          },
        });
      });

      await waitFor(() => {
        expect(screen.getByText("Lifecycle")).toBeInTheDocument();
        expect(screen.getByText("running")).toBeInTheDocument();
        expect(screen.getByText("Transitions")).toBeInTheDocument();
        expect(screen.getByText("7")).toBeInTheDocument();
      });
    });

    it("renders channel/frame/failure-class diagnostics rows from a rich rdp://lifecycle event", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      const internalsButton = document.querySelector(
        '[data-tooltip="RDP Internals"]',
      ) as HTMLElement;
      internalsButton.click();

      await act(async () => {
        mockListeners["rdp://stats"]?.({
          payload: {
            session_id: "rdp-session-123",
            uptime_secs: 42,
            bytes_received: 1048576,
            bytes_sent: 65536,
            pdus_received: 500,
            pdus_sent: 100,
            frame_count: 300,
            fps: 25.0,
            input_events: 150,
            errors_recovered: 2,
            reactivations: 1,
            phase: "active",
            last_error: null,
          },
        });
        mockListeners["rdp://lifecycle"]?.({
          payload: {
            sessionId: "rdp-session-123",
            state: "active",
            activeSubstate: "running",
            phaseStartedAtMs: 10,
            transitionCount: 7,
            reconnectAttempt: 0,
            lastFailureClass: "credssp-auth",
            channelSummary: {
              enabledCount: 4,
              readyCount: 3,
              failedCount: 1,
            },
            frameFlowSummary: {
              queuedFrames: 12,
              deliveredFrames: 287,
              droppedFrames: 5,
              coalescedFrames: 9,
              averageRenderMs: 4.25,
            },
          },
        });
      });

      await waitFor(() => {
        // Channel summary rows
        expect(screen.getByText("Channels Enabled")).toBeInTheDocument();
        expect(screen.getByText("Channels Ready")).toBeInTheDocument();
        // readyCount/enabledCount is rendered as separate text nodes ({x}/{y}),
        // so match the containing cell value rather than a single text node.
        expect(
          screen.getByText(
            (_content, el) =>
              el?.className?.includes?.("font-mono") === true &&
              el.textContent?.replace(/\s+/g, "") === "3/4",
          ),
        ).toBeInTheDocument();
        expect(screen.getByText("Channel Faults")).toBeInTheDocument();

        // Frame-flow rows, including the new coalesced + avg-render fields
        expect(screen.getByText("Frames Queued")).toBeInTheDocument();
        expect(screen.getByText("12")).toBeInTheDocument();
        expect(
          screen.getByText("Transport Payloads Delivered"),
        ).toBeInTheDocument();
        expect(screen.getByText("287")).toBeInTheDocument();
        expect(screen.getByText("Frames Dropped")).toBeInTheDocument();
        expect(screen.getByText("Frames Coalesced")).toBeInTheDocument();
        expect(screen.getByText("9")).toBeInTheDocument();
        // Avg Render: when averageRenderMs is a number, the value cell renders
        // the ms-formatted value (not the em-dash placeholder). The label sits
        // in a sibling cell; assert the label row exists and that its value cell
        // is present-and-non-dash.
        const avgRenderLabel = screen.getByText("Avg Render");
        const avgRenderValue =
          avgRenderLabel.parentElement?.querySelector(".font-mono");
        expect(avgRenderValue).toBeTruthy();
        expect(avgRenderValue?.textContent).not.toBe("–");

        // Failure class shows the populated class
        expect(screen.getByText("Failure Class")).toBeInTheDocument();
        expect(screen.getByText("credssp-auth")).toBeInTheDocument();
      });
    });

    it("renders defensively for a pre-L2 lifecycle event (no coalesced/avgRender/failureClass)", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      const internalsButton = document.querySelector(
        '[data-tooltip="RDP Internals"]',
      ) as HTMLElement;
      internalsButton.click();

      await act(async () => {
        mockListeners["rdp://stats"]?.({
          payload: {
            session_id: "rdp-session-123",
            uptime_secs: 42,
            bytes_received: 1048576,
            bytes_sent: 65536,
            pdus_received: 500,
            pdus_sent: 100,
            frame_count: 300,
            fps: 25.0,
            input_events: 150,
            errors_recovered: 2,
            reactivations: 1,
            phase: "active",
            last_error: null,
          },
        });
        // Pre-L2 shape: no coalescedFrames, no averageRenderMs, no lastFailureClass.
        mockListeners["rdp://lifecycle"]?.({
          payload: {
            sessionId: "rdp-session-123",
            state: "active",
            activeSubstate: "running",
            phaseStartedAtMs: 10,
            transitionCount: 3,
            reconnectAttempt: 0,
            channelSummary: {
              enabledCount: 2,
              readyCount: 2,
              failedCount: 0,
            },
            frameFlowSummary: {
              queuedFrames: 0,
              deliveredFrames: 300,
              droppedFrames: 0,
            },
          },
        });
      });

      await waitFor(() => {
        expect(screen.getByText("Frames Coalesced")).toBeInTheDocument();
        expect(screen.getByText("Avg Render")).toBeInTheDocument();
        expect(screen.getByText("Failure Class")).toBeInTheDocument();
        // Absent optional fields render the em-dash placeholder (U+2013).
        const dashes = screen.getAllByText("–");
        // coalescedFrames, averageRenderMs, and lastFailureClass are all absent here.
        expect(dashes.length).toBeGreaterThanOrEqual(3);
      });
    });
  });

  describe("Certificate Trust", () => {
    it("stores first-use RDP certificate fingerprints as rdp records", async () => {
      trustStoreMocks.records.clear();
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });
      await waitFor(() => {
        expect(mockListeners["rdp://cert-fingerprint"]).toBeDefined();
      });

      await act(async () => {
        mockListeners["rdp://cert-fingerprint"]({
          payload: {
            session_id: "rdp-session-123",
            fingerprint: "SHA256:rdp-first-use",
            host: "192.168.1.100",
            port: 3389,
            subject: "CN=192.168.1.100",
            issuer: "CN=Lab CA",
          },
        });
      });

      await waitFor(() => {
        expect(
          getStoredIdentity("192.168.1.100", 3389, "rdp", "test-connection")
            ?.identity.fingerprint,
        ).toBe("SHA256:rdp-first-use");
      });
      expect(
        getStoredIdentity("192.168.1.100", 3389, "tls", "test-connection"),
      ).toBeUndefined();
    });
  });

  describe("Connection Status Icons", () => {
    it("offers connection health after the desktop connects", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalled();
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      await waitFor(() => {
        expectConnectedDesktop();
      });

      const healthControl = screen.getByRole("button", {
        name: /^Connection health:/,
      });
      expect(healthControl.querySelector("svg")).toBeInTheDocument();
    });

    it("keeps desktop controls disabled while the connection is pending", () => {
      mockInvoke.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve("session-id"), 100),
          ),
      );

      renderWithProviders(mockSession);
      expect(
        screen.getByText("Connecting to RDP server..."),
      ).toBeInTheDocument();
      expect(
        document.querySelector(
          'button[data-tooltip="Sign out remote session"]',
        ),
      ).toBeDisabled();
    });
  });

  describe("Input Handling", () => {
    it("should send input events when connected", async () => {
      renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);

      await waitFor(() => {
        expectConnectedDesktop();
      });

      const canvas = document.querySelector("canvas") as HTMLCanvasElement;
      canvas.click();

      // Canvas should still be in the document after interaction
      expect(canvas).toBeInTheDocument();
    });
  });

  describe("H.264 session activity recovery", () => {
    it("corrects an old unmount generation exactly once when a remount becomes active", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      const activityCalls: Array<{
        sessionId: string;
        generation: number;
        active: boolean;
      }> = [];
      let appliedGeneration = 0;
      let nativeActive = true;
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "rdp_set_session_activity") {
          const payload = args as (typeof activityCalls)[number];
          activityCalls.push(payload);
          if (payload.generation <= appliedGeneration) {
            return sessionActivityResult(payload.generation, payload.active, {
              appliedGeneration,
              active: nativeActive,
              applied: false,
              stale: true,
            });
          }
          appliedGeneration = payload.generation;
          nativeActive = payload.active;
          return sessionActivityResult(payload.generation, payload.active);
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });

      const first = renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => expect(appliedGeneration).toBe(1));

      act(() => setDocumentVisibility("hidden"));
      await waitFor(() => expect(appliedGeneration).toBe(2));
      act(() => setDocumentVisibility("visible"));
      await waitFor(() => expect(appliedGeneration).toBe(3));
      act(() => setDocumentVisibility("hidden"));
      await waitFor(() => expect(appliedGeneration).toBe(4));

      first.unmount();
      await waitFor(() => {
        expect(appliedGeneration).toBe(5);
        expect(nativeActive).toBe(false);
      });
      expect(activityCalls[activityCalls.length - 1]).toEqual({
        sessionId: "rdp-session-123",
        generation: 5,
        active: false,
      });

      setDocumentVisibility("visible", false);
      // A detached/remounted webview owns a fresh frontend lifecycle allocator,
      // while the native activity generation remains authoritative.
      resetSessionLifecycleAllocatorForTests();
      const remountCallStart = activityCalls.length;
      const second = renderWithProviders(mockSession);
      await waitFor(() => {
        const connectCalls = mockInvoke.mock.calls.filter(
          ([command]) => command === "connect_rdp",
        );
        expect(connectCalls).toHaveLength(2);
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expect(appliedGeneration).toBe(6);
        expect(nativeActive).toBe(true);
      });

      expect(activityCalls.slice(remountCallStart)).toEqual([
        {
          sessionId: "rdp-session-123",
          generation: 1,
          active: true,
        },
        {
          sessionId: "rdp-session-123",
          generation: 6,
          active: true,
        },
      ]);
      second.unmount();
    });

    it("keeps a newer remount active when the old final inactive response arrives last", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      const activityCalls: Array<{
        sessionId: string;
        generation: number;
        active: boolean;
      }> = [];
      let appliedGeneration = 0;
      let nativeActive = true;
      let resolveOldFinal: (() => void) | null = null;
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "rdp_set_session_activity") {
          const payload = args as (typeof activityCalls)[number];
          activityCalls.push(payload);
          if (payload.generation <= appliedGeneration) {
            return sessionActivityResult(payload.generation, payload.active, {
              appliedGeneration,
              active: nativeActive,
              applied: false,
              stale: true,
            });
          }

          appliedGeneration = payload.generation;
          nativeActive = payload.active;
          const result = sessionActivityResult(
            payload.generation,
            payload.active,
          );
          if (payload.generation === 5 && !payload.active) {
            return new Promise((resolve) => {
              resolveOldFinal = () => resolve(result);
            });
          }
          return result;
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });

      const first = renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => expect(appliedGeneration).toBe(1));
      act(() => setDocumentVisibility("hidden"));
      await waitFor(() => expect(appliedGeneration).toBe(2));
      act(() => setDocumentVisibility("visible"));
      await waitFor(() => expect(appliedGeneration).toBe(3));
      act(() => setDocumentVisibility("hidden"));
      await waitFor(() => expect(appliedGeneration).toBe(4));

      first.unmount();
      await waitFor(() => {
        expect(appliedGeneration).toBe(5);
        expect(resolveOldFinal).toBeTypeOf("function");
      });

      setDocumentVisibility("visible", false);
      resetSessionLifecycleAllocatorForTests();
      const remountCallStart = activityCalls.length;
      const second = renderWithProviders(mockSession);
      await waitFor(() => {
        const connectCalls = mockInvoke.mock.calls.filter(
          ([command]) => command === "connect_rdp",
        );
        expect(connectCalls).toHaveLength(2);
      });
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => {
        expect(appliedGeneration).toBe(6);
        expect(nativeActive).toBe(true);
      });
      expect(activityCalls.slice(remountCallStart)).toEqual([
        {
          sessionId: "rdp-session-123",
          generation: 1,
          active: true,
        },
        {
          sessionId: "rdp-session-123",
          generation: 6,
          active: true,
        },
      ]);

      await act(async () => {
        resolveOldFinal?.();
        await Promise.resolve();
      });
      expect(appliedGeneration).toBe(6);
      expect(nativeActive).toBe(true);
      expect(activityCalls.slice(remountCallStart)).toHaveLength(2);
      second.unmount();
    });

    it("suppresses output while hidden without disconnecting the transport", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      const activityCalls: Array<{
        sessionId: string;
        generation: number;
        active: boolean;
      }> = [];
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "rdp_set_session_activity") {
          const payload = args as (typeof activityCalls)[number];
          activityCalls.push(payload);
          return sessionActivityResult(payload.generation, payload.active);
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });

      const view = renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => expect(activityCalls).toHaveLength(1));

      act(() => setDocumentVisibility("hidden"));
      await waitFor(() =>
        expect(activityCalls[activityCalls.length - 1]?.active).toBe(false),
      );
      act(() => setDocumentVisibility("visible"));
      await waitFor(() =>
        expect(activityCalls[activityCalls.length - 1]?.active).toBe(true),
      );

      const generations = activityCalls.map((call) => call.generation);
      expect(generations).toEqual([...generations].sort((a, b) => a - b));
      expect(new Set(generations).size).toBe(generations.length);
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) =>
            command === "disconnect_rdp" || command === "reconnect_rdp_session",
        ),
      ).toEqual([]);
      view.unmount();
    });

    it("combines tab render activity with document visibility without duplicate native transitions", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      const activityCalls: Array<{
        sessionId: string;
        generation: number;
        active: boolean;
      }> = [];
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "rdp_set_session_activity") {
          const payload = args as (typeof activityCalls)[number];
          activityCalls.push(payload);
          return sessionActivityResult(payload.generation, payload.active);
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });

      const activity = renderWithRenderActivity(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => expect(activityCalls).toHaveLength(1));
      expect(activityCalls[0].active).toBe(true);

      await activity.setActive(false);
      await waitFor(() => expect(activityCalls).toHaveLength(2));
      expect(activityCalls[1].active).toBe(false);

      const frameChannel = tauriCoreMocks.channels.find(
        (channel) => channel.onmessage,
      );
      act(() => {
        for (let index = 0; index < 1_000; index += 1) {
          frameChannel?.onmessage?.(buildClientNalFrame());
        }
      });
      await act(async () => Promise.resolve());
      expect(activityCalls).toHaveLength(2);

      act(() => setDocumentVisibility("hidden"));
      await activity.setActive(true);
      expect(activityCalls).toHaveLength(2);
      act(() => setDocumentVisibility("visible"));
      await waitFor(() => expect(activityCalls).toHaveLength(3));
      expect(activityCalls[2].active).toBe(true);

      act(() => document.dispatchEvent(new Event("visibilitychange")));
      await activity.setActive(true);
      expect(activityCalls).toHaveLength(3);
      const generations = activityCalls.map((call) => call.generation);
      expect(generations).toEqual([...generations].sort((a, b) => a - b));
      expect(new Set(generations).size).toBe(generations.length);
      expect(
        mockInvoke.mock.calls.filter(
          ([command]) =>
            command === "disconnect_rdp" || command === "reconnect_rdp_session",
        ),
      ).toEqual([]);
      activity.view.unmount();
    });

    it("retries at 2s, reconnects once at 5s, and becomes terminal at 10s", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      const activityCalls: Array<{
        sessionId: string;
        generation: number;
        active: boolean;
      }> = [];
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "rdp_set_session_activity") {
          const payload = args as (typeof activityCalls)[number];
          activityCalls.push(payload);
          if (payload.generation === 2) {
            throw new Error("activity IPC unavailable");
          }
          return sessionActivityResult(payload.generation, payload.active);
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });

      const view = renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => expect(activityCalls).toHaveLength(1));

      vi.useFakeTimers();
      const raf = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockImplementation(() => 1);
      try {
        const frameChannel = tauriCoreMocks.channels.find(
          (channel) => channel.onmessage,
        );
        expect(frameChannel?.onmessage).toBeTypeOf("function");
        act(() => {
          for (let index = 0; index < 13; index += 1) {
            frameChannel?.onmessage?.(buildClientNalFrame());
          }
        });
        await act(async () => Promise.resolve());
        expect(activityCalls).toHaveLength(2);

        await act(async () => {
          vi.advanceTimersByTime(2_000);
          await Promise.resolve();
        });
        expect(activityCalls).toHaveLength(3);

        await act(async () => {
          vi.advanceTimersByTime(3_000);
          await Promise.resolve();
        });
        expect(
          mockInvoke.mock.calls.filter(
            ([command]) => command === "reconnect_rdp_session",
          ),
        ).toHaveLength(1);
        expect(screen.queryByText(/display recovery failed/i)).toBeNull();

        await act(async () => {
          vi.advanceTimersByTime(4_999);
          await Promise.resolve();
        });
        expect(screen.queryByText(/display recovery failed/i)).toBeNull();
        await act(async () => {
          vi.advanceTimersByTime(1);
          await Promise.resolve();
        });
        expect(
          screen.getByText(
            "RDP display recovery failed after refresh and reconnect attempts.",
          ),
        ).toBeInTheDocument();

        await act(async () => {
          vi.advanceTimersByTime(30_000);
          await Promise.resolve();
        });
        expect(
          mockInvoke.mock.calls.filter(
            ([command]) => command === "reconnect_rdp_session",
          ),
        ).toHaveLength(1);
      } finally {
        raf.mockRestore();
        view.unmount();
        vi.useRealTimers();
      }
    });

    it("cancels recovery producers on unmount and emits one final non-correcting inactive", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      const activityCalls: Array<{
        sessionId: string;
        generation: number;
        active: boolean;
      }> = [];
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "rdp_set_session_activity") {
          const payload = args as (typeof activityCalls)[number];
          activityCalls.push(payload);
          return sessionActivityResult(payload.generation, payload.active);
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });

      const view = renderWithProviders(mockSession);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        ),
      );
      emitStatus("connected", "Connected", "rdp-session-123", 1920, 1080);
      await waitFor(() => expect(activityCalls).toHaveLength(1));

      vi.useFakeTimers();
      const raf = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockImplementation(() => 1);
      try {
        const frameChannel = tauriCoreMocks.channels.find(
          (channel) => channel.onmessage,
        );
        act(() => {
          for (let index = 0; index < 13; index += 1) {
            frameChannel?.onmessage?.(buildClientNalFrame());
          }
        });
        await act(async () => Promise.resolve());
        expect(activityCalls[activityCalls.length - 1]?.active).toBe(true);

        view.unmount();
        await act(async () => Promise.resolve());
        const inactiveCalls = activityCalls.filter((call) => !call.active);
        expect(inactiveCalls).toHaveLength(1);
        const callCountAfterUnmount = activityCalls.length;

        await act(async () => {
          vi.advanceTimersByTime(30_000);
          document.dispatchEvent(new Event("visibilitychange"));
          await Promise.resolve();
        });
        expect(activityCalls).toHaveLength(callCountAfterUnmount);
        expect(
          mockInvoke.mock.calls.filter(
            ([command]) => command === "reconnect_rdp_session",
          ),
        ).toHaveLength(0);
      } finally {
        raf.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe("Cleanup", () => {
    it("aborts after deferred discovery when quarantine lands mid-init", async () => {
      let resumeDiscovery!: () => void;
      mockInvoke.mockImplementation((command: string) => {
        if (command === "list_rdp_sessions") {
          return new Promise((resolve) => {
            resumeDiscovery = () => resolve([]);
          });
        }
        return Promise.resolve(undefined);
      });
      const view = renderHook(
        ({ activeSession }: { activeSession: ConnectionSession }) =>
          useRDPClient(activeSession),
        {
          initialProps: { activeSession: mockSession },
          wrapper: hookWrapper,
        },
      );
      await waitFor(() => {
        expect(hasSessionLifecycleActorAttempt(mockSession.id)).toBe(true);
        expect(mockInvoke).toHaveBeenCalledWith("list_rdp_sessions");
      });

      const quarantined: ConnectionSession = {
        ...mockSession,
        status: "error",
        vpnLeaseCleanupQuarantine: {
          proofs: [
            {
              kind: "binding",
              ownerId: "owner-quarantined",
              backendSessionId: "backend-quarantined",
              protocol: "rdp",
              status: "cleanup-pending",
            },
          ],
          proofIncomplete: false,
        },
      };
      await act(async () => {
        view.rerender({ activeSession: quarantined });
        await Promise.resolve();
        resumeDiscovery();
      });

      await waitFor(() =>
        expect(hasSessionLifecycleActorAttempt(mockSession.id)).toBe(false),
      );
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "acquire_vpn_leases",
        expect.anything(),
      );
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "connect_rdp",
        expect.anything(),
      );
      view.unmount();
    });

    it("cancels the exact hung RDP reservation when props move from A to B", async () => {
      const fallbackInvoke = mockInvoke.getMockImplementation();
      mockInvoke.mockImplementation((command, args) => {
        if (command === "list_rdp_sessions") {
          return new Promise<never>(() => undefined);
        }
        return fallbackInvoke
          ? fallbackInvoke(command, args)
          : Promise.resolve(undefined);
      });
      const sessionB: ConnectionSession = {
        ...mockSession,
        id: "test-rdp-session-b",
      };
      const view = renderHook(
        ({ activeSession }: { activeSession: ConnectionSession }) =>
          useRDPClient(activeSession),
        {
          initialProps: { activeSession: mockSession },
          wrapper: hookWrapper,
        },
      );
      await waitFor(() =>
        expect(hasSessionLifecycleActorAttempt(mockSession.id)).toBe(true),
      );
      const reservationDispatchIndex =
        connectionContextMocks.dispatch.mock.calls.findIndex(
          ([action]) =>
            typeof action.payload?.lifecycleActorReservationId === "number",
        );
      expect(reservationDispatchIndex).toBeGreaterThanOrEqual(0);
      expect(
        connectionContextMocks.dispatch.mock.invocationCallOrder[
          reservationDispatchIndex
        ],
      ).toBeLessThan(mockInvoke.mock.invocationCallOrder[0]);

      view.rerender({ activeSession: sessionB });
      await waitFor(() => {
        expect(hasSessionLifecycleActorAttempt(mockSession.id)).toBe(false);
        expect(hasSessionLifecycleActorAttempt(sessionB.id)).toBe(true);
      });

      view.unmount();
      expect(hasSessionLifecycleActorAttempt(sessionB.id)).toBe(false);
    });

    it("should cleanup on unmount", async () => {
      const { unmount } = renderWithProviders(mockSession);

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "connect_rdp",
          expect.any(Object),
        );
      });

      unmount();

      // Cleanup does NOT call detach_rdp_session — session stays alive
      // for reattachment via useSessionDetach.
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "detach_rdp_session",
        expect.any(Object),
      );
    });
  });
  describe("clipboard publication and ownership", () => {
    const clipboard = { readText: vi.fn(), writeText: vi.fn() };
    let renderActive = true;
    let original: PropertyDescriptor | undefined;
    let focus: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      renderActive = true;
      original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: clipboard,
      });
      clipboard.readText.mockReset().mockResolvedValue("synthetic clipboard");
      clipboard.writeText.mockReset().mockResolvedValue(undefined);
      focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    });
    afterEach(() => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
      focus.mockRestore();
    });
    async function connected() {
      const hook = renderHook(
        (props?: { session: ConnectionSession }) =>
          useRDPClient(props?.session ?? mockSession),
        {
          initialProps: { session: mockSession },
          wrapper: ({ children }) => (
            <SessionRenderActivityContext.Provider
              value={{ isActive: renderActive }}
            >
              {hookWrapper({ children })}
            </SessionRenderActivityContext.Provider>
          ),
        },
      );
      await waitFor(() =>
        expect(hook.result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      emitStatus("connected", "Connected");
      await waitFor(() =>
        expect(hook.result.current.clipboardPolicyStatus).toBe("ready"),
      );
      return hook;
    }
    const inputs = () =>
      mockInvoke.mock.calls
        .filter(([name]) => name === "rdp_send_input")
        .flatMap(
          ([, args]) => (args as { events: Record<string, unknown>[] }).events,
        );
    const clipboardCalls = () =>
      mockInvoke.mock.calls.filter(([name]) => name === "rdp_clipboard_copy");
    function key(
      code: string,
      name: string,
      modifiers: KeyboardEventInit = {},
    ) {
      const nativeEvent = new KeyboardEvent("keydown", {
        code,
        key: name,
        ...modifiers,
      });
      return {
        nativeEvent,
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent;
    }
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      return { promise, resolve, reject };
    }
    function currentSession() {
      return connectionContextMocks.dispatch.mock.calls.reduce(
        (current, [action]) =>
          action.type === "UPDATE_SESSION" &&
          action.payload.id === mockSession.id
            ? action.payload
            : current,
        mockSession,
      );
    }
    function direction(value: string, enabled = true) {
      (mockConnection as any).rdpSettings = {
        ...mockConnection.rdpSettings,
        deviceRedirection: { clipboard: enabled, clipboardDirection: value },
      };
    }
    it.each(["success", "failure"] as const)(
      "shows progress until remote text is written locally, then reports %s",
      async (outcome) => {
        const { result } = await connected();
        const pending = deferred<void>();
        clipboard.writeText.mockReturnValueOnce(pending.promise);
        await act(async () => result.current.handleCopyToClipboard());
        expect(screen.getByText("Copying remote clipboard…")).toBeInTheDocument();
        await act(async () => {
          mockListeners["rdp://clipboard-data"]({
            payload: { session_id: "rdp-session-123", text: "private text", generation: 1 },
          });
        });
        expect(clipboard.writeText).toHaveBeenCalledWith("private text");
        expect(screen.getByText("Copying remote clipboard…")).toBeInTheDocument();
        await act(async () => {
          if (outcome === "success") pending.resolve();
          else pending.reject(new Error("private clipboard error"));
        });
        const message = outcome === "success"
          ? "Remote clipboard copied."
          : "Remote clipboard could not be copied to this device.";
        expect(screen.getByText(message)).toBeInTheDocument();
        expect(screen.queryByText("Copying remote clipboard…")).not.toBeInTheDocument();
        expect(screen.queryByText(/private (text|clipboard error)/)).not.toBeInTheDocument();
      },
    );
    it.each(["success", "failure"] as const)(
      "reports toolbar paste %s after the RDP input request settles",
      async (outcome) => {
        const { result } = await connected();
        const pending = deferred<void>();
        const originalInvoke = mockInvoke.getMockImplementation()!;
        mockInvoke.mockImplementation((name, args) =>
          name === "rdp_send_input" ? pending.promise : originalInvoke(name, args),
        );
        let paste!: Promise<void>;
        act(() => {
          paste = result.current.handlePasteFromClipboard();
        });
        await waitFor(() => expect(inputs()).toHaveLength(4));
        expect(screen.getByText("Pasting from clipboard…")).toBeInTheDocument();
        await act(async () => {
          if (outcome === "success") pending.resolve();
          else pending.reject(new Error("Native input rejected"));
          await paste;
        });
        const message = outcome === "success"
          ? "Clipboard paste sent to RDP."
          : "Clipboard text could not be pasted into this RDP session.";
        expect(screen.getByText(message)).toBeInTheDocument();
        expect(screen.queryByText("Pasting from clipboard…")).not.toBeInTheDocument();
      },
    );
    it("publishes local text before sending a balanced remote paste chord", async () => {
      const { result } = await connected();
      mockInvoke.mockClear();
      await act(async () => {
        await result.current.handlePasteFromClipboard();
      });
      const copy = mockInvoke.mock.calls.findIndex(
        ([name]) => name === "rdp_clipboard_copy",
      );
      const keys = mockInvoke.mock.calls.findIndex(
        ([name]) => name === "rdp_send_input",
      );
      expect(copy).toBeGreaterThanOrEqual(0);
      expect(keys).toBeGreaterThan(copy);
      expect(mockInvoke.mock.calls[keys][1]).toMatchObject({
        sessionId: "rdp-session-123",
        events: [
          {
            type: "KeyboardKey",
            scancode: 0x1d,
            pressed: true,
            extended: false,
          },
          {
            type: "KeyboardKey",
            scancode: 0x2f,
            pressed: true,
            extended: false,
          },
          {
            type: "KeyboardKey",
            scancode: 0x2f,
            pressed: false,
            extended: false,
          },
          {
            type: "KeyboardKey",
            scancode: 0x1d,
            pressed: false,
            extended: false,
          },
        ],
      });
    });
    it("does not publish text after direction is revoked during the asynchronous clipboard read", async () => {
      const { result, rerender } = await connected();
      let release!: (value: string) => void;
      clipboard.readText.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          release = resolve;
        }),
      );
      let paste: Promise<void>;
      act(() => {
        paste = result.current.handlePasteFromClipboard();
      });
      direction("server-to-client");
      rerender();
      mockInvoke.mockClear();
      await act(async () => {
        release("synthetic private text");
        await paste;
      });
      expect(
        mockInvoke.mock.calls.filter(
          ([name]) =>
            name === "rdp_clipboard_copy" || name === "rdp_send_input",
        ),
      ).toEqual([]);
    });
    it("applies an empty remote clipboard instead of retaining stale local text", async () => {
      await connected();
      await act(async () => {
        mockListeners["rdp://clipboard-data"]({
          payload: { session_id: "rdp-session-123", text: "", generation: 1 },
        });
      });
      expect(clipboard.writeText).toHaveBeenCalledWith("");
    });
    it.each([
      ["bidirectional", true, true, true],
      ["client-to-server", true, true, false],
      ["server-to-client", true, false, true],
      ["disabled", true, false, false],
      ["bidirectional", false, false, false],
    ] as const)(
      "enforces %s clipboard enabled=%s in both directions",
      async (value, enabled, send, receive) => {
        direction(value, enabled);
        const { result } = await connected();
        mockInvoke.mockClear();
        expect(result.current.clipboardCanSendToRemote).toBe(send);
        expect(result.current.clipboardCanReceiveFromRemote).toBe(receive);
        await act(async () => {
          await result.current.handlePasteFromClipboard();
          await result.current.handleCopyToClipboard();
          mockListeners["rdp://clipboard-formats"]({
            payload: {
              session_id: "rdp-session-123",
              has_text: true,
              generation: 4,
            },
          });
          mockListeners["rdp://clipboard-data"]({
            payload: {
              session_id: "rdp-session-123",
              text: "remote synthetic",
              generation: 4,
            },
          });
        });
        expect(clipboard.readText).toHaveBeenCalledTimes(send ? 1 : 0);
        expect(clipboardCalls()).toHaveLength(send ? 1 : 0);
        expect(clipboard.writeText).toHaveBeenCalledTimes(receive ? 1 : 0);
        expect(
          mockInvoke.mock.calls.filter(
            ([name]) => name === "rdp_clipboard_paste",
          ),
        ).toHaveLength(receive ? 2 : 0);
      },
    );
    it("waits for native publication ACK and never injects on rejection", async () => {
      const { result } = await connected();
      const ack = deferred<void>();
      const originalInvoke = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((name, args) =>
        name === "rdp_clipboard_copy"
          ? ack.promise
          : originalInvoke(name, args),
      );
      mockInvoke.mockClear();
      let paste!: Promise<void>;
      act(() => {
        paste = result.current.handlePasteFromClipboard();
      });
      await waitFor(() => expect(clipboardCalls()).toHaveLength(1));
      expect(inputs()).toEqual([]);
      await act(async () => {
        ack.reject(new Error("clipboard direction denied"));
        await paste;
      });
      expect(inputs()).toEqual([]);
    });
    it.each(["read", "publication"])(
      "fences direction ABA during pending %s",
      async (stage) => {
        const { result, rerender } = await connected();
        const pending = deferred<string | void>();
        const originalInvoke = mockInvoke.getMockImplementation()!;
        if (stage === "read")
          clipboard.readText.mockReturnValueOnce(pending.promise);
        else
          mockInvoke.mockImplementation((name, args) =>
            name === "rdp_clipboard_copy"
              ? pending.promise
              : originalInvoke(name, args),
          );
        let paste!: Promise<void>;
        act(() => {
          paste = result.current.handlePasteFromClipboard();
        });
        await waitFor(() =>
          expect(
            stage === "read"
              ? clipboard.readText
              : () => clipboardCalls().length,
          ).toBeDefined(),
        );
        await act(async () => {
          await Promise.resolve();
        });
        direction("server-to-client");
        rerender();
        await waitFor(() =>
          expect(result.current.clipboardPolicyStatus).toBe("ready"),
        );
        direction("bidirectional");
        rerender();
        await waitFor(() =>
          expect(result.current.clipboardPolicyStatus).toBe("ready"),
        );
        mockInvoke.mockClear();
        await act(async () => {
          pending.resolve(stage === "read" ? "must not send" : undefined);
          await paste;
        });
        expect(clipboardCalls()).toEqual([]);
        expect(inputs()).toEqual([]);
      },
    );
    it.each(["actor", "unmount", "background", "focus"])(
      "rejects a pending clipboard read after %s ownership is lost",
      async (kind) => {
        const hook = await connected();
        const pending = deferred<string>();
        clipboard.readText.mockReturnValueOnce(pending.promise);
        let paste!: Promise<void>;
        act(() => {
          paste = hook.result.current.handlePasteFromClipboard();
        });
        const stale = hook.result.current.handlePasteFromClipboard;
        if (kind === "actor")
          hook.rerender({
            session: {
              ...currentSession(),
              backendSessionId: "replacement-actor",
              lifecycleActorGeneration: 999,
            },
          });
        if (kind === "unmount") hook.unmount();
        if (kind === "background") {
          renderActive = false;
          hook.rerender();
        }
        if (kind === "focus") {
          focus.mockReturnValue(false);
          window.dispatchEvent(new Event("blur"));
        }
        mockInvoke.mockClear();
        await act(async () => {
          pending.resolve("must not send");
          await paste;
        });
        expect(clipboardCalls()).toEqual([]);
        expect(inputs()).toEqual([]);
        if (kind === "unmount") {
          const previousReads = clipboard.readText.mock.calls.length;
          await stale();
          expect(clipboard.readText).toHaveBeenCalledTimes(previousReads);
        }
      },
    );
    it("keeps a status-only session refresh valid while reading", async () => {
      const { result, rerender } = await connected();
      const pending = deferred<string>();
      clipboard.readText.mockReturnValueOnce(pending.promise);
      let paste!: Promise<void>;
      act(() => {
        paste = result.current.handlePasteFromClipboard();
      });
      rerender({
        session: {
          ...currentSession(),
          name: "Updated tab label",
          lastActivity: new Date(),
        },
      });
      mockInvoke.mockClear();
      await act(async () => {
        pending.resolve("current actor text");
        await paste;
      });
      expect(clipboardCalls()).toHaveLength(1);
      expect(inputs()).toHaveLength(4);
    });
    it.each(["ctrl-v", "shift-insert"])(
      "intercepts %s once and balances keys after user releases the modifier",
      async (shortcut) => {
        const { result } = await connected();
        const pending = deferred<void>();
        const originalInvoke = mockInvoke.getMockImplementation()!;
        mockInvoke.mockImplementation((name, args) =>
          name === "rdp_clipboard_copy"
            ? pending.promise
            : originalInvoke(name, args),
        );
        mockInvoke.mockClear();
        const ctrl = shortcut === "ctrl-v";
        const modifier = key(
          ctrl ? "ControlLeft" : "ShiftLeft",
          ctrl ? "Control" : "Shift",
          ctrl ? { ctrlKey: true } : { shiftKey: true },
        );
        const paste = key(
          ctrl ? "KeyV" : "Insert",
          ctrl ? "v" : "Insert",
          ctrl ? { ctrlKey: true } : { shiftKey: true },
        );
        act(() => {
          result.current.handleKeyDown(modifier);
          result.current.handleKeyDown(paste);
          result.current.handleKeyDown(
            key(
              ctrl ? "KeyV" : "Insert",
              ctrl ? "v" : "Insert",
              ctrl
                ? { ctrlKey: true, repeat: true }
                : { shiftKey: true, repeat: true },
            ),
          );
          result.current.handleKeyUp(paste);
          result.current.handleKeyUp(
            key(ctrl ? "ControlLeft" : "ShiftLeft", ctrl ? "Control" : "Shift"),
          );
        });
        await waitFor(() => expect(clipboardCalls()).toHaveLength(1));
        expect(clipboard.readText).toHaveBeenCalledTimes(1);
        expect(
          inputs().some((event) => event.scancode === (ctrl ? 0x2f : 0x52)),
        ).toBe(false);
        await act(async () => {
          pending.resolve();
          await Promise.resolve();
        });
        await waitFor(() =>
          expect(
            inputs().filter((event) => event.scancode === (ctrl ? 0x2f : 0x52)),
          ).toHaveLength(2),
        );
        const all = inputs();
        const code = ctrl ? 0x1d : 0x2a;
        expect(
          all.filter((event) => event.scancode === code && event.pressed),
        ).toHaveLength(
          all.filter((event) => event.scancode === code && !event.pressed)
            .length,
        );
      },
    );
    it("suppresses overlapping toolbar pastes during one read/publication", async () => {
      const { result } = await connected();
      const pending = deferred<string>();
      clipboard.readText.mockReturnValueOnce(pending.promise);
      let first!: Promise<void>;
      act(() => {
        first = result.current.handlePasteFromClipboard();
      });
      await result.current.handlePasteFromClipboard();
      expect(clipboard.readText).toHaveBeenCalledTimes(1);
      await act(async () => {
        pending.resolve("only once");
        await first;
      });
      expect(clipboardCalls()).toHaveLength(1);
    });
    it("serializes remote writes and drops snapshots superseded while queued", async () => {
      await connected();
      const pending = deferred<void>();
      clipboard.writeText.mockReturnValueOnce(pending.promise);
      const data = (generation: number, text: string) =>
        mockListeners["rdp://clipboard-data"]({
          payload: { session_id: "rdp-session-123", generation, text },
        });
      await act(async () => {
        data(1, "first");
      });
      expect(clipboard.writeText).toHaveBeenCalledTimes(1);
      await act(async () => {
        data(2, "superseded");
        data(3, "latest");
      });
      expect(clipboard.writeText).toHaveBeenCalledTimes(1);
      await act(async () => {
        pending.resolve();
        await pending.promise;
      });
      expect(clipboard.writeText.mock.calls.map(([text]) => text)).toEqual([
        "first",
        "latest",
      ]);
    });
    it("does not write or request a background/unfocused remote clipboard and tracks newer generations", async () => {
      const { rerender } = await connected();
      renderActive = false;
      rerender();
      mockInvoke.mockClear();
      await act(async () => {
        mockListeners["rdp://clipboard-formats"]({
          payload: {
            session_id: "rdp-session-123",
            has_text: true,
            generation: 9,
          },
        });
        mockListeners["rdp://clipboard-data"]({
          payload: {
            session_id: "rdp-session-123",
            text: "background",
            generation: 9,
          },
        });
      });
      expect(clipboard.writeText).not.toHaveBeenCalled();
      expect(
        mockInvoke.mock.calls.filter(
          ([name]) => name === "rdp_clipboard_paste",
        ),
      ).toEqual([]);
      renderActive = true;
      rerender();
      await act(async () => {
        mockListeners["rdp://clipboard-data"]({
          payload: {
            session_id: "rdp-session-123",
            text: "stale",
            generation: 8,
          },
        });
      });
      expect(clipboard.writeText).not.toHaveBeenCalled();
      focus.mockReturnValue(false);
      await act(async () => {
        mockListeners["rdp://clipboard-data"]({
          payload: {
            session_id: "rdp-session-123",
            text: "unfocused",
            generation: 10,
          },
        });
      });
      expect(clipboard.writeText).not.toHaveBeenCalled();
    });
    it("fails closed when native policy ACK rejects and exposes reconnect feedback", async () => {
      const originalInvoke = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((name, args) =>
        name === "rdp_toggle_feature"
          ? Promise.reject(new Error("reconnect required"))
          : originalInvoke(name, args),
      );
      const hook = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(hook.result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      emitStatus("connected", "Connected");
      await waitFor(() =>
        expect(hook.result.current.clipboardPolicyStatus).toBe("error"),
      );
      await hook.result.current.handlePasteFromClipboard();
      expect(clipboard.readText).not.toHaveBeenCalled();
      expect(hook.result.current.clipboardCanSendToRemote).toBe(false);
    });
    it("recovers remote formats received before initial policy acknowledgment", async () => {
      const ack = deferred<void>();
      const originalInvoke = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((name, args) =>
        name === "rdp_toggle_feature"
          ? ack.promise
          : originalInvoke(name, args),
      );
      const hook = renderHook(() => useRDPClient(mockSession), {
        wrapper: hookWrapper,
      });
      await waitFor(() =>
        expect(hook.result.current.rdpSessionId).toBe("rdp-session-123"),
      );
      emitStatus("connected", "Connected");
      await act(async () => {
        mockListeners["rdp://clipboard-formats"]({
          payload: {
            session_id: "rdp-session-123",
            has_text: true,
            generation: 1,
          },
        });
      });
      expect(
        mockInvoke.mock.calls.filter(
          ([name]) => name === "rdp_clipboard_paste",
        ),
      ).toHaveLength(0);
      await act(async () => {
        ack.resolve();
      });
      await waitFor(() =>
        expect(
          mockInvoke.mock.calls.filter(
            ([name]) => name === "rdp_clipboard_paste",
          ),
        ).toHaveLength(1),
      );
    });
    it("requests the current remote clipboard when its background tab becomes active", async () => {
      renderActive = false;
      const { rerender } = await connected();
      mockInvoke.mockClear();
      await act(async () => {
        mockListeners["rdp://clipboard-formats"]({
          payload: {
            session_id: "rdp-session-123",
            has_text: true,
            generation: 2,
          },
        });
      });
      expect(
        mockInvoke.mock.calls.filter(
          ([name]) => name === "rdp_clipboard_paste",
        ),
      ).toHaveLength(0);
      renderActive = true;
      rerender();
      await waitFor(() =>
        expect(
          mockInvoke.mock.calls.filter(
            ([name]) => name === "rdp_clipboard_paste",
          ),
        ).toHaveLength(1),
      );
    });
    it("keeps the physical modifier down after paste until the real keyup", async () => {
      const { result } = await connected();
      mockInvoke.mockClear();
      act(() => {
        result.current.handleKeyDown(
          key("ControlLeft", "Control", { ctrlKey: true }),
        );
        result.current.handleKeyDown(key("KeyV", "v", { ctrlKey: true }));
        result.current.handleKeyUp(key("KeyV", "v", { ctrlKey: true }));
      });
      await waitFor(() =>
        expect(result.current.clipboardCanSendToRemote).toBe(true),
      );
      await waitFor(() =>
        expect(inputs().some((event) => event.scancode === 0x2f)).toBe(true),
      );
      let controlDown = false;
      for (const event of inputs())
        if (event.scancode === 0x1d) controlDown = event.pressed === true;
      expect(controlDown).toBe(true);
      act(() => {
        result.current.handleKeyDown(key("KeyC", "c", { ctrlKey: true }));
        result.current.handleKeyUp(key("KeyC", "c", { ctrlKey: true }));
        result.current.handleKeyUp(key("ControlLeft", "Control"));
      });
      await waitFor(() =>
        expect(
          inputs()
            .filter((event) => event.scancode === 0x1d)
            .slice(-1)[0]?.pressed,
        ).toBe(false),
      );
    });
    it("keeps paste singleflight until queued paste input is acknowledged", async () => {
      const { result } = await connected();
      const input = deferred<void>();
      const originalInvoke = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((name, args) =>
        name === "rdp_send_input" ? input.promise : originalInvoke(name, args),
      );
      mockInvoke.mockClear();
      let first!: Promise<void>;
      act(() => {
        first = result.current.handlePasteFromClipboard();
      });
      await waitFor(() => expect(inputs()).toHaveLength(4));
      await result.current.handlePasteFromClipboard();
      expect(clipboard.readText).toHaveBeenCalledTimes(1);
      await act(async () => {
        input.resolve();
        await first;
      });
      expect(result.current.clipboardCanSendToRemote).toBe(true);
    });
    it("shows reconnect feedback when the native clipboard read becomes unavailable", async () => {
      const { result } = await connected();
      await act(async () => {
        mockListeners["rdp://clipboard-unavailable"]({
          payload: {
            session_id: "rdp-session-123",
            reason: "reconnect-required",
          },
        });
      });
      expect(result.current.clipboardPolicyStatus).toBe("error");
      expect(result.current.clipboardCanSendToRemote).toBe(false);
      await result.current.handlePasteFromClipboard();
      expect(clipboard.readText).not.toHaveBeenCalled();
    });
    it("does not let a policy ABA release singleflight while paste input is still queued", async () => {
      const { result, rerender } = await connected();
      const input = deferred<void>();
      const originalInvoke = mockInvoke.getMockImplementation()!;
      mockInvoke.mockImplementation((name, args) =>
        name === "rdp_send_input" ? input.promise : originalInvoke(name, args),
      );
      let paste!: Promise<void>;
      act(() => {
        paste = result.current.handlePasteFromClipboard();
      });
      await waitFor(() => expect(inputs()).toHaveLength(4));
      direction("server-to-client");
      rerender();
      await waitFor(() =>
        expect(result.current.clipboardPolicyStatus).toBe("ready"),
      );
      direction("bidirectional");
      rerender();
      await waitFor(() =>
        expect(result.current.clipboardPolicyStatus).toBe("ready"),
      );
      await result.current.handlePasteFromClipboard();
      expect(clipboard.readText).toHaveBeenCalledTimes(1);
      await act(async () => {
        input.resolve();
        await paste;
      });
      expect(result.current.clipboardCanSendToRemote).toBe(true);
    });
    it("releases and forgets physical modifiers on focus loss before a later toolbar paste", async () => {
      const { result } = await connected();
      mockInvoke.mockClear();
      act(() =>
        result.current.handleKeyDown(
          key("ControlLeft", "Control", { ctrlKey: true }),
        ),
      );
      act(() => window.dispatchEvent(new Event("blur")));
      await waitFor(() =>
        expect(
          inputs()
            .filter((event) => event.scancode === 0x1d)
            .slice(-1)[0]?.pressed,
        ).toBe(false),
      );
      act(() => window.dispatchEvent(new Event("focus")));
      mockInvoke.mockClear();
      await act(async () => {
        await result.current.handlePasteFromClipboard();
      });
      expect(inputs()).toHaveLength(4);
      expect(
        inputs()
          .filter((event) => event.scancode === 0x1d)
          .map((event) => event.pressed),
      ).toEqual([true, false]);
    });
  });
});
