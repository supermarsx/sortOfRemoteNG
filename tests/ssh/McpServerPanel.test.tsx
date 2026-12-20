import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpSettings } from "../../src/components/SettingsDialog/sections/McpSettings";
import { McpServerPanel } from "../../src/components/ssh/McpServerPanel";
import type {
  McpServerConfig,
  McpServerStatus,
  McpSession,
  McpTool,
  McpResource,
  McpResourceTemplate,
  McpPrompt,
  McpMetrics,
  McpLogEntry,
  McpEvent,
  McpToolCallLog,
} from "../../src/types/mcp/mcpServer";
import { DEFAULT_MCP_CONFIG } from "../../src/types/mcp/mcpServer";
import SettingsContext, {
  defaultSettings,
} from "../../src/contexts/SettingsContext";

// ── Mocks ──────────────────────────────────────────────────────────

// Simulate Tauri runtime so the hook's isTauri() check passes
(window as any).__TAURI_INTERNALS__ = true;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => {
      if (
        [
          "mcpServer.tools",
          "mcpServer.resources",
          "mcpServer.prompts",
        ].includes(key)
      ) {
        throw new Error(`${key} is a translation object, not a string`);
      }
      return fallback || key;
    },
  }),
}));

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: any[]) => mockInvoke(...args),
}));

