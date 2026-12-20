import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import {
  render,
  renderHook,
  screen,
  fireEvent,
  waitFor,
  cleanup,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getConnectionIconDefinition } from "../../src/utils/icons/connectionIconCatalog";
import {
  SessionManager,
  SESSION_MANAGER_FILTER_STORAGE_KEY,
} from "../../src/components/session/sessionManager/SessionManager";
import { ConnectionProvider } from "../../src/contexts/ConnectionContext";
import {
  ConnectionContext,
  type ConnectionState,
} from "../../src/contexts/ConnectionContextTypes";
import { ToastProvider } from "../../src/contexts/ToastContext";
import {
  Connection,
  ConnectionSession,
} from "../../src/types/connection/connection";
import { useUnifiedSessionManager } from "../../src/hooks/session/useUnifiedSessionManager";
import { invoke } from "@tauri-apps/api/core";
import {
  appendSSHSessionActivity,
  SSH_SESSION_ACTIVITY_STORAGE_KEY,
} from "../../src/utils/ssh/sshSessionActivity";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: ((data: unknown) => void) | null = null;
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

const RDP_SESSION = {
  id: "rdp-1",
  connection_id: "conn-1",
  host: "10.0.0.10",
  port: 3389,
  username: "Administrator",
  connected: true,
  desktop_width: 1920,
  desktop_height: 1080,
};

const RDP_STATS = {
  session_id: "rdp-1",
  uptime_secs: 90,
  bytes_received: 1024,
  bytes_sent: 2048,
  pdus_received: 10,
  pdus_sent: 8,
  frame_count: 200,
  fps: 24.5,
  input_events: 5,
  errors_recovered: 0,
  reactivations: 0,
  phase: "active",
};

const PROXY_SESSION = {
  session_id: "sess-1",
  target_url: "https://example.com",
  username: "admin",
  proxy_url: "http://127.0.0.1:5000/",
  created_at: "2026-01-01T12:00:00.000Z",
  request_count: 3,
  error_count: 0,
  last_error: null,
};

type InvokeOverride =
  unknown | ((command: string) => unknown | Promise<unknown>);

function mockInvoke(overrides: Record<string, InvokeOverride> = {}) {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args) => {
    if (cmd in overrides) {
      const override = overrides[cmd];
      return (
        typeof override === "function" ? await override(cmd) : override
      ) as never;
    }
    switch (cmd) {
      case "list_rdp_sessions":
        return [RDP_SESSION] as never;
      case "get_rdp_stats":
        return RDP_STATS as never;
      case "get_proxy_session_details":
        return [PROXY_SESSION] as never;
      case "get_proxy_request_log":
        return [] as never;
      case "get_rdp_logs":
        return [] as never;
      case "origin_browser_session_diagnostics":
        return { available: true, sessions: [] } as never;
      case "application_logs_list":
        return {
          files: [
            {
              id: "native-log",
              name: "native.log",
              modifiedUnixMs: 1791558000000,
              sizeBytes: 40,
              encrypted: false,
            },
          ],
          truncated: false,
        } as never;
      case "application_logs_read":
        return {
          text:
            (args as { source?: string })?.source === "browser"
              ? JSON.stringify({
                  version: 1,
                  stage: "ready",
                  timestampUnixMs: 1791558000000,
                })
              : "Native log fixture",
          truncated: false,
        } as never;
      case "disconnect_rdp":
      case "detach_rdp_session":
      case "rdp_sign_out":
      case "rdp_force_reboot":
      case "stop_basic_auth_proxy":
        return null as never;
      case "stop_all_proxy_sessions":
        return 1 as never;
      default:
        return null as never;
    }
  });
}

const CONNECTIONS: Connection[] = [
  {
    id: "conn-1",
    name: "Prod RDP",
    protocol: "rdp",
    hostname: "10.0.0.10",
    port: 3389,
  } as Connection,
];

const SSH_CONNECTION = {
  id: "conn-ssh",
  name: "Prod SSH",
  protocol: "ssh",
  hostname: "ssh.example.com",
  port: 22,
  username: "deploy",
} as Connection;

const SSH_SESSION: ConnectionSession = {
  id: "ssh-session-1",
  connectionId: "conn-ssh",
  name: "Prod SSH",
  status: "connected",
  startTime: new Date("2026-01-01T12:00:00.000Z"),
  protocol: "ssh",
  hostname: "ssh.example.com",
  backendSessionId: "backend-ssh-1",
  metrics: {
    connectionTime: 125,
    dataTransferred: 4096,
    latency: 18,
    throughput: 256,
  },
};

const NATIVE_SSH_SESSION = {
  id: "backend-ssh-1",
  config: {
    host: "ssh.example.com",
    port: 22,
    username: "deploy",
  },
  connected_at: "2026-01-01T12:00:00.000Z",
  last_activity: "2026-01-01T12:05:00.000Z",
  is_alive: true,
};

function renderManager(
  props: Partial<React.ComponentProps<typeof SessionManager>> = {},
) {
  return render(
    <ToastProvider>
      <ConnectionProvider>
        <SessionManager
          isVisible
          connections={CONNECTIONS}
          activeBackendSessionIds={["rdp-1"]}
          onClose={() => {}}
          thumbnailsEnabled={false}
          {...props}
        />
      </ConnectionProvider>
    </ToastProvider>,
  );
}

