import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionTabs } from "../../src/components/session/SessionTabs";
import {
  createIconExplorerSession,
  createWebPopupSession,
} from "../../src/components/app/toolSession";
import { publishIconLibrary } from "../../src/utils/icons/iconLibraryRuntime";
import { parsePassiveSvg } from "../../src/utils/icons/iconLibrary";
import type {
  Connection,
  ConnectionSession,
  TabGroup,
} from "../../src/types/connection/connection";
import {
  clearRuntimeConnectionsForTests,
  registerRuntimeConnection,
} from "../../src/utils/session/runtimeConnectionRegistry";

const mockDispatch = vi.fn();

let mockSessions: ConnectionSession[] = [];
let mockConnections: Connection[] = [];
let mockTabGroups: TabGroup[] = [];

vi.mock("../../src/contexts/useConnections", () => ({
  useConnections: () => ({
    state: {
      sessions: mockSessions,
      connections: mockConnections,
      tabGroups: mockTabGroups,
    },
    dispatch: mockDispatch,
  }),
}));

vi.mock("../../src/contexts/SettingsContext", () => ({
  useSettings: () => ({
    settings: {
      defaultTabColor: "",
    },
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: vi.fn(() => Promise.resolve([])),
}));

const onSessionSelect = vi.fn();
const onSessionClose = vi.fn();
const onSessionDetach = vi.fn();
const onSessionRetryClose = vi.fn();
const onSessionForceClose = vi.fn();

const originalScrollWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollWidth",
);
const originalClientWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientWidth",
);

const forceTabOverflow = () => {
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get() {
      return (this as HTMLElement).dataset.testid === "session-tabs-scroll"
        ? 500
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() {
      return (this as HTMLElement).dataset.testid === "session-tabs-scroll"
        ? 100
        : 0;
    },
  });
};

const restoreTabSizing = () => {
  if (originalScrollWidth) {
    Object.defineProperty(
      HTMLElement.prototype,
      "scrollWidth",
      originalScrollWidth,
    );
  } else {
    delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  }

  if (originalClientWidth) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientWidth",
      originalClientWidth,
    );
  } else {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
};

const renderTabs = (props?: Partial<ComponentProps<typeof SessionTabs>>) =>
  render(
    <SessionTabs
      activeSessionId="s1"
      onSessionSelect={onSessionSelect}
      onSessionClose={onSessionClose}
      onSessionDetach={onSessionDetach}
      {...props}
    />,
  );