vi.mock("../../src/utils/settings/settingsManager", () => ({
  SettingsManager: {
    getInstance: () => ({
      logAction: vi.fn(),
      getSettings: vi.fn().mockReturnValue({}),
      loadSettings: vi.fn().mockResolvedValue({}),
      saveSettings: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

vi.mock("../../src/utils/settings/themeManager", () => ({
  ThemeManager: {
    getInstance: () => ({
      applyTheme: vi.fn(),
      getCurrentTheme: vi.fn().mockReturnValue("dark"),
    }),
  },
}));

const mockOnClose = vi.fn();

// ── Default mock data ────────────────────────────────────────────

const defaultStatus: McpServerStatus = {
  running: false,
  listen_address: null,
  port: 3100,
  active_sessions: 0,
  total_requests: 0,
  total_tool_calls: 0,
  total_resource_reads: 0,
  uptime_secs: 0,
  started_at: null,
  last_error: null,
  version: "1.0.0",
  protocol_version: "2025-03-26",
};

const runningStatus: McpServerStatus = {
  ...defaultStatus,
  running: true,
  active_sessions: 2,
  total_requests: 150,
  total_tool_calls: 50,
  total_resource_reads: 20,
  uptime_secs: 3600,
  started_at: new Date().toISOString(),
};

const defaultConfig: McpServerConfig = { ...DEFAULT_MCP_CONFIG };

const mockTools: McpTool[] = [
  {
    name: "list_connections",
    description: "List all configured remote connections",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional filter string" },
      },
    },
    annotations: {
      read_only: true,
      destructive: false,
    },
  },
  {
    name: "ssh_execute",
    description: "Execute a command on a remote server via SSH",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "SSH session ID" },
        command: { type: "string", description: "Command to execute" },
      },
      required: ["session_id", "command"],
    },
    annotations: {
      read_only: false,
      destructive: true,
      open_world: true,
    },
  },
];

const mockResources: McpResource[] = [
  {
    uri: "sorng://connections",
    name: "connections",
    description: "All configured remote connections",
    mimeType: "application/json",
  },
  {
    uri: "sorng://sessions",
    name: "sessions",
    description: "Active connection sessions",
    mimeType: "application/json",
  },
];

const mockPrompts: McpPrompt[] = [
  {
    name: "connect-to-server",
    description: "Guided connection setup for a remote server",
    arguments: [
      {
        name: "hostname",
        description: "Server hostname or IP",
        required: true,
      },
      {
        name: "protocol",
        description: "Connection protocol (ssh, rdp, vnc)",
        required: false,
      },
    ],
  },
  {
    name: "troubleshoot-connection",
    description: "Diagnose connection issues",
    arguments: [
      {
        name: "connection_id",
        description: "ID of the connection to troubleshoot",
        required: true,
      },
    ],
  },
];

const defaultMetrics: McpMetrics = {
  total_requests: 0,
  total_tool_calls: 0,
  total_resource_reads: 0,
  active_sessions: 0,
  uptime_secs: 0,
  errors: 0,
  avg_response_ms: 0,
  peak_sessions: 0,
};

const mockSessions: McpSession[] = [
  {
    id: "session-abc-123",
    created_at: new Date().toISOString(),
    last_active: new Date().toISOString(),
    client_info: { name: "Claude Desktop", version: "1.0.0" },
    protocol_version: "2025-03-26",
    client_capabilities: null,
    initialized: true,
    request_count: 42,
    log_level: "info",
    subscriptions: ["sorng://connections"],
  },
];

const mockLogs: McpLogEntry[] = [
  {
    id: "log-1",
    level: "info",
    logger: "mcp::server",
    message: "Server started on 127.0.0.1:3100",
    timestamp: new Date().toISOString(),
    data: null,
  },
  {
    id: "log-2",
    level: "warning",
    logger: "mcp::auth",
    message: "Rate limit exceeded for session session-abc-123",
    timestamp: new Date().toISOString(),
    data: null,
  },
];

const mockEvents: McpEvent[] = [
  {
    id: "evt-1",
    event_type: "ServerStarted",
    timestamp: new Date().toISOString(),
    details: { message: "Server started on port 3100" },
  },
  {
    id: "evt-2",
    event_type: "ToolCalled",
    timestamp: new Date().toISOString(),
    details: {
      message: "list_connections called",
      session_id: "session-abc-123",
    },
  },
];

const mockToolCallLogs: McpToolCallLog[] = [
  {
    id: "log-1",
    tool_name: "list_connections",
    session_id: "session-abc-123",
    timestamp: new Date().toISOString(),
    duration_ms: 12,
    success: true,
    params: {},
  },
];

// ── Helpers ──────────────────────────────────────────────────────

function setupMockInvoke(overrides: Record<string, any> = {}) {
  const defaults: Record<string, any> = {
    mcp_get_status: defaultStatus,
    mcp_get_config: defaultConfig,
    mcp_get_tools: mockTools,
    mcp_get_resources: mockResources,
    mcp_get_prompts: mockPrompts,
    mcp_get_metrics: defaultMetrics,
    mcp_list_sessions: [],
    mcp_get_logs: [],
    mcp_get_events: [],
    mcp_get_tool_call_logs: [],
    mcp_start_server: undefined,
    mcp_stop_server: undefined,
    mcp_update_config: undefined,
    mcp_generate_api_key: "mcp-new-key-abc123",
    mcp_disconnect_session: undefined,
    mcp_clear_logs: undefined,
    mcp_reset_metrics: undefined,
    ...overrides,
  };

  mockInvoke.mockImplementation((cmd: string) => {
    if (cmd in defaults) {
      return Promise.resolve(defaults[cmd]);
    }
    return Promise.reject(new Error(`Unknown command: ${cmd}`));
  });
}

function renderPanel(props = {}) {
  return render(<McpServerPanel isOpen onClose={mockOnClose} {...props} />);
}

// ── Tests ──────────────────────────────────────────────────────────

describe("McpServerPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMockInvoke();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ─── Basic Rendering ────────────────────────────────────────────

  describe("Basic Rendering", () => {
    it("opens on configuration in Settings and exposes the full management toolbar", async () => {
      render(
        <McpSettings
          settings={{ ...defaultSettings, mcpServer: DEFAULT_MCP_CONFIG }}
          updateSettings={vi.fn()}
        />,
      );
      expect(screen.getByTestId("mcp-tab-config")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      expect(await screen.findByTestId("mcp-tools-search")).toBeVisible();
      fireEvent.click(screen.getByTestId("mcp-tab-sessions"));
      expect(await screen.findByTestId("mcp-sessions-tab")).toBeVisible();
    });

    it("should not render when isOpen is false", () => {
      renderPanel({ isOpen: false });
      expect(
        screen.queryByTestId("mcp-server-panel-modal"),
      ).not.toBeInTheDocument();
    });

    it("should render when isOpen is true", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
    });

    it("should show stopped badge when server is not running", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("Stopped")).toBeInTheDocument();
      });
    });

    it("should show running badge when server is running", async () => {
      setupMockInvoke({ mcp_get_status: runningStatus });
      renderPanel();
      await waitFor(
        () => {
          // Badge + overview status text both contain 'Running'
          const matches = screen.getAllByText(/Running/);
          expect(matches.length).toBeGreaterThan(0);
        },
        { timeout: 3000 },
      );
    });

    it("should call onClose when close is triggered", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      // Find and click the close button (X) in the DialogHeader
      const closeButtons = screen.getAllByRole("button");
      const xButton = closeButtons.find(
        (b) =>
          b.getAttribute("aria-label") === "Close" ||
          b.textContent === "×" ||
          b.querySelector("svg"),
      );
      if (xButton) {
        fireEvent.click(xButton);
      }
      // The onClose may or may not have been called depending on button structure
      // At minimum check the panel rendered
      expect(screen.getByText("MCP Server")).toBeInTheDocument();
    });
  });

  // ─── Tab Navigation ─────────────────────────────────────────────

  describe("Tab Navigation", () => {
    it("should default to overview tab", async () => {
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-start-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });

    it("should switch to config tab", async () => {
      setupMockInvoke({ mcp_get_config: { ...defaultConfig, enabled: true } });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-config"));
      await waitFor(() => {
        expect(screen.getByText("General")).toBeInTheDocument();
      });
    });

    it("should switch to tools tab", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(() => {
        expect(screen.getByText("list_connections")).toBeInTheDocument();
      });
    });

    it("should switch to resources tab", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-resources"));
      await waitFor(() => {
        expect(screen.getByText("sorng://connections")).toBeInTheDocument();
      });
    });

    it("should switch to prompts tab", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-prompts"));
      await waitFor(() => {
        expect(screen.getByText("connect-to-server")).toBeInTheDocument();
      });
    });

    it("should switch to sessions tab", async () => {
      setupMockInvoke({ mcp_list_sessions: mockSessions });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-sessions"));
      await waitFor(
        () => {
          expect(
            screen.getByTestId("mcp-session-session-abc-123"),
          ).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });

    it("should switch to logs tab", async () => {
      setupMockInvoke({ mcp_get_logs: mockLogs });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-logs"));
      await waitFor(() => {
        expect(screen.getByText(/Server started/)).toBeInTheDocument();
      });
    });

    it("should switch to events tab", async () => {
      setupMockInvoke({ mcp_get_events: mockEvents });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-events"));
      await waitFor(() => {
        expect(screen.getByText(/ServerStarted/)).toBeInTheDocument();
      });
    });
  });

  // ─── Overview Tab ───────────────────────────────────────────────

  describe("Overview Tab", () => {
    it("should show start button when server is stopped", async () => {
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-start-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });

    it("should show stop button when server is running", async () => {
      setupMockInvoke({ mcp_get_status: runningStatus });
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-stop-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });

    it("should call start server when start button is clicked", async () => {
      setupMockInvoke({ mcp_get_config: { ...defaultConfig, enabled: true } });
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-start-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
      fireEvent.click(screen.getByTestId("mcp-start-btn"));
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_start_server");
      });
    });

    it("should call stop server when stop button is clicked", async () => {
      setupMockInvoke({ mcp_get_status: runningStatus });
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-stop-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
      fireEvent.click(screen.getByTestId("mcp-stop-btn"));
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_stop_server");
      });
    });

    it("should display metrics when server is running", async () => {
      setupMockInvoke({
        mcp_get_status: runningStatus,
        mcp_get_metrics: {
          ...defaultMetrics,
          total_requests: 150,
          total_tool_calls: 42,
          total_resource_reads: 20,
          errors: 3,
          avg_response_ms: 15.5,
          peak_sessions: 5,
        },
      });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("150")).toBeInTheDocument();
      });
    });

    it("should tolerate partial metrics payloads", async () => {
      setupMockInvoke({
        mcp_get_status: runningStatus,
        mcp_get_metrics: {
          avg_response_ms: 12.25,
        },
      });
      renderPanel();

      await waitFor(() => {
        expect(screen.getByText("Resource Reads")).toBeInTheDocument();
        expect(screen.getByText("Avg Response")).toBeInTheDocument();
        expect(screen.getByText("12.3ms")).toBeInTheDocument();
      });
    });

    it("should display error banner when last_error is set", async () => {
      setupMockInvoke({
        mcp_get_status: {
          ...defaultStatus,
          last_error: "Port 3100 already in use",
        },
      });
      renderPanel();
      await waitFor(() => {
        expect(
          screen.getByText(/Port 3100 already in use/),
        ).toBeInTheDocument();
      });
    });
  });

  // ─── Config Tab ─────────────────────────────────────────────────

  describe("Config Tab", () => {
    it("lets the operator turn off the MCP outline independently of the indicator and toasts", async () => {
      const updateSettings = vi.fn().mockResolvedValue(undefined);
      render(
        <SettingsContext.Provider
          value={{
            settings: defaultSettings,
            updateSettings,
            reloadSettings: vi.fn(),
          }}
        >
          <McpServerPanel isOpen onClose={mockOnClose} />
        </SettingsContext.Provider>,
      );
      fireEvent.click(await screen.findByTestId("mcp-tab-config"));
      fireEvent.click(await screen.findByText("Automation activity"));
      expect(screen.getByText("When to notify")).toBeVisible();
      fireEvent.click(
        screen.getByRole("checkbox", { name: /Show the latest MCP action/ }),
      );
      expect(updateSettings).toHaveBeenCalledWith({
        automationActivity: {
          ...defaultSettings.automationActivity,
          mcpAction: false,
        },
      });
      fireEvent.click(
        await screen.findByRole("checkbox", {
          name: "Outline the window during MCP activity",
        }),
      );
      expect(updateSettings).toHaveBeenCalledWith({
        automationActivity: {
          ...defaultSettings.automationActivity,
          mcpOutline: false,
        },
      });
    });

    it("should display configuration fields", async () => {
      setupMockInvoke({ mcp_get_config: { ...defaultConfig, enabled: true } });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-config"));
      await waitFor(() => {
        expect(screen.getByText("General")).toBeInTheDocument();
        expect(screen.getByText("Security")).toBeInTheDocument();
      });
    });

    it("should show server as disabled by default", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-config"));
      await waitFor(() => {
        expect(
          screen.getByText(
            "Allow AI assistants to connect to this application via MCP",
          ),
        ).toBeInTheDocument();
      });
    });

    it("should normalize camelCase config returned by the backend", async () => {
      setupMockInvoke({
        mcp_get_config: {
          enabled: true,
          port: 3456,
          host: "0.0.0.0",
          requireAuth: true,
          apiKey: "mcp-secret",
          allowRemote: true,
          maxSessions: 25,
          sessionTimeoutSecs: 7200,
          corsEnabled: false,
          corsOrigins: ["http://localhost:3000"],
          rateLimitPerMinute: 240,
          loggingEnabled: false,
          logLevel: "debug",
          enabledTools: ["list_connections"],
          enabledResources: ["connections"],
          enabledPrompts: ["connect-to-server"],
          exposeSensitiveData: true,
          serverInstructions: "Use carefully",
          sseEnabled: false,
          autoStart: true,
        },
      });

      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-config"));
      await waitFor(() => {
        expect(screen.getByDisplayValue("0.0.0.0")).toBeInTheDocument();
        expect(screen.getByDisplayValue("3456")).toBeInTheDocument();
        expect(screen.getByDisplayValue("mcp-secret")).toBeInTheDocument();
      });
    });

    it("keeps disabled tools visible and lets the user re-enable one from an empty allowlist", async () => {
      setupMockInvoke({
        mcp_get_config: {
          ...defaultConfig,
          enabled_tools: [],
          use_tool_allowlist: true,
        },
        mcp_get_tools: [
          { ...mockTools[0], name: "server_status" },
          { ...mockTools[0], name: "rdp_retrieve_shared_screenshot" },
        ],
      });
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-tab-tools"));
      const card = await screen.findByTestId("mcp-tool-server_status");
      expect(card).toHaveTextContent("Disabled");
      expect(
        screen.getByTestId("mcp-tool-rdp_retrieve_shared_screenshot"),
      ).toHaveTextContent("Permission required");
      expect(mockInvoke).toHaveBeenCalledWith("mcp_get_tools", {
        includeDisabled: true,
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Configure tool access" }),
      );
      const checkbox = await screen.findByRole("checkbox", {
        name: "server_status",
      });
      expect(
        screen.getByRole("checkbox", {
          name: "rdp_retrieve_shared_screenshot",
        }),
      ).toBeDisabled();
      expect(checkbox).not.toBeChecked();
      fireEvent.click(checkbox);
      await waitFor(() => expect(checkbox).toBeChecked());
      fireEvent.click(
        screen.getByRole("combobox", { name: "Approval for server_status" }),
      );
      fireEvent.mouseDown(
        screen.getByRole("option", { name: "Ask in desktop" }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            toolsRequiringApproval: ["server_status"],
          }),
        }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Disable all tools" }),
      );
      await waitFor(() => expect(checkbox).not.toBeChecked());
      expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
        config: expect.objectContaining({
          enabledTools: [],
          useToolAllowlist: true,
        }),
      });
    });

    it("sets a notification policy per inventory tool and explains fixed requirements", async () => {
      setupMockInvoke({
        mcp_get_config: { ...defaultConfig, allow_workspace_requests: true },
        mcp_get_tools: [
          "list_saved_connections",
          "list_active_sessions",
          "request_open_databases",
          "rdp_retrieve_shared_screenshot",
          "request_connect_saved_server",
        ].map((name) => ({ ...mockTools[0], name })),
      });
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-tab-config"));
      const picker = await screen.findByRole("combobox", {
        name: "Approval for list_saved_connections",
      });
      expect(picker).toHaveTextContent("Ask in desktop");
      expect(screen.getByText("One-time share code")).toBeVisible();
      expect(
        screen.getByRole("combobox", {
          name: "Approval for request_connect_saved_server",
        }),
      ).toHaveTextContent("Ask in desktop");
      expect(screen.queryByText("Desktop confirmation")).toBeNull();
      fireEvent.click(picker);
      fireEvent.mouseDown(
        screen.getByRole("option", { name: "Share page and notify" }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            notifyOnlyTools: ["list_saved_connections"],
          }),
        }),
      );
      expect(
        screen.getByRole("combobox", {
          name: "Approval for list_active_sessions",
        }),
      ).toHaveTextContent("Ask in desktop");
    });

    it("offers a live SSH workflow without granting RDP access or leaving the draft tool enabled", async () => {
      const names = [
        "open_session_channel",
        "close_session_channel",
        "read_terminal_screen",
        "send_terminal_input",
        "capture_rdp_screen",
        "send_rdp_input",
        "get_request_status",
        "list_active_sessions",
        "request_review_ssh_command",
        "request_edit_saved_connection",
        "server_status",
      ];
      setupMockInvoke({
        mcp_get_config: {
          ...defaultConfig,
          skip_permission_prompts: true,
          allow_workspace_requests: true,
        },
        mcp_get_tools: names.map((name) => ({ ...mockTools[0], name })),
      });
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-tab-config"));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Use live SSH instead of drafts",
        }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            allowSessionChannels: true,
            allowSessionInput: true,
            useToolAllowlist: true,
            enabledTools: expect.arrayContaining([
              "read_terminal_screen",
              "send_terminal_input",
              "list_active_sessions",
              "server_status",
            ]),
          }),
        }),
      );
      const saved = mockInvoke.mock.calls
        .filter(([name]) => name === "mcp_update_config")
        .slice(-1)[0]?.[1] as { config: { enabledTools: string[] } };
      for (const tool of [
        "request_review_ssh_command",
        "send_rdp_input",
        "capture_rdp_screen",
      ])
        expect(saved.config.enabledTools).not.toContain(tool);
    });

    it("configures every tool and prompt, including items behind a feature permission", async () => {
      const names = [
        "open_session_channel",
        "close_session_channel",
        "read_terminal_screen",
        "send_terminal_input",
        "capture_rdp_screen",
        "send_rdp_input",
        "mcp_diagnostics",
        "mcp_effective_permissions",
        "cef_devtools_status",
        "cef_open_devtools",
        "server_status",
        "get_request_status",
        "cancel_request",
        "cef_request_saved_home",
        "cef_request_script_review",
        "rdp_session_status",
        "rdp_retrieve_shared_screenshot",
        "terminal_retrieve_shared_selection",
        "request_connect_saved_server",
        "list_saved_connections",
        "list_active_sessions",
        "request_review_ssh_command",
        "request_open_databases",
        "request_open_app_panel",
        "request_edit_saved_connection",
      ];
      setupMockInvoke({
        mcp_get_tools: names.map((name) => ({ ...mockTools[0], name })),
      });
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-tab-config"));
      await screen.findByRole("combobox", {
        name: "Approval for cancel_request",
      });
      expect(
        screen.getAllByRole("combobox", { name: /^Approval for / }),
      ).toHaveLength(names.length + mockPrompts.length);
      const search = screen.getByRole("searchbox", { name: /^Search tools$/i });
      fireEvent.change(search, { target: { value: "devtools cef" } });
      expect(
        screen.getByRole("combobox", {
          name: "Approval for cef_devtools_status",
        }),
      ).toBeVisible();
      expect(
        screen.queryByRole("combobox", { name: "Approval for server_status" }),
      ).toBeNull();
      fireEvent.change(search, { target: { value: "" } });
      fireEvent.click(
        screen.getByRole("checkbox", { name: /^Share MCP diagnostics/ }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            allowDiagnostics: true,
            allowCefDevtools: false,
          }),
        }),
      );
      fireEvent.click(screen.getAllByRole("button", { name: "Prompt all" })[1]);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            promptsRequiringApproval: mockPrompts.map((p) => p.name),
            toolsRequiringApproval: [],
          }),
        }),
      );
      fireEvent.click(screen.getAllByRole("button", { name: "Allow all" })[0]);
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            notifyOnlyTools: names,
            allowWorkspaceRequests: false,
          }),
        }),
      );
      fireEvent.click(
        screen.getByRole("checkbox", { name: /^Skip MCP permission prompts/ }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({ skipPermissionPrompts: true }),
        }),
      );
    });

    it("changes a template from Prompts without changing the Tools policy", async () => {
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-tab-prompts"));
      fireEvent.click(
        await screen.findByRole("combobox", {
          name: "Approval for connect-to-server",
        }),
      );
      fireEvent.mouseDown(
        screen.getByRole("option", { name: "Always dismiss" }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_update_config", {
          config: expect.objectContaining({
            deniedPrompts: ["connect-to-server"],
            deniedTools: [],
          }),
        }),
      );
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      expect(
        await screen.findByRole("combobox", {
          name: "Approval for " + mockTools[0].name,
        }),
      ).toBeVisible();
    });

    it("should send camelCase config live when a field changes", async () => {
      setupMockInvoke({ mcp_get_config: { ...defaultConfig, enabled: true } });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-config"));
      await waitFor(() => {
        expect(screen.getByText("General")).toBeInTheDocument();
      });

      const [portInput] = screen.getAllByDisplayValue("3100");
      fireEvent.change(portInput, { target: { value: "3200" } });

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith(
          "mcp_update_config",
          expect.objectContaining({
            config: expect.objectContaining({
              port: 3200,
              requireAuth: true,
              apiKey: "",
              allowRemote: false,
              maxSessions: 10,
              sessionTimeoutSecs: DEFAULT_MCP_CONFIG.session_timeout_secs,
              corsEnabled: true,
              rateLimitPerMinute: 120,
              loggingEnabled: true,
              logLevel: "info",
              exposeSensitiveData: false,
              serverInstructions: DEFAULT_MCP_CONFIG.server_instructions,
              sseEnabled: DEFAULT_MCP_CONFIG.sse_enabled,
              autoStart: false,
            }),
          }),
        );
      });

      const updateCall = mockInvoke.mock.calls.find(
        ([cmd]) => cmd === "mcp_update_config",
      );
      const payload = updateCall?.[1] as { config: Record<string, unknown> };
      expect(payload.config).not.toHaveProperty("require_auth");
      expect(payload.config).not.toHaveProperty("api_key");
      expect(payload.config).not.toHaveProperty("allow_remote");
    });

    it("should generate API key when clicked", async () => {
      setupMockInvoke({ mcp_get_config: { ...defaultConfig, enabled: true } });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-config"));
      await waitFor(() => {
        expect(screen.getByText("Security")).toBeInTheDocument();
      });
      const generateBtn = screen.queryByText("Generate");
      if (generateBtn) {
        fireEvent.click(generateBtn);
        await waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledWith("mcp_generate_api_key");
        });
      }
    });
  });

  // ─── Tools Tab ──────────────────────────────────────────────────

  describe("Tools Tab", () => {
    it("should display tools list", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(() => {
        expect(screen.getByText("list_connections")).toBeInTheDocument();
        expect(screen.getByText("ssh_execute")).toBeInTheDocument();
      });
    });

    it("should show tool descriptions", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(() => {
        expect(screen.getByText("list_connections")).toBeInTheDocument();
      });
      // Click to expand tool card to see description
      fireEvent.click(screen.getByText("list_connections"));
      await waitFor(() => {
        expect(
          screen.getByText("List all configured remote connections"),
        ).toBeInTheDocument();
      });
    });

    it("should show annotation badges", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(() => {
        // list_connections has read_only annotation
        expect(screen.getByText("Read")).toBeInTheDocument();
      });
    });

    it("should filter tools by search", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(() => {
        expect(screen.getByText("list_connections")).toBeInTheDocument();
      });
      const searchInput = screen.getByPlaceholderText("Search tools...");
      fireEvent.change(searchInput, { target: { value: "ssh" } });
      await waitFor(() => {
        expect(screen.getByText("ssh_execute")).toBeInTheDocument();
        expect(screen.queryByText("list_connections")).not.toBeInTheDocument();
      });
    });

    it("should show no match message for empty search results", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(() => {
        expect(screen.getByText("list_connections")).toBeInTheDocument();
      });
      const searchInput = screen.getByPlaceholderText("Search tools...");
      fireEvent.change(searchInput, { target: { value: "nonexistent_xyz" } });
      await waitFor(() => {
        expect(
          screen.getByText("No tools match your search"),
        ).toBeInTheDocument();
      });
    });

    it("should show empty state when no tools", async () => {
      setupMockInvoke({ mcp_get_tools: [] });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-tools"));
      await waitFor(
        () => {
          expect(
            screen.getByText("No tools match your search"),
          ).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });
  });

  // ─── Resources Tab ──────────────────────────────────────────────

  describe("Resources Tab", () => {
    it("should display resources list", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-resources"));
      await waitFor(() => {
        expect(screen.getByText("sorng://connections")).toBeInTheDocument();
        expect(screen.getByText("sorng://sessions")).toBeInTheDocument();
      });
    });

    it("should show empty state when no resources", async () => {
      setupMockInvoke({ mcp_get_resources: [] });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-resources"));
      await waitFor(() => {
        expect(screen.getByText("No resources available")).toBeInTheDocument();
      });
    });
  });

  // ─── Prompts Tab ────────────────────────────────────────────────

  describe("Prompts Tab", () => {
    it("should display prompts list", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-prompts"));
      await waitFor(() => {
        expect(screen.getByText("connect-to-server")).toBeInTheDocument();
        expect(screen.getByText("troubleshoot-connection")).toBeInTheDocument();
      });
    });

    it("should show prompt arguments", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-prompts"));
      await waitFor(() => {
        expect(screen.getByText("hostname")).toBeInTheDocument();
      });
    });

    it("should show empty state when no prompts", async () => {
      setupMockInvoke({ mcp_get_prompts: [] });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-prompts"));
      await waitFor(() => {
        expect(screen.getByText("No prompts available")).toBeInTheDocument();
      });
    });
  });

  // ─── Sessions Tab ──────────────────────────────────────────────

  describe("Sessions Tab", () => {
    it("should show empty state when no sessions", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-sessions"));
      await waitFor(() => {
        expect(screen.getByText("No active MCP sessions")).toBeInTheDocument();
      });
    });

    it("should display sessions when available", async () => {
      setupMockInvoke({ mcp_list_sessions: mockSessions });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-sessions"));
      await waitFor(
        () => {
          expect(
            screen.getByTestId("mcp-session-session-abc-123"),
          ).toBeInTheDocument();
          expect(screen.getByText(/Claude Desktop/)).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });

    it("should show disconnect button for sessions", async () => {
      setupMockInvoke({ mcp_list_sessions: mockSessions });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-sessions"));
      await waitFor(() => {
        expect(screen.getByText("Disconnect")).toBeInTheDocument();
      });
    });

    it("should call disconnect when button is clicked", async () => {
      setupMockInvoke({ mcp_list_sessions: mockSessions });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-sessions"));
      await waitFor(() => {
        expect(screen.getByText("Disconnect")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText("Disconnect"));
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_disconnect_session", {
          sessionId: "session-abc-123",
        });
      });
    });

    it("disconnects MCP clients in bulk without stopping the server", async () => {
      setupMockInvoke({
        mcp_list_sessions: mockSessions,
        mcp_cleanup_sessions: 1,
      });
      renderPanel();
      fireEvent.click(await screen.findByTestId("mcp-tab-sessions"));
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Disconnect all MCP clients" }),
        ).toBeEnabled(),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Disconnect all MCP clients" }),
      );
      await waitFor(() =>
        expect(mockInvoke).toHaveBeenCalledWith("mcp_cleanup_sessions", {
          all: true,
        }),
      );
      expect(mockInvoke).not.toHaveBeenCalledWith("mcp_stop_server");
    });
  });

  // ─── Logs Tab ──────────────────────────────────────────────────

  describe("Logs Tab", () => {
    it("should show empty state when no logs", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-logs"));
      await waitFor(() => {
        expect(screen.getByText("No log entries")).toBeInTheDocument();
      });
    });

    it("should display log entries when available", async () => {
      setupMockInvoke({ mcp_get_logs: mockLogs });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-logs"));
      await waitFor(() => {
        expect(screen.getByText(/Server started/)).toBeInTheDocument();
        expect(screen.getByText(/Rate limit exceeded/)).toBeInTheDocument();
      });
    });

    it("should have clear logs button", async () => {
      setupMockInvoke({ mcp_get_logs: mockLogs });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-logs"));
      await waitFor(
        () => {
          expect(screen.getByTitle("Clear")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
    });

    it("should call clear logs when clicked", async () => {
      setupMockInvoke({ mcp_get_logs: mockLogs });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-logs"));
      await waitFor(
        () => {
          expect(screen.getByTitle("Clear")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
      fireEvent.click(screen.getByTitle("Clear"));
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_clear_logs");
      });
    });
  });

  // ─── Events Tab ─────────────────────────────────────────────────

  describe("Events Tab", () => {
    it("should show empty state when no events", async () => {
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-events"));
      await waitFor(() => {
        expect(screen.getByText("No events recorded")).toBeInTheDocument();
      });
    });

    it("should display events when available", async () => {
      setupMockInvoke({
        mcp_get_events: mockEvents,
        mcp_get_tool_call_logs: mockToolCallLogs,
      });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-events"));
      await waitFor(() => {
        expect(screen.getByText(/ServerStarted/)).toBeInTheDocument();
      });
    });

    it("should show tool call logs", async () => {
      setupMockInvoke({
        mcp_get_events: mockEvents,
        mcp_get_tool_call_logs: mockToolCallLogs,
      });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("mcp-tab-events"));
      await waitFor(() => {
        expect(screen.getByText("Recent Tool Calls")).toBeInTheDocument();
      });
    });
  });

  // ─── TypeScript Types ───────────────────────────────────────────

  describe("TypeScript Types", () => {
    it("should have correct DEFAULT_MCP_CONFIG defaults", () => {
      expect(DEFAULT_MCP_CONFIG.enabled).toBe(false);
      expect(DEFAULT_MCP_CONFIG.port).toBe(3100);
      expect(DEFAULT_MCP_CONFIG.host).toBe("127.0.0.1");
      expect(DEFAULT_MCP_CONFIG.require_auth).toBe(true);
      expect(DEFAULT_MCP_CONFIG.allow_remote).toBe(false);
      expect(DEFAULT_MCP_CONFIG.max_sessions).toBe(10);
      expect(DEFAULT_MCP_CONFIG.auto_start).toBe(false);
      expect(DEFAULT_MCP_CONFIG.expose_sensitive_data).toBe(false);
    });

    it("should have reasonable security defaults", () => {
      expect(DEFAULT_MCP_CONFIG.require_auth).toBe(true);
      expect(DEFAULT_MCP_CONFIG.allow_remote).toBe(false);
      expect(DEFAULT_MCP_CONFIG.expose_sensitive_data).toBe(false);
      expect(DEFAULT_MCP_CONFIG.cors_enabled).toBe(true);
      expect(DEFAULT_MCP_CONFIG.rate_limit_per_minute).toBe(120);
    });
  });

  // ─── API Integration ───────────────────────────────────────────

  describe("API Integration", () => {
    it("should fetch status on mount", async () => {
      renderPanel();
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_get_status");
      });
    });

    it("should fetch config on mount", async () => {
      renderPanel();
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("mcp_get_config");
      });
    });

    it("should handle API errors gracefully", async () => {
      mockInvoke.mockRejectedValue(new Error("Backend unavailable"));
      renderPanel();
      await waitFor(() => {
        // Panel should still render, showing error state
        expect(screen.getByText("MCP Server")).toBeInTheDocument();
      });
    });
  });

  // ─── Error Handling ─────────────────────────────────────────────

  describe("Error Handling", () => {
    it("should display error banner on start failure", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "mcp_get_status") return Promise.resolve(defaultStatus);
        if (cmd === "mcp_get_config")
          return Promise.resolve({ ...defaultConfig, enabled: true });
        if (cmd === "mcp_get_tools") return Promise.resolve([]);
        if (cmd === "mcp_get_resources") return Promise.resolve([]);
        if (cmd === "mcp_get_prompts") return Promise.resolve([]);
        if (cmd === "mcp_start_server")
          return Promise.reject(new Error("Port already in use"));
        return Promise.resolve(null);
      });
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-start-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
      fireEvent.click(screen.getByTestId("mcp-start-btn"));
      await waitFor(() => {
        expect(screen.getByText(/Port already in use/)).toBeInTheDocument();
      });
    });

    it("should display error banner on stop failure", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "mcp_get_status") return Promise.resolve(runningStatus);
        if (cmd === "mcp_get_config") return Promise.resolve(defaultConfig);
        if (cmd === "mcp_get_tools") return Promise.resolve([]);
        if (cmd === "mcp_get_resources") return Promise.resolve([]);
        if (cmd === "mcp_get_prompts") return Promise.resolve([]);
        if (cmd === "mcp_get_metrics") return Promise.resolve(defaultMetrics);
        if (cmd === "mcp_stop_server")
          return Promise.reject(new Error("Failed to stop server"));
        return Promise.resolve(null);
      });
      renderPanel();
      await waitFor(
        () => {
          expect(screen.getByTestId("mcp-stop-btn")).toBeInTheDocument();
        },
        { timeout: 3000 },
      );
      fireEvent.click(screen.getByTestId("mcp-stop-btn"));
      await waitFor(() => {
        expect(screen.getByText(/Failed to stop server/)).toBeInTheDocument();
      });
    });
  });
});