function renderUnifiedSessionManagerHook({
  sessions,
  connections = CONNECTIONS,
}: {
  sessions: ConnectionSession[];
  connections?: Connection[];
}) {
  const state: ConnectionState = {
    connections,
    sessions,
    selectedConnection: null,
    selectedConnectionIds: new Set<string>(),
    filter: {
      searchTerm: "",
      protocols: [],
      tags: [],
      colorTags: [],
      showRecent: false,
      showFavorites: false,
    },
    isLoading: false,
    sidebarCollapsed: false,
    tabGroups: [],
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <ConnectionContext.Provider
      value={{
        state,
        dispatch: vi.fn(),
        dispatchAndFlush: vi.fn(async () => {}),
        persistence: { dirty: false, saving: false, error: null },
        saveData: vi.fn(async () => {}),
        flushPendingSave: vi.fn(async () => {}),
        loadData: vi.fn(async () => true),
      }}
    >
      {children}
    </ConnectionContext.Provider>
  );

  return renderHook(
    () =>
      useUnifiedSessionManager({
        isVisible: true,
        connections,
        activeBackendSessionIds: ["rdp-1"],
        thumbnailsEnabled: false,
      }),
    { wrapper },
  );
}

function renderManagerWithConnectionState({
  sessions,
  connections = CONNECTIONS,
  managerProps = {},
}: {
  sessions: ConnectionSession[];
  connections?: Connection[];
  managerProps?: Partial<React.ComponentProps<typeof SessionManager>>;
}) {
  const state: ConnectionState = {
    connections,
    sessions,
    selectedConnection: null,
    selectedConnectionIds: new Set<string>(),
    filter: {
      searchTerm: "",
      protocols: [],
      tags: [],
      colorTags: [],
      showRecent: false,
      showFavorites: false,
    },
    isLoading: false,
    sidebarCollapsed: false,
    tabGroups: [],
  };
  const dispatch = vi.fn();

  render(
    <ToastProvider>
      <ConnectionContext.Provider
        value={{
          state,
          dispatch,
          dispatchAndFlush: vi.fn(async () => {}),
          persistence: { dirty: false, saving: false, error: null },
          saveData: vi.fn(async () => {}),
          flushPendingSave: vi.fn(async () => {}),
          loadData: vi.fn(async () => true),
        }}
      >
        <SessionManager
          isVisible
          connections={connections}
          activeBackendSessionIds={["rdp-1"]}
          onClose={() => {}}
          thumbnailsEnabled={false}
          {...managerProps}
        />
      </ConnectionContext.Provider>
    </ToastProvider>,
  );

  return { dispatch };
}