describe("SessionTabs accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockSessions = [
      {
        id: "s1",
        connectionId: "c1",
        name: "Session One",
        status: "connected",
        startTime: new Date("2026-01-01T00:00:00.000Z"),
        protocol: "ssh",
        hostname: "host-1",
      },
      {
        id: "s2",
        connectionId: "c2",
        name: "Session Two",
        status: "disconnected",
        startTime: new Date("2026-01-01T00:00:00.000Z"),
        protocol: "ssh",
        hostname: "host-2",
      },
    ];

    mockConnections = [
      {
        id: "c1",
        name: "Connection One",
        protocol: "ssh",
        hostname: "host-1",
        port: 22,
        isGroup: false,
        createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
        updatedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
      },
      {
        id: "c2",
        name: "Connection Two",
        protocol: "ssh",
        hostname: "host-2",
        port: 22,
        isGroup: false,
        createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
        updatedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
      },
    ];

    mockTabGroups = [
      {
        id: "g1",
        name: "Ops",
        color: "#22c55e",
        collapsed: false,
      },
    ];
  });

  afterEach(() => {
    restoreTabSizing();
    clearRuntimeConnectionsForTests();
    publishIconLibrary(undefined, { ready: false });
  });

  it("sets and resets an independent tab color from eleven preset swatches", () => {
    mockConnections[0] = { ...mockConnections[0], tabColor: "#ef4444" };
    mockSessions[1] = {
      ...mockSessions[1],
      connectionId: mockSessions[0].connectionId,
    };
    const renderSessionTabs = () => (
      <SessionTabs
        activeSessionId="s1"
        onSessionSelect={onSessionSelect}
        onSessionClose={onSessionClose}
        onSessionDetach={onSessionDetach}
      />
    );
    const view = render(renderSessionTabs());
    const first = screen.getByRole("tab", { name: "Session One" });
    const second = screen.getByRole("tab", { name: "Session Two" });
    fireEvent.keyDown(first, { key: "F10", shiftKey: true });
    const colors = within(screen.getByRole("group", { name: "Tab color" }));
    expect(colors.getAllByRole("menuitemradio")).toHaveLength(12);
    fireEvent.click(colors.getByRole("menuitemradio", { name: "Cyan" }));
    const action = {
      type: "UPDATE_SESSION",
      payload: { id: "s1", tabColor: "#06b6d4" },
    };
    expect(mockDispatch).toHaveBeenCalledWith(action);
    mockSessions[0] = { ...mockSessions[0], ...action.payload };
    view.rerender(renderSessionTabs());
    expect(within(first).getByTestId("session-tab-tint")).toHaveStyle({
      backgroundColor: "rgb(6, 182, 212)",
    });
    expect(within(second).getByTestId("session-tab-tint")).toHaveStyle({
      backgroundColor: "rgb(239, 68, 68)",
    });
    fireEvent.contextMenu(first);
    expect(screen.getByRole("menuitemradio", { name: "Cyan" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Use inherited color" }),
    );
    expect(mockDispatch).toHaveBeenCalledWith({
      type: "UPDATE_SESSION",
      payload: { id: "s1", tabColor: undefined },
    });
  });

  it("shows the canonical Icon Explorer glyph on its independent tool tab", () => {
    mockSessions = [createIconExplorerSession()];
    const { container } = renderTabs({ activeSessionId: "icon-explorer-main" });
    expect(
      container.querySelector('[data-session-icon="tool:iconExplorer"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-session-icon="tool:unknown"]'),
    ).toBeNull();
  });

  it("keeps Take Control as a closeable top-level tab with detachment disabled", () => {
    mockSessions = [createWebPopupSession("popup", mockSessions[0])];
    const { container } = renderTabs({ activeSessionId: "popup" });
    expect(
      container.querySelector('[data-session-icon="tool:webPopup"]'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Detach Take Control" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Close Take Control" }));
    expect(onSessionClose).toHaveBeenCalledWith("popup");
    expect(onSessionDetach).not.toHaveBeenCalled();
  });

  it("reveals the active tab only in its horizontal lane", () => {
    forceTabOverflow();
    const { rerender } = renderTabs({ activeSessionId: undefined });
    const lane = screen.getByTestId("session-tabs-scroll");
    const tab = screen.getByRole("tab", { name: /session two/i });
    const laneRect = vi.spyOn(lane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 100,
      top: 30,
      bottom: 70,
      width: 100,
      height: 40,
      x: 0,
      y: 30,
      toJSON: () => ({}),
    });
    const tabRect = vi.spyOn(tab, "getBoundingClientRect").mockReturnValue({
      left: 300,
      right: 400,
      top: 30,
      bottom: 70,
      width: 100,
      height: 40,
      x: 300,
      y: 30,
      toJSON: () => ({}),
    });
    const scroll = vi.spyOn(tab, "scrollIntoView");
    lane.scrollTop = 13;
    rerender(
      <SessionTabs
        activeSessionId="s2"
        onSessionSelect={onSessionSelect}
        onSessionClose={onSessionClose}
        onSessionDetach={onSessionDetach}
      />,
    );
    expect(lane.scrollLeft).toBe(300);
    expect(lane.scrollTop).toBe(13);
    expect(scroll).not.toHaveBeenCalled();
    laneRect.mockRestore();
    tabRect.mockRestore();
    scroll.mockRestore();
  });

  it("reacts to committed custom-icon deletion without polling or a settings-context rerender", () => {
    const key = "custom:12345678-1234-4123-8123-123456789abc";
    publishIconLibrary(
      {
        version: 1,
        customIcons: [
          {
            key,
            label: "Custom session icon",
            notes: "",
            svg: parsePassiveSvg(
              '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
            ),
          },
        ],
        builtInOverrides: {},
      },
      { ready: true },
    );
    mockConnections[0] = { ...mockConnections[0], icon: key };
    const { container } = renderTabs();
    expect(
      container.querySelector('[data-session-icon="' + key + '"]'),
    ).toBeInTheDocument();
    act(() =>
      publishIconLibrary(
        { version: 1, customIcons: [], builtInOverrides: {} },
        { ready: true },
      ),
    );
    expect(
      container.querySelector('[data-session-icon="' + key + '"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-session-icon="ssh"]'),
    ).toBeInTheDocument();
  });

  it("shows that no session is selected when the tab list is empty", () => {
    mockSessions = [];

    renderTabs({ activeSessionId: undefined });

    expect(screen.getByText("No session selected")).toBeInTheDocument();
    expect(screen.getByText("No session selected")).toHaveClass("select-none");
    expect(screen.queryByText("No active sessions")).not.toBeInTheDocument();
  });

  it("exposes tablist and tab semantics", () => {
    renderTabs();

    const tablist = screen.getByRole("tablist", { name: /session tabs/i });
    expect(tablist).toBeInTheDocument();

    const firstTab = screen.getByRole("tab", { name: /session one/i });
    const secondTab = screen.getByRole("tab", { name: /session two/i });

    expect(firstTab).toHaveAttribute("aria-selected", "true");
    expect(secondTab).toHaveAttribute("aria-selected", "false");
    expect(firstTab).toHaveAttribute("aria-controls", "session-main-panel");
    expect(secondTab).toHaveAttribute("aria-controls", "session-main-panel");
  });

  it("exposes the session status on the tab for e2e observability", () => {
    mockSessions[1] = { ...mockSessions[1], status: "error" };

    renderTabs();

    expect(screen.getByRole("tab", { name: /session one/i })).toHaveAttribute(
      "data-session-status",
      "connected",
    );
    expect(screen.getByRole("tab", { name: /session two/i })).toHaveAttribute(
      "data-session-status",
      "error",
    );
  });

  it("uses canonical saved, protocol, brand, integration, and tool icons", () => {
    const makeSession = (
      id: string,
      protocol: string,
      connectionId = `connection-${id}`,
    ): ConnectionSession => ({
      id,
      connectionId,
      name: id,
      status: "connected",
      startTime: new Date("2026-01-01T00:00:00.000Z"),
      protocol,
      hostname: `${id}.example.test`,
    });
    const makeConnection = (
      id: string,
      protocol: Connection["protocol"],
      overrides: Partial<Connection> = {},
    ): Connection => ({
      id: `connection-${id}`,
      name: id,
      protocol,
      hostname: `${id}.example.test`,
      port: 22,
      isGroup: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    });

    mockSessions = [
      makeSession("ssh-built-in", "ssh"),
      makeSession("saved-override", "ssh"),
      makeSession("database-brand", "postgresql"),
      makeSession("cloud-brand", "azure"),
      makeSession("tactical-website", "https"),
      makeSession("integration-brand", "integration:nginx"),
      makeSession("settings-tool", "tool:settings", "tool-settings"),
    ];
    mockConnections = [
      makeConnection("ssh-built-in", "ssh"),
      makeConnection("saved-override", "ssh", { icon: "star" }),
      makeConnection("database-brand", "postgresql"),
      makeConnection("cloud-brand", "azure"),
      makeConnection("tactical-website", "https", {
        httpApplication: { version: 1, id: "tacticalrmm", loginMode: "manual" },
      }),
      makeConnection("integration-brand", "integration:nginx", {
        integration: { descriptorKey: "nginx" },
      }),
    ];

    renderTabs({ activeSessionId: "ssh-built-in" });

    const expected = {
      "ssh-built-in": "ssh",
      "saved-override": "star",
      "database-brand": "postgresql",
      "cloud-brand": "azure",
      "tactical-website": "tacticalrmm",
      "integration-brand": "nginx",
      "settings-tool": "tool:settings",
    } as const;

    Object.entries(expected).forEach(([name, iconKey]) => {
      const tab = screen.getByRole("tab", { name });
      expect(
        tab.querySelector(`[data-session-icon="${iconKey}"]`),
        `${name} should render ${iconKey}`,
      ).toBeInTheDocument();
    });
  });

  it("uses the canonical provider icon for an ephemeral pfSense WebGUI tab", () => {
    const runtimeConnection: Connection = {
      id: "runtime-pfsense-webui",
      name: "pfSense WebGUI",
      protocol: "https",
      hostname: "fw.example.test",
      port: 443,
      isGroup: false,
      icon: "pfsense",
      createdAt: "2026-08-31T00:00:00.000Z",
      updatedAt: "2026-08-31T00:00:00.000Z",
    };
    registerRuntimeConnection(runtimeConnection);
    mockConnections = [];
    mockSessions = [
      {
        id: "runtime-pfsense-session",
        connectionId: runtimeConnection.id,
        name: runtimeConnection.name,
        status: "connected",
        startTime: new Date("2026-08-31T00:00:00.000Z"),
        protocol: runtimeConnection.protocol,
        hostname: runtimeConnection.hostname,
      },
    ];

    renderTabs({ activeSessionId: "runtime-pfsense-session" });

    const tab = screen.getByRole("tab", { name: "pfSense WebGUI" });
    expect(
      tab.querySelector('[data-session-icon="pfsense"]'),
    ).toBeInTheDocument();
  });

  it("keeps canonical database and tool icons in the overflow menu", async () => {
    forceTabOverflow();
    mockSessions = [
      {
        id: "postgres-tab",
        connectionId: "postgres-connection",
        name: "Postgres tab",
        status: "connected",
        startTime: new Date("2026-01-01T00:00:00.000Z"),
        protocol: "postgresql",
        hostname: "postgres.example.test",
      },
      {
        id: "database-tool",
        connectionId: "tool-database",
        name: "Database tool",
        status: "connected",
        startTime: new Date("2026-01-01T00:00:00.000Z"),
        protocol: "tool:database",
        hostname: "",
      },
    ];
    mockConnections = [
      {
        id: "postgres-connection",
        name: "Postgres",
        protocol: "postgresql",
        hostname: "postgres.example.test",
        port: 5432,
        isGroup: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    renderTabs({ activeSessionId: "postgres-tab" });
    fireEvent.click(
      await screen.findByRole("button", { name: /show all tabs/i }),
    );

    const menu = await screen.findByTestId("session-tabs-overflow-menu");
    const postgresItem = within(menu).getByRole("menuitem", {
      name: "Postgres tab",
    });
    const databaseToolItem = within(menu).getByRole("menuitem", {
      name: "Database tool",
    });

    expect(
      postgresItem.querySelector('[data-session-icon="postgresql"]'),
    ).toBeInTheDocument();
    expect(
      databaseToolItem.querySelector('[data-session-icon="tool:database"]'),
    ).toBeInTheDocument();
  });

  it("dims an unresponsive tab, disables ordinary interaction, and exposes explicit recovery controls", async () => {
    renderTabs({
      sessionCloseStates: {
        s1: {
          sessionId: "s1",
          attemptId: 7,
          phase: "unresponsive",
          startedAt: Date.now(),
          timeoutMs: 15_000,
          cleanupPending: true,
          message:
            "Cleanup is still pending. Check again or force close the tab.",
        },
      },
      onSessionRetryClose,
      onSessionForceClose,
    });

    const tab = screen.getByRole("tab", { name: /session one/i });
    expect(tab).not.toHaveAttribute("aria-disabled");
    expect(tab).toHaveAttribute("data-interaction-disabled", "true");
    expect(tab).toHaveAttribute("data-close-state", "unresponsive");
    expect(tab).toHaveClass("opacity-60", "saturate-50");
    expect(tab).not.toHaveAttribute("draggable", "true");

    fireEvent.click(tab);
    expect(onSessionSelect).not.toHaveBeenCalledWith("s1");
    expect(
      within(tab).queryByTestId("session-tab-detach"),
    ).not.toBeInTheDocument();
    expect(
      within(tab).queryByTestId("session-tab-close"),
    ).not.toBeInTheDocument();

    const retryButton = within(tab).getByRole("button", {
      name: /check cleanup again/i,
    });
    const forceButton = within(tab).getByRole("button", {
      name: /force close session one/i,
    });
    expect(retryButton).toBeEnabled();
    expect(forceButton).toBeEnabled();

    fireEvent.click(retryButton);
    expect(onSessionRetryClose).toHaveBeenCalledWith("s1");

    fireEvent.click(forceButton);
    expect(onSessionForceClose).toHaveBeenCalledWith("s1");

    fireEvent.contextMenu(tab);
    expect(
      await screen.findByRole("menuitem", {
        name: /check existing cleanup again/i,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", {
        name: /force close tab.*cleanup unconfirmed/i,
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /^rename tab$/i }),
    ).not.toBeInTheDocument();
  });

  it("announces a bounded close in progress without exposing force prematurely", () => {
    renderTabs({
      sessionCloseStates: {
        s1: {
          sessionId: "s1",
          attemptId: 8,
          phase: "closing",
          startedAt: Date.now(),
          timeoutMs: 15_000,
          cleanupPending: true,
          message: "Closing session and waiting for cleanup…",
        },
      },
      onSessionRetryClose,
      onSessionForceClose,
    });

    const tab = screen.getByRole("tab", { name: /session one.*closing/i });
    expect(tab).toHaveAttribute("aria-busy", "true");
    expect(tab).toHaveAttribute("data-close-state", "closing");
    expect(within(tab).getByRole("status")).toHaveAccessibleName(
      /closing session one/i,
    );
    expect(
      within(tab).queryByRole("button", { name: /force close/i }),
    ).not.toBeInTheDocument();
  });

  it("shows the remaining RDP auto-close time alongside the force button", () => {
    vi.useFakeTimers();
    try {
      const { unmount } = renderTabs({
        sessionCloseStates: {
          s1: {
            sessionId: "s1",
            attemptId: 9,
            phase: "unresponsive",
            startedAt: Date.now() - 15_000,
            timeoutMs: 15_000,
            autoForceCloseAt: Date.now() + 45_000,
            cleanupPending: true,
            message:
              "RDP cleanup is not confirmed. The tab closes after one minute.",
          },
        },
        onSessionRetryClose,
        onSessionForceClose,
      });
      expect(
        screen.getByLabelText("Automatic tab close in 45 seconds"),
      ).toHaveTextContent("45s");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(
        screen.getByLabelText("Automatic tab close in 44 seconds"),
      ).toHaveTextContent("44s");
      fireEvent.click(
        screen.getByRole("button", { name: /force close session one/i }),
      );
      expect(onSessionForceClose).toHaveBeenCalledWith("s1");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens and closes submenu with keyboard and updates aria-expanded", async () => {
    renderTabs();

    const firstTab = screen.getByRole("tab", { name: /session one/i });
    fireEvent.contextMenu(firstTab);

    const submenuTrigger = await screen.findByRole("menuitem", {
      name: /tab groups/i,
    });
    expect(submenuTrigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.keyDown(submenuTrigger, { key: "ArrowRight" });

    await waitFor(() => {
      expect(submenuTrigger).toHaveAttribute("aria-expanded", "true");
    });

    const submenu = screen.getByRole("menu", { name: /tab groups/i });
    const groupItem = within(submenu).getByRole("menuitem", { name: /ops/i });
    expect(groupItem).toBeInTheDocument();

    fireEvent.keyDown(groupItem, { key: "ArrowLeft" });

    await waitFor(() => {
      expect(submenuTrigger).toHaveAttribute("aria-expanded", "false");
      expect(submenuTrigger).toHaveFocus();
    });
  });

  it("adds an accessible label to inline tab rename input", async () => {
    renderTabs();

    const firstTab = screen.getByRole("tab", { name: /session one/i });
    fireEvent.contextMenu(firstTab);

    fireEvent.click(
      await screen.findByRole("menuitem", { name: /rename tab/i }),
    );

    expect(
      await screen.findByLabelText(/rename tab session one/i),
    ).toBeInTheDocument();
  });

  it("keeps the inline rename input open and commits the typed name", async () => {
    renderTabs();

    fireEvent.contextMenu(screen.getByRole("tab", { name: /session one/i }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /rename tab/i }),
    );

    const input = await screen.findByLabelText(/rename tab session one/i);
    // Let the menu's focus-restore and the input's focus effects settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const live = screen.getByLabelText(/rename tab session one/i);
    expect(live).toBe(input);
    expect(live).toHaveFocus();

    fireEvent.change(live, { target: { value: "Renamed Tab" } });
    fireEvent.keyDown(live, { key: "Enter" });

    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        // Partial only: a full session spread is dropped as stale by the
        // lifecycle merge and the rename silently does nothing.
        payload: { id: "s1", name: "Renamed Tab" },
      }),
    );
  });

  it("closes the tab context menu when its tab is removed", async () => {
    const { rerender } = renderTabs();

    const firstTab = screen.getByRole("tab", { name: /session one/i });
    fireEvent.contextMenu(firstTab);

    expect(
      await screen.findByTestId("session-tab-context-menu"),
    ).toBeInTheDocument();

    mockSessions = mockSessions.filter((session) => session.id !== "s1");
    rerender(
      <SessionTabs
        activeSessionId="s2"
        onSessionSelect={onSessionSelect}
        onSessionClose={onSessionClose}
        onSessionDetach={onSessionDetach}
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("session-tab-context-menu"),
      ).not.toBeInTheDocument();
    });
  });

  it("closes a tab from the overflow menu with middle click", async () => {
    forceTabOverflow();
    renderTabs();

    fireEvent.click(
      await screen.findByRole("button", { name: /show all tabs/i }),
    );

    const menu = await screen.findByTestId("session-tabs-overflow-menu");
    fireEvent.mouseDown(
      within(menu).getByRole("menuitem", { name: /session two/i }),
      {
        button: 1,
      },
    );

    expect(onSessionClose).toHaveBeenCalledWith("s2");
    expect(onSessionSelect).not.toHaveBeenCalledWith("s2");
    await waitFor(() => {
      expect(
        screen.queryByTestId("session-tabs-overflow-menu"),
      ).not.toBeInTheDocument();
    });
  });

  it("respects the middle-click close setting in the overflow menu", async () => {
    forceTabOverflow();
    renderTabs({ middleClickCloseTab: false });

    fireEvent.click(
      await screen.findByRole("button", { name: /show all tabs/i }),
    );

    const menu = await screen.findByTestId("session-tabs-overflow-menu");
    fireEvent.mouseDown(
      within(menu).getByRole("menuitem", { name: /session two/i }),
      {
        button: 1,
      },
    );

    expect(onSessionClose).not.toHaveBeenCalled();
  });

  // React's root wheel listener is passive, so a React `onWheel` cannot call
  // preventDefault(): the browser would warn and scroll the page vertically on
  // top of the horizontal tab scroll.
  it("scrolls the tab strip from a non-passive wheel listener", () => {
    forceTabOverflow();
    const registrations: { target: EventTarget; options: unknown }[] = [];
    const original = HTMLElement.prototype.addEventListener;
    const spy = vi
      .spyOn(HTMLElement.prototype, "addEventListener")
      .mockImplementation(function (
        this: HTMLElement,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === "wheel") registrations.push({ target: this, options });
        return original.call(this, type, listener, options);
      } as typeof HTMLElement.prototype.addEventListener);

    try {
      renderTabs();
      const lane = screen.getByTestId("session-tabs-scroll");

      const registration = registrations.find((entry) => entry.target === lane);
      expect(registration).toBeDefined();
      expect(registration!.options).toEqual({ passive: false });

      Object.defineProperty(lane, "scrollLeft", {
        configurable: true,
        writable: true,
        value: 0,
      });
      const event = new WheelEvent("wheel", {
        deltaY: 120,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        lane.dispatchEvent(event);
      });

      expect(event.defaultPrevented).toBe(true);
      expect(lane.scrollLeft).toBe(120);
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves the page scroll alone when the tab strip does not overflow", () => {
    renderTabs();
    const lane = screen.getByTestId("session-tabs-scroll");
    Object.defineProperty(lane, "scrollLeft", {
      configurable: true,
      writable: true,
      value: 0,
    });

    const event = new WheelEvent("wheel", {
      deltaY: 120,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      lane.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(lane.scrollLeft).toBe(0);
  });
});