describe("SessionManager (unified RDP + internal proxy)", () => {
  it("uses native negotiated dimensions and the saved name with a separate tunnel icon", async () => {
    mockInvoke({
      list_rdp_sessions: [
        {
          id: "rdp-1",
          connectionId: "conn-1",
          host: "127.0.0.1",
          port: 50001,
          targetIdentity: { host: "10.0.0.10", port: 3389 },
          username: "Administrator",
          connected: true,
          desktopWidth: 1600,
          desktopHeight: 900,
        },
      ],
    });
    renderManager();
    await screen.findByText("Prod RDP");
    expect(screen.getByLabelText("Tunneled connection")).toBeInTheDocument();
    expect(screen.getByText(/1600×900/)).toBeInTheDocument();
    expect(screen.queryByText(/undefined×undefined/)).toBeNull();
    expect(screen.queryByText("127.0.0.1:50001")).toBeNull();
  });
  it.each(["ssh", "rdp"] as const)(
    "offers exact retained %s actor reattachment from Sessions",
    async (protocol) => {
      const actor = protocol === "ssh" ? "ssh-detached" : "rdp-1";
      mockInvoke({
        list_sessions:
          protocol === "ssh"
            ? [
                {
                  id: actor,
                  config: {
                    host: "fixture.example.test",
                    port: 22,
                    username: "fixture",
                  },
                  connected_at: "2026-09-01",
                  last_activity: "2026-09-01",
                  is_alive: true,
                },
              ]
            : [],
      });
      const onReattachSession = vi.fn();
      const retained: ConnectionSession = {
        id: "retained",
        backendSessionId: actor,
        connectionId: "conn-1",
        ownerDatabaseId: "db-a",
        protocol,
        hostname: "fixture.example.test",
        name: "Retained fixture",
        status: "connected",
        startTime: new Date(0),
        layout: {
          x: 0,
          y: 0,
          width: 100,
          height: 100,
          zIndex: 1,
          isDetached: true,
        },
      };
      renderManagerWithConnectionState({
        sessions: [retained],
        managerProps: { onReattachSession, activeBackendSessionIds: [] },
      });
      const button = await screen.findByTitle(
        `Reattach ${protocol.toUpperCase()} session`,
      );
      expect(button).toHaveClass("sor-icon-btn-xs");
      expect(button).not.toHaveClass("sor-option-chip");
      expect(button).toHaveTextContent("");
      expect(button).toHaveAccessibleName(/^Reattach /);
      expect(button.querySelector("svg")).toHaveAttribute(
        "aria-hidden",
        "true",
      );
      expect(button).toBeEnabled();
      fireEvent.click(button);
      expect(onReattachSession).toHaveBeenCalledExactlyOnceWith(
        actor,
        "conn-1",
      );
      expect(invoke).not.toHaveBeenCalledWith(
        protocol === "ssh" ? "connect_ssh" : "connect_rdp",
        expect.anything(),
      );
    },
  );

  it.each([
    ["attached", "connected", false],
    ["disconnected detached", "disconnected", true],
  ] as const)(
    "shows no Reattach button for %s sessions",
    async (_label, status, isDetached) => {
      mockInvoke({ list_sessions: [] });
      renderManagerWithConnectionState({
        sessions: [
          {
            id: "s1",
            backendSessionId: "rdp-1",
            connectionId: "conn-1",
            ownerDatabaseId: "db-a",
            protocol: "rdp",
            hostname: "fixture.example.test",
            name: "Fixture",
            status,
            startTime: new Date(0),
            layout: {
              x: 0,
              y: 0,
              width: 100,
              height: 100,
              zIndex: 1,
              isDetached,
            },
          },
        ],
        managerProps: { onReattachSession: vi.fn() },
      });
      await waitFor(() => expect(invoke).toHaveBeenCalled());
      expect(screen.queryByLabelText(/^Reattach /)).toBeNull();
    },
  );

  it("explains unavailable reattachment for an unknown live SSH actor instead of guessing its host", async () => {
    mockInvoke({
      list_sessions: [
        {
          id: "orphan",
          config: {
            host: "fixture.example.test",
            port: 22,
            username: "fixture",
          },
          connected_at: "2026-09-01",
          last_activity: "2026-09-01",
          is_alive: true,
        },
      ],
    });
    const onReattachSession = vi.fn();
    renderManagerWithConnectionState({
      sessions: [],
      managerProps: { onReattachSession },
    });
    const buttons = await screen.findAllByTitle(
      "The owning database association is unavailable; reconnect explicitly instead.",
    );
    expect(buttons.every((button) => button.hasAttribute("disabled"))).toBe(
      true,
    );
    for (const button of buttons) {
      expect(button).toHaveClass("sor-icon-btn-xs");
      expect(button).toHaveTextContent("");
    }
    expect(onReattachSession).not.toHaveBeenCalled();
  });
  it("wires SSH history reconnect to the host action and current saved connection", async () => {
    const onReconnect = vi.fn();
    appendSSHSessionActivity({
      sessionId: "archived-session",
      connectionId: SSH_CONNECTION.id,
      sessionName: "Archived SSH",
      hostname: SSH_CONNECTION.hostname,
      kind: "disconnected",
    });
    try {
      renderManager({ connections: [SSH_CONNECTION], onReconnect });
      fireEvent.click(screen.getByTestId("session-view-ssh-sessions"));
      fireEvent.click(screen.getByTestId("ssh-sessions-tab-logs"));
      fireEvent.click(
        screen.getByRole("button", { name: "Reconnect to Prod SSH" }),
      );
      await waitFor(() =>
        expect(onReconnect).toHaveBeenCalledExactlyOnceWith(SSH_CONNECTION),
      );
    } finally {
      localStorage.removeItem(SSH_SESSION_ACTIVITY_STORAGE_KEY);
    }
  });

  it("renders canonical native protocol geometry in session rows and filters", async () => {
    renderManager();
    const row = (await screen.findByText("Prod RDP")).closest("tr")!;
    const fingerprint = (svg: Element) => {
      const clone = svg.cloneNode(true) as Element;
      for (const node of Array.from(clone.querySelectorAll("[class]")))
        node.removeAttribute("class");
      return clone.innerHTML;
    };
    const expected = (key: string) => {
      const container = document.createElement("div");
      container.innerHTML = renderToStaticMarkup(
        createElement(getConnectionIconDefinition(key)!.icon),
      );
      return fingerprint(container.querySelector("svg")!);
    };
    const titleCell = screen.getByText("Prod RDP").closest("th")!;
    expect(row).toContainElement(titleCell);
    expect(fingerprint(titleCell.querySelector("svg")!)).toBe(
      expected("microsoft"),
    );
    expect(
      fingerprint(
        screen.getByTestId("session-filter-rdp").querySelector("svg")!,
      ),
    ).toBe(expected("microsoft"));
    expect(
      fingerprint(
        screen.getByTestId("session-filter-ssh").querySelector("svg")!,
      ),
    ).toBe(expected("ssh"));
  });
  it("does not capture unused thumbnails for the table even when previews are enabled globally", async () => {
    renderManager({ thumbnailsEnabled: true, thumbnailPolicy: "realtime" });
    await screen.findByText("Prod RDP");
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("get_rdp_stats", {
        sessionId: "rdp-1",
      }),
    );
    expect(
      vi
        .mocked(invoke)
        .mock.calls.some(([command]) => command === "rdp_get_thumbnail"),
    ).toBe(false);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem(SESSION_MANAGER_FILTER_STORAGE_KEY);
    mockInvoke();
  });

  afterEach(() => cleanup());

  it("keeps Application logs separate and preserves Action Log navigation requests", async () => {
    const Harness = ({ request }: { request: string }) => (
      <ToastProvider>
        <ConnectionProvider>
          <SessionManager
            isVisible
            connections={CONNECTIONS}
            onClose={() => {}}
            initialView="action-log"
            viewRequestId={request}
          />
        </ConnectionProvider>
      </ToastProvider>
    );
    const view = render(<Harness request="first" />);
    expect(
      screen.getByRole("button", { name: "Application logs" }),
    ).toHaveClass("sor-sidebar-tab");
    expect(
      screen.queryByRole("region", { name: "Application logs" }),
    ).toBeNull();
    expect(
      await screen.findByRole("region", { name: "Action Log" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.click(screen.getByTestId("session-view-sessions"));
    expect(screen.queryByRole("region", { name: "Action Log" })).toBeNull();
    view.rerender(<Harness request="second" />);
    expect(
      await screen.findByRole("region", { name: "Action Log" }),
    ).toBeVisible();
    expect(screen.getByTestId("session-view-action-log")).toHaveClass(
      "sor-sidebar-tab-active",
    );
  });

  it("manages API logins separately from stateless traffic and MCP clients", async () => {
    const rows = [
      {
        id: "login",
        principal: "admin",
        expiresAt: 2000000000,
        lastSeen: 1800000000,
        requests: 2,
      },
      {
        id: "key",
        principal: "api-key",
        expiresAt: null,
        lastSeen: 1800000000,
        requests: 4,
      },
    ];
    mockInvoke({
      api_list_sessions: () => [...rows],
      api_revoke_session: () => {
        rows.shift();
        return true;
      },
    });
    renderManager();
    fireEvent.click(screen.getByRole("button", { name: "API sessions" }));
    expect(await screen.findByText("Bearer · admin")).toBeVisible();
    expect(screen.getByText("Stateless")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(invoke).toHaveBeenCalledWith("api_revoke_session", {
      sessionId: "login",
    });
    await waitFor(() =>
      expect(screen.queryByText("Bearer · admin")).toBeNull(),
    );
    expect(screen.getByText("api-key")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "MCP sessions" }));
    expect(await screen.findByTestId("mcp-sessions-tab")).toBeVisible();
  });

  it("does not render when not visible", () => {
    renderManager({ isVisible: false });
    expect(screen.queryByText("Prod RDP")).not.toBeInTheDocument();
  });

  it("exposes native application logs and a single browser-journal route separately from Action Log", async () => {
    renderManager();
    fireEvent.click(screen.getByRole("button", { name: "Application logs" }));
    expect(
      await screen.findByRole("region", { name: "Application logs" }),
    ).toBeVisible();
    expect((await screen.findAllByText("Native log fixture"))[0]).toBeVisible();
    expect(invoke).toHaveBeenCalledWith("application_logs_list", {
      source: "application",
    });
    expect(screen.queryByRole("region", { name: "Action Log" })).toBeNull();
    fireEvent.click(screen.getByTestId("session-view-browser-logs"));
    expect(
      await screen.findByRole("region", { name: "Browser sessions" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Live sessions" }),
    ).toHaveAttribute("aria-pressed", "true");
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("origin_browser_session_diagnostics"),
    );
    expect(screen.getByTestId("browser-session-table")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Statistics" }));
    expect(
      await screen.findByRole("heading", {
        name: "Browser session statistics",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Browser startup journal" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Startup journal" }));
    expect(
      await screen.findByRole("region", { name: "Browser startup journal" }),
    ).toBeVisible();
    expect(
      (await screen.findAllByText("Native browser ready"))[0],
    ).toBeVisible();
    expect(invoke).toHaveBeenCalledWith("application_logs_list", {
      source: "browser",
    });
    expect(
      screen.queryByRole("region", { name: "Application logs" }),
    ).toBeNull();
    fireEvent.click(screen.getByTestId("session-view-action-log"));
    expect(
      await screen.findByRole("region", { name: "Action Log" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Browser startup journal" }),
    ).toBeNull();
  });

  it("groups sidebar views into labelled sections in a stable order", async () => {
    renderManager();
    await screen.findByText("Prod RDP");
    const nav = screen.getByRole("navigation", {
      name: "Session manager views",
    });
    const groups = within(nav).getAllByRole("group");
    expect(groups).toHaveLength(4);
    expect(
      groups.map((group) => [
        document.getElementById(group.getAttribute("aria-labelledby") ?? "")
          ?.textContent,
        within(group)
          .getAllByRole("button")
          .map((button) => button.getAttribute("data-testid")),
      ]),
    ).toEqual([
      [
        "Sessions",
        [
          "session-view-sessions",
          "session-view-ssh-sessions",
          "session-view-mcp-sessions",
          "session-view-api-sessions",
          "session-view-browser-logs",
        ],
      ],
      ["Remote Desktop", ["session-view-rdp-history", "session-view-rdp-logs"]],
      ["Proxy", ["session-view-proxy-logs", "session-view-proxy-stats"]],
      [
        "Activity",
        ["session-view-action-log", "session-view-application-logs"],
      ],
    ]);
    expect(
      screen.getByRole("group", { name: "Remote Desktop" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("session-view-sessions")).toHaveAttribute(
      "aria-current",
      "page",
    );
    fireEvent.click(screen.getByTestId("session-view-rdp-history"));
    expect(screen.getByTestId("session-view-rdp-history")).toHaveClass(
      "sor-sidebar-tab-active",
    );
    expect(screen.getByTestId("session-view-rdp-history")).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByTestId("session-view-sessions")).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("refreshes without manual refresh controls or an auto-update label", async () => {
    renderManager();
    await screen.findByText("Prod RDP");
    expect(screen.queryByText(/Updates automatically/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Refresh" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Auto-refresh", { exact: true }),
    ).not.toBeInTheDocument();
  });

  it("reserves the shared icon gutter for the session search placeholder", async () => {
    const rules = readFileSync("src/styles/forms.css", "utf8").match(
      /\.sor-form-input\.sor-form-input-icon-left\s*\{[^}]+\}/,
    )?.[0];
    expect(rules).toContain("padding-left: 2.25rem !important");
    const style = document.createElement("style");
    style.textContent = rules ?? "";
    document.head.appendChild(style);
    try {
      renderManager();
      await screen.findByText("Prod RDP");
      expect(
        getComputedStyle(
          screen.getByRole("searchbox", { name: "Search sessions" }),
        ).paddingLeft,
      ).toBe("2.25rem");
    } finally {
      style.remove();
    }
  });

  it("renders RDP and proxy sessions in an accessible management table", async () => {
    renderManager();
    expect(await screen.findByText("Prod RDP")).toBeInTheDocument();
    expect(await screen.findByText("https://example.com")).toBeInTheDocument();
    const table = screen.getByTestId("session-management-table");
    expect(table.tagName).toBe("TABLE");
    expect(
      within(table).getByRole("columnheader", { name: /name \/ target/i }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("columnheader", { name: /protocol/i }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("columnheader", { name: /status/i }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("columnheader", { name: /started/i }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("columnheader", { name: /last activity/i }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/1920×1080 · 1m 30s uptime · active/),
    ).toBeInTheDocument();
    const scrollRegion = screen.getByTestId("session-table-scroll-region");
    expect(scrollRegion).toHaveClass("flex-1", "min-h-0", "overflow-auto");
    const tableFrame = screen.getByTestId("session-table-frame");
    expect(tableFrame).toHaveClass("w-max", "min-w-full");
    expect(tableFrame).not.toHaveClass(
      "overflow-auto",
      "overflow-x-auto",
      "overflow-hidden",
    );
    expect(scrollRegion.parentElement).toHaveClass(
      "flex",
      "flex-col",
      "min-h-0",
      "overflow-hidden",
    );
  });

  it("renders protocol counts with stable spacing and one accessible summary", async () => {
    mockInvoke({
      list_rdp_sessions: [],
      get_proxy_session_details: [],
      list_sessions: [],
    });
    renderManager({ activeBackendSessionIds: [] });

    const summary = await screen.findByTestId("session-source-summary");
    expect(summary).toHaveTextContent("0 RDP · 0 SSH · 0 proxy · 0 tabs");
    expect(summary).toHaveAccessibleName("0 RDP · 0 SSH · 0 proxy · 0 tabs");
    expect(summary).not.toHaveTextContent("0SSH");
  });

  it("filters to RDP only and hides proxy rows", async () => {
    renderManager();
    await screen.findByText("Prod RDP");
    fireEvent.click(screen.getByTestId("session-filter-rdp"));
    expect(screen.getByText("Prod RDP")).toBeInTheDocument();
    expect(screen.queryByText("https://example.com")).not.toBeInTheDocument();
  });

  it("filters to proxy only and hides RDP rows", async () => {
    renderManager();
    await screen.findByText("https://example.com");
    fireEvent.click(screen.getByTestId("session-filter-proxy"));
    expect(screen.getByText("https://example.com")).toBeInTheDocument();
    expect(screen.queryByText("Prod RDP")).not.toBeInTheDocument();
  });

  it("shows clear icon filters and persists the selected filter", async () => {
    const first = renderManager();
    await screen.findByText("Prod RDP");

    for (const id of [
      "all",
      "rdp",
      "ssh",
      "proxy",
      "connections",
      "tools",
      "winmgmt",
      "integrations",
    ]) {
      expect(
        screen.getByTestId(`session-filter-${id}`).querySelector("svg"),
      ).not.toBeNull();
    }

    fireEvent.click(screen.getByTestId("session-filter-proxy"));
    expect(localStorage.getItem(SESSION_MANAGER_FILTER_STORAGE_KEY)).toBe(
      "proxy",
    );
    first.unmount();

    renderManager();
    await screen.findByText("https://example.com");
    expect(screen.getByTestId("session-filter-proxy")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("searches and sorts the session table", async () => {
    renderManager();
    await screen.findByText("Prod RDP");

    fireEvent.change(screen.getByTestId("session-search"), {
      target: { value: "example.com" },
    });
    expect(screen.getByText("https://example.com")).toBeInTheDocument();
    expect(screen.queryByText("Prod RDP")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("session-search"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: /sort by name/i }));
    const rows = within(screen.getByTestId("session-management-table"))
      .getAllByRole("row")
      .slice(1);
    expect(rows[0]).toHaveTextContent("https://example.com");
    expect(rows[1]).toHaveTextContent("Prod RDP");
  });

  it("lists native SSH sessions once, filters them, and disconnects them", async () => {
    mockInvoke({ list_sessions: [NATIVE_SSH_SESSION] });
    const { dispatch } = renderManagerWithConnectionState({
      sessions: [SSH_SESSION],
      connections: [...CONNECTIONS, SSH_CONNECTION],
    });

    expect(
      await screen.findByTestId("session-table-row-ssh:backend-ssh-1"),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Prod SSH")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("session-filter-ssh"));
    expect(screen.getByText("Prod SSH")).toBeInTheDocument();
    expect(screen.queryByText("Prod RDP")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Disconnect SSH session Prod SSH",
      }),
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("disconnect_ssh", {
        sessionId: "backend-ssh-1",
      });
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({ status: "disconnected" }),
      }),
    );
  });

  it("keeps an orphaned RDP VPN cleanup retry visible under the RDP filter", async () => {
    mockInvoke({
      list_rdp_sessions: [],
      get_proxy_session_details: [],
      list_sessions: [],
    });
    const orphanedRdp: ConnectionSession = {
      id: "rdp-cleanup-retry",
      connectionId: "conn-1",
      name: "Prod RDP cleanup",
      status: "error",
      startTime: new Date("2026-01-01T12:00:00.000Z"),
      protocol: "rdp",
      hostname: "10.0.0.10",
      vpnLeaseOwnerId: "owner-current",
      vpnLeaseOwnerIds: ["owner-previous", "owner-current"],
      errorMessage:
        "RDP disconnected, but VPN cleanup needs attention. Retry disconnect to finish cleanup.",
    };

    renderManagerWithConnectionState({ sessions: [orphanedRdp] });
    expect(await screen.findByText("Prod RDP cleanup")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("session-filter-rdp"));
    expect(screen.getByText("Prod RDP cleanup")).toBeInTheDocument();
    expect(
      screen.getByText(/VPN cleanup needs attention/i),
    ).toBeInTheDocument();
  });

  it("does not duplicate an RDP cleanup retry while its retained native row is visible", async () => {
    const retainedCleanup: ConnectionSession = {
      id: "rdp-cleanup-retained",
      connectionId: "conn-1",
      name: "Prod RDP cleanup",
      status: "error",
      startTime: new Date("2026-01-01T12:00:00.000Z"),
      protocol: "rdp",
      hostname: "10.0.0.10",
      backendSessionId: RDP_SESSION.id,
      vpnLeaseOwnerId: "owner-current",
      vpnLeaseOwnerIds: ["owner-current"],
      errorMessage:
        "RDP disconnected, but VPN cleanup needs attention. Retry disconnect to finish cleanup.",
    };
    const { result } = renderUnifiedSessionManagerHook({
      sessions: [retainedCleanup],
    });

    await waitFor(() => expect(result.current.rdpRows).toHaveLength(1));
    expect(result.current.frontendConnectionRows).toHaveLength(0);
    expect(
      result.current.rows.filter((row) => row.kind === "rdp"),
    ).toHaveLength(1);
  });

  it("projects source timing/errors and retains only display-safe SSH fields", async () => {
    mockInvoke({
      list_sessions: [
        {
          ...NATIVE_SSH_SESSION,
          config: {
            ...NATIVE_SSH_SESSION.config,
            password: "must-not-survive",
            private_key_path: "C:/secret/id_ed25519",
            proxy_config: { password: "also-secret" },
          },
        },
      ],
      get_rdp_stats: { ...RDP_STATS, last_error: "frame decode failed" },
      get_proxy_session_details: [
        { ...PROXY_SESSION, error_count: 1, last_error: "upstream reset" },
      ],
    });
    const { result } = renderUnifiedSessionManagerHook({
      sessions: [],
      connections: CONNECTIONS,
    });

    await waitFor(() => {
      expect(result.current.sshRows).toHaveLength(1);
      expect(result.current.proxyRows).toHaveLength(1);
      expect(result.current.rdpRows[0]?.rdpStats).toBeDefined();
    });
    expect(result.current.sshRows[0].sshSession?.config).toEqual({
      host: "ssh.example.com",
      port: 22,
      username: "deploy",
    });
    expect(result.current.proxyRows[0].startedAt?.toISOString()).toBe(
      PROXY_SESSION.created_at,
    );
    expect(result.current.proxyRows[0].errorMessage).toBe("upstream reset");
    expect(result.current.rdpRows[0].errorMessage).toBe("frame decode failed");
    expect(result.current.rdpRows[0].startedAt).toBeInstanceOf(Date);
  });

  it("shows RDP and proxy errors without dropping useful table details", async () => {
    mockInvoke({
      get_rdp_stats: { ...RDP_STATS, last_error: "frame decode failed" },
      get_proxy_session_details: [
        { ...PROXY_SESSION, error_count: 1, last_error: "upstream reset" },
      ],
    });
    renderManager();

    expect(
      await screen.findByText(
        /1920×1080 · 1m 30s uptime · active.*Error: frame decode failed/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/3 requests · 1 error · Error: upstream reset/),
    ).toBeInTheDocument();
  });

  it("confirms or cancels ending selected mixed-source sessions", async () => {
    renderManager();
    await screen.findByText("Prod RDP");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Prod RDP" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select https://example.com" }),
    );
    fireEvent.click(screen.getByTestId("session-end-selected"));
    expect(screen.getByText("End Selected Sessions")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(invoke).not.toHaveBeenCalledWith("disconnect_rdp", {
      sessionId: "rdp-1",
    });
    expect(invoke).not.toHaveBeenCalledWith("stop_basic_auth_proxy", {
      sessionId: "sess-1",
    });

    fireEvent.click(screen.getByTestId("session-end-selected"));
    fireEvent.click(screen.getByRole("button", { name: "End Sessions" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "rdp-1",
      });
      expect(invoke).toHaveBeenCalledWith("stop_basic_auth_proxy", {
        sessionId: "sess-1",
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-completed",
        "2",
      ),
    );
    expect(screen.queryByTestId("session-close-retry")).not.toBeInTheDocument();
  });

  it("keeps failed frontend closes selected and retries only unfinished work", async () => {
    mockInvoke({
      list_rdp_sessions: [],
      get_proxy_session_details: [],
      list_sessions: [],
    });
    const sessions = Array.from({ length: 3 }, (_, index) => ({
      id: `telnet-${index}`,
      connectionId: `connection-${index}`,
      name: `Telnet ${index}`,
      status: "connected" as const,
      startTime: new Date("2026-01-01T12:00:00.000Z"),
      protocol: "telnet",
      hostname: `host-${index}`,
    }));
    const attempts = new Map<string, number>();
    const onCloseSession = vi.fn(async (sessionId: string) => {
      const attempt = (attempts.get(sessionId) ?? 0) + 1;
      attempts.set(sessionId, attempt);
      return sessionId !== "telnet-1" || attempt > 1;
    });
    renderManagerWithConnectionState({
      sessions,
      managerProps: {
        onCloseSession,
        sessionCloseConcurrency: 2,
        sessionCloseYieldControl: async () => Promise.resolve(),
      },
    });

    expect(await screen.findByText("Telnet 0")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Select all sessions on this page",
      }),
    );
    fireEvent.click(screen.getByTestId("session-end-selected"));
    fireEvent.click(screen.getByRole("button", { name: "End Sessions" }));

    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-failed",
        "1",
      ),
    );
    expect(onCloseSession).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("session-close-retry")).toHaveTextContent(
      "Retry 1",
    );

    fireEvent.click(screen.getByTestId("session-close-retry"));
    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-completed",
        "3",
      ),
    );
    expect(onCloseSession).toHaveBeenCalledTimes(4);
    expect(attempts).toEqual(
      new Map([
        ["telnet-0", 1],
        ["telnet-1", 2],
        ["telnet-2", 1],
      ]),
    );
    expect(screen.queryByTestId("session-close-retry")).not.toBeInTheDocument();
  });

  it("keeps a rejected proxy stop invoke retryable", async () => {
    const stopProxy = vi
      .fn()
      .mockRejectedValueOnce(new Error("proxy stop rejected"))
      .mockResolvedValue(undefined);
    mockInvoke({ stop_basic_auth_proxy: stopProxy });
    renderManager({ sessionCloseYieldControl: async () => Promise.resolve() });

    expect(await screen.findByText("https://example.com")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select https://example.com" }),
    );
    fireEvent.click(screen.getByTestId("session-end-selected"));
    fireEvent.click(screen.getByRole("button", { name: "End Sessions" }));

    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-failed",
        "1",
      ),
    );
    expect(stopProxy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("session-close-retry")).toHaveTextContent(
      "Retry 1",
    );

    fireEvent.click(screen.getByTestId("session-close-retry"));
    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-completed",
        "1",
      ),
    );
    expect(stopProxy).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("session-close-retry")).not.toBeInTheDocument();
  });

  it("keeps a successful proxy stop complete when its refresh fails", async () => {
    let rejectNextRefresh = false;
    let stopAttempts = 0;
    const stopProxy = vi.fn(async () => {
      stopAttempts++;
      if (stopAttempts === 1) rejectNextRefresh = true;
    });
    const getProxySessions = vi.fn(async () => {
      if (rejectNextRefresh) {
        rejectNextRefresh = false;
        throw new Error("proxy refresh rejected");
      }
      return [PROXY_SESSION];
    });
    mockInvoke({
      stop_basic_auth_proxy: stopProxy,
      get_proxy_session_details: getProxySessions,
    });
    renderManager({ sessionCloseYieldControl: async () => Promise.resolve() });

    expect(await screen.findByText("https://example.com")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select https://example.com" }),
    );
    fireEvent.click(screen.getByTestId("session-end-selected"));
    fireEvent.click(screen.getByRole("button", { name: "End Sessions" }));

    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-completed",
        "1",
      ),
    );
    expect(stopProxy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("session-close-retry")).not.toBeInTheDocument();
    expect(screen.queryByText("https://example.com")).not.toBeInTheDocument();
  });

  it("blocks a duplicate close batch while timed-out cleanup is still settling", async () => {
    mockInvoke({
      list_rdp_sessions: [],
      get_proxy_session_details: [],
      list_sessions: [],
    });
    const sessions = ["first", "second"].map((id) => ({
      id,
      connectionId: `connection-${id}`,
      name: `Session ${id}`,
      status: "connected" as const,
      startTime: new Date("2026-01-01T12:00:00.000Z"),
      protocol: "telnet",
      hostname: `${id}.example.com`,
    }));
    let releaseFirst: (() => void) | undefined;
    const attempts = new Map<string, number>();
    const onCloseSession = vi.fn(async (sessionId: string) => {
      attempts.set(sessionId, (attempts.get(sessionId) ?? 0) + 1);
      if (sessionId === "first") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return true;
    });
    renderManagerWithConnectionState({
      sessions,
      connections: [],
      managerProps: {
        onCloseSession,
        sessionCloseConcurrency: 1,
        sessionCloseTimeoutMs: 20,
        sessionCloseYieldControl: async () => Promise.resolve(),
      },
    });

    expect(await screen.findByText("Session first")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Session first" }),
    );
    fireEvent.click(screen.getByTestId("session-end-selected"));
    fireEvent.click(screen.getByRole("button", { name: "End Sessions" }));
    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-timed-out",
        "1",
      ),
    );

    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Session second" }),
    );
    const endSelected = screen.getByTestId("session-end-selected");
    expect(endSelected).toBeDisabled();
    fireEvent.click(endSelected);
    expect(
      screen.queryByRole("button", { name: "End Sessions" }),
    ).not.toBeInTheDocument();
    expect(attempts).toEqual(new Map([["first", 1]]));

    releaseFirst?.();
    await waitFor(() => expect(endSelected).not.toBeDisabled());
    expect(endSelected).toHaveTextContent("End selected (1)");
    fireEvent.click(endSelected);
    fireEvent.click(screen.getByRole("button", { name: "End Sessions" }));
    await waitFor(() =>
      expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
        "data-completed",
        "1",
      ),
    );
    expect(screen.getByTestId("session-close-progress")).toHaveAttribute(
      "data-timed-out",
      "0",
    );
    expect(attempts).toEqual(
      new Map([
        ["first", 1],
        ["second", 1],
      ]),
    );
  });

  it("renders frontend SSH sessions in the same Session Manager panel", async () => {
    renderManagerWithConnectionState({
      sessions: [SSH_SESSION],
      connections: [...CONNECTIONS, SSH_CONNECTION],
    });

    expect(await screen.findByText("Prod SSH")).toBeInTheDocument();
    expect(
      screen.getByTestId("session-table-row-ssh:ssh-session-1"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("session-filter-connections"));

    expect(screen.getByText("Prod SSH")).toBeInTheDocument();
    expect(screen.queryByText("https://example.com")).not.toBeInTheDocument();
  });

  it("paginates large session collections without rendering every row", async () => {
    mockInvoke({
      list_rdp_sessions: [],
      get_proxy_session_details: [],
      list_sessions: [],
    });
    const sessions = Array.from({ length: 55 }, (_, index) => {
      const number = String(index + 1).padStart(3, "0");
      return {
        id: `telnet-${number}`,
        connectionId: `connection-${number}`,
        name: `Session ${number}`,
        status: "connected" as const,
        startTime: new Date("2026-01-01T12:00:00.000Z"),
        protocol: "telnet",
        hostname: `host-${number}.example.com`,
      } satisfies ConnectionSession;
    });

    renderManagerWithConnectionState({ sessions, connections: [] });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_rdp_sessions");
      expect(invoke).toHaveBeenCalledWith("get_proxy_session_details");
      expect(invoke).toHaveBeenCalledWith("list_sessions");
    });
    fireEvent.click(screen.getByRole("button", { name: /sort by name/i }));
    fireEvent.change(screen.getByTestId("session-page-size"), {
      target: { value: "25" },
    });

    expect(screen.getByText("Session 001")).toBeInTheDocument();
    expect(screen.queryByText("Session 026")).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId("session-management-table")).getAllByRole(
        "row",
      ),
    ).toHaveLength(26);

    fireEvent.click(screen.getByTestId("session-next-page"));
    expect(screen.getByText("Session 026")).toBeInTheDocument();
    expect(screen.queryByText("Session 001")).not.toBeInTheDocument();
  });

  it("RDP disconnect action calls the RDP source handler", async () => {
    renderManager();
    await screen.findByText("Prod RDP");
    fireEvent.click(await screen.findByTitle("Disconnect RDP session"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("disconnect_rdp", {
        sessionId: "rdp-1",
      });
    });
  });

  it("RDP sign-out action calls the RDP source handler", async () => {
    renderManager();
    await screen.findByText("Prod RDP");
    fireEvent.click(await screen.findByTitle("Sign out RDP session"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("rdp_sign_out", {
        sessionId: "rdp-1",
      });
    });
  });

  it("proxy stop action calls the proxy source handler", async () => {
    renderManager();
    await screen.findByText("https://example.com");
    fireEvent.click(await screen.findByTitle("Stop proxy session"));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("stop_basic_auth_proxy", {
        sessionId: "sess-1",
      });
    });
  });

  it("absorbs the proxy Stats sub-view", async () => {
    renderManager();
    await screen.findByText("https://example.com");
    fireEvent.click(screen.getByTestId("session-view-proxy-stats"));
    expect(await screen.findByText("Proxy statistics")).toBeInTheDocument();
  });

  it("absorbs the proxy request-log sub-view", async () => {
    mockInvoke({
      get_proxy_request_log: [
        {
          session_id: "sess-1",
          method: "GET",
          url: "https://example.com/api/status",
          status: 200,
          error: null,
          timestamp: "2026-01-01T12:00:01.000Z",
        },
      ],
    });
    renderManager();
    await screen.findByText("https://example.com");
    fireEvent.click(screen.getByTestId("session-view-proxy-logs"));
    expect(
      await screen.findByText("https://example.com/api/status"),
    ).toBeInTheDocument();
  });

  it.each(["http", "https"] as const)(
    "labels %s frontend sessions as Browser without changing session identity or proxy labels",
    async (protocol) => {
      const session: ConnectionSession = { ...SSH_SESSION, protocol };
      const { result } = renderUnifiedSessionManagerHook({
        sessions: [session],
        connections: [],
      });
      await waitFor(() => expect(result.current.rdpRows).toHaveLength(1));
      expect(result.current.frontendConnectionRows[0]).toMatchObject({
        uid: `${protocol}:${session.id}`,
        kind: protocol,
        protocol,
        groupKey: protocol,
        kindLabel: `Browser (${protocol.toUpperCase()})`,
        groupLabel: `Browser (${protocol.toUpperCase()})`,
      });
      expect(result.current.frontendConnectionRows[0].frontendSession).toBe(
        session,
      );
      expect(result.current.proxyRows[0]).toMatchObject({
        kindLabel: "HTTP / HTTPS Proxy",
      });
    },
  );

  it("projects SSH frontend sessions from ConnectionContext into unified rows", async () => {
    const { result } = renderUnifiedSessionManagerHook({
      sessions: [SSH_SESSION],
      connections: [...CONNECTIONS, SSH_CONNECTION],
    });

    await waitFor(() => expect(result.current.rdpRows).toHaveLength(1));

    const sshRow = result.current.frontendConnectionRows[0];

    expect(sshRow).toMatchObject({
      uid: "ssh:ssh-session-1",
      kind: "ssh",
      source: "frontend",
      bucket: "connection",
      kindLabel: "SSH",
      groupKey: "ssh",
      groupLabel: "SSH",
      nativeId: "ssh-session-1",
      title: "Prod SSH",
      subtitle: "deploy@ssh.example.com:22",
      status: "connected",
      connectionId: "conn-ssh",
      protocol: "ssh",
      hostname: "ssh.example.com",
      username: "deploy",
      metrics: SSH_SESSION.metrics,
    });
    expect(sshRow.frontendSession).toBe(SSH_SESSION);
    expect(result.current.frontendRows).toContain(sshRow);
    expect(result.current.rows).toContain(sshRow);
  });
});