describe("SessionTabs context menu: close all and reconnect", () => {
  const mk = (id: string, connectionId: string, protocol: string) =>
    ({
      id,
      connectionId,
      name: id,
      status: "connected",
      startTime: new Date("2026-01-01T00:00:00.000Z"),
      protocol,
      hostname: "h",
    }) as ConnectionSession;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTabGroups = [];
    mockSessions = [
      mk("a", "ca", "ssh"),
      mk("b", "cb", "ssh"),
      mk("tool-a", "tool-a", "tool:settings"),
    ];
    mockConnections = [
      {
        id: "ca",
        name: "A",
        protocol: "ssh",
        hostname: "h",
        port: 22,
        isGroup: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ] as Connection[];
  });

  afterEach(() => {
    clearRuntimeConnectionsForTests();
  });

  const openMenu = (name: string) => {
    const tab = screen.getAllByText(name)[0].closest("[draggable], [role]")!;
    fireEvent.contextMenu(tab);
  };

  it("Close All Tabs closes every visible tab via onSessionClose", () => {
    renderTabs();
    openMenu("a");
    expect(screen.queryByRole("button", { name: "Close All Tabs" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
    fireEvent.click(screen.getByText("Close All Tabs"));
    expect(onSessionClose.mock.calls.map((c) => c[0])).toEqual([
      "a",
      "b",
      "tool-a",
    ]);
  });

  describe("close by connection and by folder", () => {
    const conn = (id: string, parentId?: string, isGroup = false) =>
      ({
        id,
        name: id,
        protocol: "ssh",
        hostname: "h",
        port: 22,
        isGroup,
        parentId,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }) as Connection;

    beforeEach(() => {
      mockSessions = [
        mk("a", "ca", "ssh"),
        mk("a2", "ca", "ssh"),
        mk("b", "cb", "ssh"),
        mk("nested", "cn", "ssh"),
        mk("other", "co", "ssh"),
        mk("rootless", "cr", "ssh"),
        mk("tool-a", "tool-a", "tool:settings"),
      ];
      mockConnections = [
        conn("folder", undefined, true),
        conn("subfolder", "folder", true),
        conn("elsewhere", undefined, true),
        conn("ca", "folder"),
        conn("cb", "folder"),
        conn("cn", "subfolder"),
        conn("co", "elsewhere"),
        conn("cr"),
      ];
    });

    it("closes every tab opened from the same connection", () => {
      renderTabs();
      openMenu("a");
      fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
      fireEvent.click(screen.getByText(/Close All from\s+This Connection/));
      expect(onSessionClose.mock.calls.map((c) => c[0])).toEqual(["a", "a2"]);
    });

    it("closes every tab from the same folder, including subfolders", () => {
      renderTabs();
      openMenu("b");
      fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
      fireEvent.click(screen.getByText(/Close All in\s+Folder/));
      expect(onSessionClose.mock.calls.map((c) => c[0])).toEqual([
        "a",
        "a2",
        "b",
        "nested",
      ]);
    });

    it("offers no folder action for a connection outside any folder", () => {
      renderTabs();
      openMenu("rootless");
      fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
      expect(screen.getByText(/Close All from\s+This Connection/)).toBeTruthy();
      expect(screen.queryByText(/Close All in\s+Folder/)).toBeNull();
    });

    it("offers neither action for a tool tab", () => {
      renderTabs();
      openMenu("tool-a");
      fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
      expect(screen.queryByText(/Close All from\s+This Connection/)).toBeNull();
      expect(screen.queryByText(/Close All in\s+Folder/)).toBeNull();
    });
  });

  it("Close All Dead Connections closes only disconnected and failed tabs", () => {
    mockSessions = [
      mk("a", "ca", "ssh"),
      { ...mk("gone", "cb", "ssh"), status: "disconnected" },
      { ...mk("broken", "cb", "ssh"), status: "error" },
      { ...mk("retrying", "cb", "ssh"), status: "reconnecting" },
    ];
    renderTabs();
    openMenu("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
    fireEvent.click(screen.getByText(/Close All Dead\s+Connections \(2\)/));
    expect(onSessionClose.mock.calls.map((c) => c[0])).toEqual([
      "gone",
      "broken",
    ]);
  });

  it("disables Close All Dead Connections when every tab is alive", () => {
    renderTabs();
    openMenu("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
    const item = screen
      .getByText(/Close All Dead\s+Connections \(0\)/)
      .closest("button")!;
    expect(item.disabled).toBe(true);
  });

  describe("tab bar context menu (no tab targeted)", () => {
    const openBarMenu = () => {
      fireEvent.contextMenu(screen.getByRole("tablist"));
      return screen.getByTestId("session-tabs-bar-context-menu");
    };

    it("opens on the empty bar area with bar-level actions only", () => {
      const onNewConnection = vi.fn();
      const onQuickConnect = vi.fn();
      renderTabs({ onNewConnection, onQuickConnect });
      const menu = openBarMenu();
      expect(screen.queryByTestId("session-tab-context-menu")).toBeNull();
      expect(within(menu).queryByText("Rename Tab")).toBeNull();

      fireEvent.click(within(menu).getByText("New Connection"));
      expect(onNewConnection).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("session-tabs-bar-context-menu")).toBeNull();

      fireEvent.click(within(openBarMenu()).getByText("Quick Connect"));
      expect(onQuickConnect).toHaveBeenCalledTimes(1);
    });

    it("closes dead connections and all tabs from the bar menu", () => {
      mockSessions = [
        mk("a", "ca", "ssh"),
        { ...mk("gone", "cb", "ssh"), status: "disconnected" },
      ];
      renderTabs();
      fireEvent.click(
        within(openBarMenu()).getByText(/Close All Dead Connections/),
      );
      expect(onSessionClose.mock.calls.map((c) => c[0])).toEqual(["gone"]);

      onSessionClose.mockClear();
      fireEvent.click(within(openBarMenu()).getByText("Close All Tabs"));
      expect(onSessionClose.mock.calls.map((c) => c[0])).toEqual(["a", "gone"]);
    });

    it("works with no open tabs and disables the close actions", () => {
      mockSessions = [];
      const onNewConnection = vi.fn();
      renderTabs({ onNewConnection });
      const menu = openBarMenu();
      expect(
        within(menu).getByText("Close All Tabs").closest("button")!.disabled,
      ).toBe(true);
      expect(
        within(menu)
          .getByText(/Close All Dead Connections/)
          .closest("button")!.disabled,
      ).toBe(true);
      fireEvent.click(within(menu).getByText("New Connection"));
      expect(onNewConnection).toHaveBeenCalledTimes(1);
    });

    it("right-clicking a tab still opens the tab menu, not the bar menu", () => {
      renderTabs();
      openMenu("a");
      expect(screen.getByTestId("session-tab-context-menu")).toBeTruthy();
      expect(screen.queryByTestId("session-tabs-bar-context-menu")).toBeNull();
    });
  });

  it("shows connection status as a dot: green live, grey disconnected, red failed", () => {
    mockSessions = [
      mk("a", "ca", "ssh"),
      { ...mk("gone", "cb", "ssh"), status: "disconnected" },
      { ...mk("broken", "cb", "ssh"), status: "error" },
      mk("tool-a", "tool-a", "tool:settings"),
    ];
    renderTabs();
    const dots = screen.getAllByTestId("session-tab-status");
    expect(dots.map((dot) => dot.getAttribute("data-status"))).toEqual([
      "connected",
      "disconnected",
      "error",
    ]);
    expect(dots[0].className).toContain("rounded-full");
    expect(dots[0].className).toContain("bg-success");
    expect(dots[1].className).toContain("bg-[var(--color-textMuted)]");
    expect(dots[2].className).toContain("bg-error");
    expect(dots[1].getAttribute("aria-label")).toBe("Disconnected");
    expect(document.querySelector(".lucide-wifi, .lucide-wifi-off")).toBeNull();
  });

  it("hands bulk closes to onSessionsClose as one action", () => {
    const onSessionsClose = vi.fn();
    renderTabs({ onSessionsClose });
    openMenu("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
    fireEvent.click(screen.getByText("Close Other Tabs"));
    expect(onSessionsClose).toHaveBeenCalledTimes(1);
    expect(onSessionsClose).toHaveBeenCalledWith(["b", "tool-a"]);
    expect(onSessionClose).not.toHaveBeenCalled();

    // A single-tab close still goes through the per-tab handler.
    openMenu("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs" }));
    fireEvent.click(screen.getByText("Close Tab"));
    expect(onSessionClose).toHaveBeenCalledWith("a");
    expect(onSessionsClose).toHaveBeenCalledTimes(1);
  });

  describe("Close All in Group", () => {
    const openGroupMenu = () => {
      fireEvent.contextMenu(screen.getByText("Ops"));
      return screen.getByTestId("group-context-menu");
    };
    const groupRemovals = () =>
      mockDispatch.mock.calls.filter(
        ([action]) => action.type === "REMOVE_TAB_GROUP",
      );

    beforeEach(() => {
      mockTabGroups = [
        { id: "g1", name: "Ops", color: "#22c55e", collapsed: false },
      ];
      mockSessions = [
        { ...mk("a", "ca", "ssh"), tabGroupId: "g1" },
        { ...mk("b", "cb", "ssh"), tabGroupId: "g1" },
        mk("c", "cc", "ssh"),
      ];
    });

    it("keeps the group when the bulk close leaves its tabs open", async () => {
      // The owner resolves without closing anything, as on Cancel.
      const onSessionsClose = vi.fn(() => Promise.resolve());
      renderTabs({ onSessionsClose });
      fireEvent.click(within(openGroupMenu()).getByText("Close All in Group"));
      expect(onSessionsClose).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
      await act(async () => {
        await Promise.resolve();
      });
      expect(groupRemovals()).toEqual([]);
    });

    it("removes the group once its tabs are gone", async () => {
      const onSessionsClose = vi.fn(async () => {
        mockSessions = mockSessions.filter((s) => s.tabGroupId !== "g1");
      });
      const view = renderTabs({ onSessionsClose });
      fireEvent.click(within(openGroupMenu()).getByText("Close All in Group"));
      // The store publishes the removal before the close promise settles.
      view.rerender(
        <SessionTabs
          activeSessionId="s1"
          onSessionSelect={onSessionSelect}
          onSessionClose={onSessionClose}
          onSessionDetach={onSessionDetach}
          onSessionsClose={onSessionsClose}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(groupRemovals()).toEqual([
        [{ type: "REMOVE_TAB_GROUP", payload: "g1" }],
      ]);
    });
  });

  it("Reconnect calls the handler with the right session", () => {
    const onSessionReconnect = vi.fn();
    renderTabs({ onSessionReconnect });
    openMenu("a");
    fireEvent.click(screen.getByText("Reconnect"));
    expect(onSessionReconnect).toHaveBeenCalledWith("a");
  });
  it("duplicates the selected connection into a new tab without closing the existing session", () => {
    const onSessionDuplicate = vi.fn();
    renderTabs({ onSessionDuplicate });
    openMenu("a");
    fireEvent.click(screen.getByText("Duplicate connection in new tab"));
    expect(onSessionDuplicate).toHaveBeenCalledWith("a");
    expect(onSessionClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("hides Reconnect for tool tabs and unsaved connections", () => {
    const onSessionReconnect = vi.fn();
    const { unmount } = renderTabs({ onSessionReconnect });
    openMenu("tool-a");
    expect(screen.queryByText("Reconnect")).not.toBeInTheDocument();
    unmount();
    renderTabs({ onSessionReconnect });
    openMenu("b");
    expect(screen.queryByText("Reconnect")).not.toBeInTheDocument();
  });
});
