import { useState, useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createVisibleInterval } from "../../utils/perf/visibility";
import type {
  McpServerConfig,
  McpServerStatus,
  McpSession,
  McpTool,
  McpResource,
  McpPrompt,
  McpLogEntry,
  McpEvent,
  McpMetrics,
  McpToolCallLog,
  McpPanelTab,
} from "../../types/mcp/mcpServer";
import { DEFAULT_MCP_CONFIG } from "../../types/mcp/mcpServer";

// ─── Tauri runtime check ───────────────────────────────────────────

function isTauri(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__)
  );
}

type TauriMcpServerConfig = {
  enabled: boolean;
  port: number;
  host: string;
  requireAuth: boolean;
  apiKey: string;
  allowRemote: boolean;
  maxSessions: number;
  sessionTimeoutSecs: number;
  corsEnabled: boolean;
  corsOrigins: string[];
  rateLimitPerMinute: number;
  loggingEnabled: boolean;
  logLevel: McpServerConfig["log_level"];
  enabledTools: string[];
  useToolAllowlist: boolean;
  skipPermissionPrompts: boolean;
  deniedTools: string[];
  deniedPrompts: string[];
  promptsRequiringApproval: string[];
  notifyOnlyTools: string[];
  toolsRequiringApproval: string[];
  enabledResources: string[];
  enabledPrompts: string[];
  useResourceAllowlist: boolean;
  usePromptAllowlist: boolean;
  exposeSensitiveData: boolean;
  allowVaultMetadata: boolean;
  allowVaultChanges: boolean;
  allowVaultFill: boolean;
  allowVaultDelete: boolean;
  allowDocumentRead: boolean;
  allowDocumentChanges: boolean;
  allowDocumentDelete: boolean;
  allowAutomationRead: boolean;
  allowAutomationChanges: boolean;
  allowAutomationDelete: boolean;
  allowSessionChannels: boolean;
  allowSessionInput: boolean;
  allowDiagnostics: boolean;
  allowCefDevtools: boolean;
  allowRdpStatus: boolean;
  allowRdpSnapshot: boolean;
  allowTerminalSharing: boolean;
  allowWorkspaceRequests: boolean;
  notifyOnlyPanelNavigation: boolean;
  allowConnectionEdits: boolean;
  serverInstructions: string;
  sseEnabled: boolean;
  autoStart: boolean;
};

type WireMcpServerConfig = Partial<McpServerConfig> &
  Partial<TauriMcpServerConfig>;

type WireMcpServerStatus = Partial<McpServerStatus> & {
  running: boolean;
  port: number;
  version: string;
  listenAddress?: string | null;
  activeSessions?: number;
  totalRequests?: number;
  totalToolCalls?: number;
  totalResourceReads?: number;
  startedAt?: string | null;
  uptimeSecs?: number;
  lastError?: string | null;
  protocolVersion?: string;
};

function normalizeMcpStatus(value: WireMcpServerStatus): McpServerStatus {
  return {
    running: value.running,
    port: value.port,
    version: value.version,
    listen_address: value.listen_address ?? value.listenAddress ?? null,
    active_sessions: value.active_sessions ?? value.activeSessions ?? 0,
    total_requests: value.total_requests ?? value.totalRequests ?? 0,
    total_tool_calls: value.total_tool_calls ?? value.totalToolCalls ?? 0,
    total_resource_reads:
      value.total_resource_reads ?? value.totalResourceReads ?? 0,
    started_at: value.started_at ?? value.startedAt ?? null,
    uptime_secs: value.uptime_secs ?? value.uptimeSecs ?? 0,
    last_error: value.last_error ?? value.lastError ?? null,
    protocol_version: value.protocol_version ?? value.protocolVersion ?? "",
  };
}

function fromMcpWire<T extends object>(
  row: T,
  fields: Partial<Record<keyof T, string>>,
): T {
  const result = { ...row } as Record<string, unknown>;
  for (const [name, wire] of Object.entries(fields)) {
    if (typeof wire === "string" && !(name in result) && wire in result) {
      result[name] = result[wire];
    }
  }
  return result as T;
}

function normalizeMcpConfig(config: unknown): McpServerConfig {
  const value = (
    typeof config === "object" && config !== null ? config : {}
  ) as WireMcpServerConfig;

  return {
    enabled: value.enabled ?? DEFAULT_MCP_CONFIG.enabled,
    port: value.port ?? DEFAULT_MCP_CONFIG.port,
    host: value.host ?? DEFAULT_MCP_CONFIG.host,
    require_auth:
      value.require_auth ??
      value.requireAuth ??
      DEFAULT_MCP_CONFIG.require_auth,
    api_key: value.api_key ?? value.apiKey ?? DEFAULT_MCP_CONFIG.api_key,
    allow_remote:
      value.allow_remote ??
      value.allowRemote ??
      DEFAULT_MCP_CONFIG.allow_remote,
    max_sessions:
      value.max_sessions ??
      value.maxSessions ??
      DEFAULT_MCP_CONFIG.max_sessions,
    session_timeout_secs:
      value.session_timeout_secs ??
      value.sessionTimeoutSecs ??
      DEFAULT_MCP_CONFIG.session_timeout_secs,
    cors_enabled:
      value.cors_enabled ??
      value.corsEnabled ??
      DEFAULT_MCP_CONFIG.cors_enabled,
    cors_origins:
      value.cors_origins ??
      value.corsOrigins ??
      DEFAULT_MCP_CONFIG.cors_origins,
    rate_limit_per_minute:
      value.rate_limit_per_minute ??
      value.rateLimitPerMinute ??
      DEFAULT_MCP_CONFIG.rate_limit_per_minute,
    logging_enabled:
      value.logging_enabled ??
      value.loggingEnabled ??
      DEFAULT_MCP_CONFIG.logging_enabled,
    log_level:
      value.log_level ?? value.logLevel ?? DEFAULT_MCP_CONFIG.log_level,
    enabled_tools:
      value.enabled_tools ??
      value.enabledTools ??
      DEFAULT_MCP_CONFIG.enabled_tools,
    use_tool_allowlist:
      value.use_tool_allowlist ??
      value.useToolAllowlist ??
      DEFAULT_MCP_CONFIG.use_tool_allowlist,
    skip_permission_prompts:
      value.skip_permission_prompts ?? value.skipPermissionPrompts ?? false,
    denied_tools: value.denied_tools ?? value.deniedTools ?? [],
    denied_prompts: value.denied_prompts ?? value.deniedPrompts ?? [],
    prompts_requiring_approval:
      value.prompts_requiring_approval ?? value.promptsRequiringApproval ?? [],
    notify_only_tools: value.notify_only_tools ?? value.notifyOnlyTools ?? [],
    tools_requiring_approval:
      value.tools_requiring_approval ??
      value.toolsRequiringApproval ??
      DEFAULT_MCP_CONFIG.tools_requiring_approval,
    use_resource_allowlist:
      value.use_resource_allowlist ?? value.useResourceAllowlist ?? false,
    enabled_resources:
      value.enabled_resources ??
      value.enabledResources ??
      DEFAULT_MCP_CONFIG.enabled_resources,
    enabled_prompts:
      value.enabled_prompts ??
      value.enabledPrompts ??
      DEFAULT_MCP_CONFIG.enabled_prompts,
    use_prompt_allowlist:
      value.use_prompt_allowlist ??
      value.usePromptAllowlist ??
      DEFAULT_MCP_CONFIG.use_prompt_allowlist,
    expose_sensitive_data:
      value.expose_sensitive_data ??
      value.exposeSensitiveData ??
      DEFAULT_MCP_CONFIG.expose_sensitive_data,
    allow_vault_metadata:
      value.allow_vault_metadata ?? value.allowVaultMetadata ?? false,
    allow_vault_changes:
      value.allow_vault_changes ?? value.allowVaultChanges ?? false,
    allow_vault_delete:
      value.allow_vault_delete ?? value.allowVaultDelete ?? false,
    allow_document_read:
      value.allow_document_read ?? value.allowDocumentRead ?? false,
    allow_document_changes:
      value.allow_document_changes ?? value.allowDocumentChanges ?? false,
    allow_document_delete:
      value.allow_document_delete ?? value.allowDocumentDelete ?? false,
    allow_vault_fill: value.allow_vault_fill ?? value.allowVaultFill ?? false,
    allow_automation_read:
      value.allow_automation_read ?? value.allowAutomationRead ?? false,
    allow_automation_changes:
      value.allow_automation_changes ?? value.allowAutomationChanges ?? false,
    allow_automation_delete:
      value.allow_automation_delete ?? value.allowAutomationDelete ?? false,
    allow_session_channels:
      value.allow_session_channels ??
      value.allowSessionChannels ??
      DEFAULT_MCP_CONFIG.allow_session_channels,
    allow_session_input:
      value.allow_session_input ??
      value.allowSessionInput ??
      DEFAULT_MCP_CONFIG.allow_session_input,
    allow_diagnostics:
      value.allow_diagnostics ??
      value.allowDiagnostics ??
      DEFAULT_MCP_CONFIG.allow_diagnostics,
    allow_cef_devtools:
      value.allow_cef_devtools ??
      value.allowCefDevtools ??
      DEFAULT_MCP_CONFIG.allow_cef_devtools,
    allow_rdp_status:
      value.allow_rdp_status ??
      value.allowRdpStatus ??
      DEFAULT_MCP_CONFIG.allow_rdp_status,
    allow_rdp_snapshot:
      value.allow_rdp_snapshot ??
      value.allowRdpSnapshot ??
      DEFAULT_MCP_CONFIG.allow_rdp_snapshot,
    allow_terminal_sharing:
      value.allow_terminal_sharing ??
      value.allowTerminalSharing ??
      DEFAULT_MCP_CONFIG.allow_terminal_sharing,
    allow_workspace_requests:
      value.allow_workspace_requests ??
      value.allowWorkspaceRequests ??
      DEFAULT_MCP_CONFIG.allow_workspace_requests,
    notify_only_panel_navigation:
      value.notify_only_panel_navigation ??
      value.notifyOnlyPanelNavigation ??
      DEFAULT_MCP_CONFIG.notify_only_panel_navigation,
    allow_connection_edits:
      value.allow_connection_edits ??
      value.allowConnectionEdits ??
      DEFAULT_MCP_CONFIG.allow_connection_edits,
    server_instructions:
      value.server_instructions ??
      value.serverInstructions ??
      DEFAULT_MCP_CONFIG.server_instructions,
    sse_enabled:
      value.sse_enabled ?? value.sseEnabled ?? DEFAULT_MCP_CONFIG.sse_enabled,
    auto_start:
      value.auto_start ?? value.autoStart ?? DEFAULT_MCP_CONFIG.auto_start,
  };
}

export function toTauriMcpConfig(
  config: McpServerConfig,
): TauriMcpServerConfig {
  return {
    enabled: config.enabled,
    port: config.port,
    host: config.host,
    requireAuth: config.require_auth,
    apiKey: config.api_key,
    allowRemote: config.allow_remote,
    maxSessions: config.max_sessions,
    sessionTimeoutSecs: config.session_timeout_secs,
    corsEnabled: config.cors_enabled,
    corsOrigins: config.cors_origins,
    rateLimitPerMinute: config.rate_limit_per_minute,
    loggingEnabled: config.logging_enabled,
    logLevel: config.log_level,
    enabledTools: config.enabled_tools,
    useToolAllowlist: config.use_tool_allowlist,
    skipPermissionPrompts: config.skip_permission_prompts,
    deniedTools: config.denied_tools,
    deniedPrompts: config.denied_prompts,
    promptsRequiringApproval: config.prompts_requiring_approval,
    notifyOnlyTools: config.notify_only_tools,
    toolsRequiringApproval: config.tools_requiring_approval,
    enabledResources: config.enabled_resources,
    useResourceAllowlist: config.use_resource_allowlist,
    enabledPrompts: config.enabled_prompts,
    usePromptAllowlist: config.use_prompt_allowlist,
    exposeSensitiveData: config.expose_sensitive_data,
    allowVaultMetadata: config.allow_vault_metadata,
    allowVaultChanges: config.allow_vault_changes,
    allowVaultDelete: config.allow_vault_delete,
    allowDocumentRead: config.allow_document_read,
    allowDocumentChanges: config.allow_document_changes,
    allowDocumentDelete: config.allow_document_delete,
    allowVaultFill: config.allow_vault_fill,
    allowAutomationRead: config.allow_automation_read,
    allowAutomationChanges: config.allow_automation_changes,
    allowAutomationDelete: config.allow_automation_delete,
    allowSessionChannels: config.allow_session_channels,
    allowSessionInput: config.allow_session_input,
    allowDiagnostics: config.allow_diagnostics,
    allowCefDevtools: config.allow_cef_devtools,
    allowRdpStatus: config.allow_rdp_status,
    allowRdpSnapshot: config.allow_rdp_snapshot,
    allowTerminalSharing: config.allow_terminal_sharing,
    allowWorkspaceRequests: config.allow_workspace_requests,
    notifyOnlyPanelNavigation: config.notify_only_panel_navigation,
    allowConnectionEdits: config.allow_connection_edits,
    serverInstructions: config.server_instructions,
    sseEnabled: config.sse_enabled,
    autoStart: config.auto_start,
  };
}

// ─── Types ─────────────────────────────────────────────────────────

export interface UseMcpServerResult {
  // Panel state
  activeTab: McpPanelTab;
  setActiveTab: (tab: McpPanelTab) => void;

  // Loading / Error
  isLoading: boolean;
  error: string | null;
  clearError: () => void;

  // Status
  status: McpServerStatus | null;
  refreshStatus: () => Promise<void>;

  // Server lifecycle
  startServer: () => Promise<void>;
  stopServer: () => Promise<void>;
  isStarting: boolean;
  isStopping: boolean;

  // Configuration
  config: McpServerConfig;
  updateConfig: (config: McpServerConfig) => Promise<void>;
  isSavingConfig: boolean;

  // API Key
  generateApiKey: () => Promise<string | null>;
  isGeneratingKey: boolean;

  // Sessions
  sessions: McpSession[];
  refreshSessions: () => Promise<void>;
  disconnectSession: (sessionId: string) => Promise<void>;
  cleanupSessions: (all: boolean) => Promise<number | null>;

  // Tools / Resources / Prompts
  tools: McpTool[];
  resources: McpResource[];
  prompts: McpPrompt[];
  refreshCapabilities: () => Promise<void>;

  // Metrics
  metrics: McpMetrics | null;
  refreshMetrics: () => Promise<void>;
  resetMetrics: () => Promise<void>;

  // Logs
  logs: McpLogEntry[];
  refreshLogs: () => Promise<void>;
  clearLogs: () => Promise<void>;

  // Events
  events: McpEvent[];
  refreshEvents: () => Promise<void>;

  // Tool call history
  toolCallLogs: McpToolCallLog[];
  refreshToolCallLogs: () => Promise<void>;
}

// ─── Hook ──────────────────────────────────────────────────────────

export function useMcpServer(
  isOpen: boolean,
  initialTab: McpPanelTab = "overview",
): UseMcpServerResult {
  // Panel tab state
  const [activeTab, setActiveTab] = useState<McpPanelTab>(initialTab);

  // Loading states
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isSavingConfig, setIsSavingConfig] = useState(false);
  const [isGeneratingKey, setIsGeneratingKey] = useState(false);

  // Core data
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [config, setConfig] = useState<McpServerConfig>(DEFAULT_MCP_CONFIG);
  const [sessions, setSessions] = useState<McpSession[]>([]);
  const [tools, setTools] = useState<McpTool[]>([]);
  const [resources, setResources] = useState<McpResource[]>([]);
  const [prompts, setPrompts] = useState<McpPrompt[]>([]);
  const [metrics, setMetrics] = useState<McpMetrics | null>(null);
  const [logs, setLogs] = useState<McpLogEntry[]>([]);
  const [events, setEvents] = useState<McpEvent[]>([]);
  const [toolCallLogs, setToolCallLogs] = useState<McpToolCallLog[]>([]);

  // Polling ref
  const pollingRef = useRef<(() => void) | null>(null);

  const clearError = useCallback(() => setError(null), []);

  // ── Refresh helpers ────────────────────────────────────

  const refreshStatus = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const s = normalizeMcpStatus(
        await invoke<WireMcpServerStatus>("mcp_get_status"),
      );
      setStatus(s);
    } catch (e: any) {
      console.warn("Failed to get MCP status:", e);
    }
  }, []);

  const refreshConfig = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const c = await invoke<unknown>("mcp_get_config");
      setConfig(normalizeMcpConfig(c));
    } catch (e: any) {
      console.warn("Failed to get MCP config:", e);
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const s = await invoke<McpSession[]>("mcp_list_sessions");
      setSessions(
        s.map((session) =>
          fromMcpWire(session, {
            client_info: "clientInfo",
            protocol_version: "protocolVersion",
            client_capabilities: "clientCapabilities",
            created_at: "createdAt",
            last_active: "lastActive",
            request_count: "requestCount",
            log_level: "logLevel",
          }),
        ),
      );
    } catch (e: any) {
      console.warn("Failed to list MCP sessions:", e);
    }
  }, []);

  const refreshCapabilities = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const [t, r, p] = await Promise.all([
        invoke<McpTool[]>("mcp_get_tools", { includeDisabled: true }),
        invoke<McpResource[]>("mcp_get_resources", { includeDisabled: true }),
        invoke<McpPrompt[]>("mcp_get_prompts", { includeDisabled: true }),
      ]);
      setTools(
        t.map((tool) =>
          tool.annotations
            ? {
                ...tool,
                annotations: fromMcpWire(tool.annotations, {
                  read_only: "readOnly",
                  requires_confirmation: "requiresConfirmation",
                  open_world: "openWorld",
                }),
              }
            : tool,
        ),
      );
      setResources(r);
      setPrompts(p);
    } catch (e: any) {
      console.warn("Failed to get MCP capabilities:", e);
    }
  }, []);

  const refreshMetrics = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const m = await invoke<McpMetrics>("mcp_get_metrics");
      setMetrics(
        fromMcpWire(m, {
          total_requests: "totalRequests",
          total_tool_calls: "totalToolCalls",
          total_resource_reads: "totalResourceReads",
          active_sessions: "activeSessions",
          errors: "totalErrors",
          avg_response_ms: "avgResponseTimeMs",
          peak_sessions: "peakSessions",
        }),
      );
    } catch (e: any) {
      console.warn("Failed to get MCP metrics:", e);
    }
  }, []);

  const refreshLogs = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const l = await invoke<McpLogEntry[]>("mcp_get_logs", { limit: 200 });
      setLogs(l);
    } catch (e: any) {
      console.warn("Failed to get MCP logs:", e);
    }
  }, []);

  const refreshEvents = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const e = await invoke<McpEvent[]>("mcp_get_events", { limit: 200 });
      setEvents(
        e.map((event) => {
          const normalized = fromMcpWire(event, { event_type: "eventType" });
          const kind = normalized.event_type?.replace(
            /(^|_)([a-z])/g,
            (_, __, letter: string) => letter.toUpperCase(),
          );
          return { ...normalized, event_type: kind as McpEvent["event_type"] };
        }),
      );
    } catch (e: any) {
      console.warn("Failed to get MCP events:", e);
    }
  }, []);

  const refreshToolCallLogs = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const l = await invoke<McpToolCallLog[]>("mcp_get_tool_call_logs", {
        limit: 100,
      });
      setToolCallLogs(
        l.map((call) =>
          fromMcpWire(call, {
            tool_name: "toolName",
            params: "arguments",
            duration_ms: "durationMs",
            session_id: "sessionId",
          }),
        ),
      );
    } catch (e: any) {
      console.warn("Failed to get MCP tool call logs:", e);
    }
  }, []);

  // ── Server lifecycle ───────────────────────────────────

  const startServer = useCallback(async () => {
    if (!isTauri()) return;
    setError(null);
    setIsStarting(true);
    try {
      const s = normalizeMcpStatus(
        await invoke<WireMcpServerStatus>("mcp_start_server"),
      );
      setStatus(s);
    } catch (e: any) {
      setError(
        typeof e === "string" ? e : e.message || "Failed to start MCP server",
      );
    } finally {
      setIsStarting(false);
    }
  }, []);

  const stopServer = useCallback(async () => {
    if (!isTauri()) return;
    setError(null);
    setIsStopping(true);
    try {
      const s = normalizeMcpStatus(
        await invoke<WireMcpServerStatus>("mcp_stop_server"),
      );
      setStatus(s);
      setSessions([]);
    } catch (e: any) {
      setError(
        typeof e === "string" ? e : e.message || "Failed to stop MCP server",
      );
    } finally {
      setIsStopping(false);
    }
  }, []);

  // ── Configuration ──────────────────────────────────────

  const updateConfig = useCallback(
    async (newConfig: McpServerConfig) => {
      if (!isTauri()) return;
      setError(null);
      setIsSavingConfig(true);
      try {
        const normalizedConfig = normalizeMcpConfig(newConfig);
        await invoke("mcp_update_config", {
          config: toTauriMcpConfig(normalizedConfig),
        });
        setConfig(normalizedConfig);
        await Promise.all([refreshStatus(), refreshCapabilities()]);
      } catch (e: any) {
        setError(
          typeof e === "string"
            ? e
            : e.message || "Failed to update MCP config",
        );
      } finally {
        setIsSavingConfig(false);
      }
    },
    [refreshStatus, refreshCapabilities],
  );

  // ── API Key ────────────────────────────────────────────

  const generateApiKey = useCallback(async (): Promise<string | null> => {
    if (!isTauri()) return null;
    setIsGeneratingKey(true);
    try {
      const key = await invoke<string>("mcp_generate_api_key");
      await refreshConfig();
      return key;
    } catch (e: any) {
      setError(
        typeof e === "string" ? e : e.message || "Failed to generate API key",
      );
      return null;
    } finally {
      setIsGeneratingKey(false);
    }
  }, [refreshConfig]);

  // ── Sessions ───────────────────────────────────────────

  const disconnectSession = useCallback(
    async (sessionId: string) => {
      if (!isTauri()) return;
      try {
        await invoke("mcp_disconnect_session", { sessionId });
        await refreshSessions();
      } catch (e: any) {
        setError(
          typeof e === "string"
            ? e
            : e.message || "Failed to disconnect session",
        );
      }
    },
    [refreshSessions],
  );

  const cleanupSessions = useCallback(
    async (all: boolean) => {
      if (!isTauri()) return null;
      try {
        const removed = await invoke<number>("mcp_cleanup_sessions", { all });
        await Promise.all([refreshSessions(), refreshStatus()]);
        return removed;
      } catch (error) {
        setError(
          typeof error === "string" ? error : "Failed to clean up MCP sessions",
        );
        return null;
      }
    },
    [refreshSessions, refreshStatus],
  );

  // ── Logs ───────────────────────────────────────────────

  const clearLogs = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await invoke("mcp_clear_logs");
      setLogs([]);
    } catch (e: any) {
      console.warn("Failed to clear MCP logs:", e);
    }
  }, []);

  // ── Metrics ────────────────────────────────────────────

  const resetMetrics = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await invoke("mcp_reset_metrics");
      await refreshMetrics();
    } catch (e: any) {
      console.warn("Failed to reset MCP metrics:", e);
    }
  }, [refreshMetrics]);

  // ── Initial load when panel opens ──────────────────────

  useEffect(() => {
    if (!isOpen) return;
    setIsLoading(true);
    Promise.all([
      refreshStatus(),
      refreshConfig(),
      refreshCapabilities(),
    ]).finally(() => setIsLoading(false));
  }, [isOpen, refreshStatus, refreshConfig, refreshCapabilities]);

  // ── Tab-specific data loading ──────────────────────────

  useEffect(() => {
    if (!isOpen) return;
    switch (activeTab) {
      case "sessions":
        refreshSessions();
        break;
      case "logs":
        refreshLogs();
        break;
      case "events":
        refreshEvents();
        refreshToolCallLogs();
        break;
      case "overview":
        refreshStatus();
        refreshMetrics();
        break;
    }
  }, [
    isOpen,
    activeTab,
    refreshSessions,
    refreshLogs,
    refreshEvents,
    refreshToolCallLogs,
    refreshStatus,
    refreshMetrics,
  ]);

  // ── Status polling when server is running ──────────────

  useEffect(() => {
    if (!isOpen || (!status?.running && activeTab !== "sessions")) {
      if (pollingRef.current) {
        pollingRef.current();
        pollingRef.current = null;
      }
      return;
    }

    // Pauses while hidden; one catch-up on return.
    pollingRef.current = createVisibleInterval(() => {
      refreshStatus();
      if (activeTab === "sessions") refreshSessions();
      if (activeTab === "logs") refreshLogs();
      if (activeTab === "events") {
        refreshEvents();
        refreshToolCallLogs();
      }
      if (activeTab === "overview") refreshMetrics();
    }, 5000);

    return () => {
      if (pollingRef.current) {
        pollingRef.current();
        pollingRef.current = null;
      }
    };
  }, [
    isOpen,
    status?.running,
    activeTab,
    refreshStatus,
    refreshSessions,
    refreshLogs,
    refreshEvents,
    refreshToolCallLogs,
    refreshMetrics,
  ]);

  return {
    activeTab,
    setActiveTab,
    isLoading,
    error,
    clearError,
    status,
    refreshStatus,
    startServer,
    stopServer,
    isStarting,
    isStopping,
    config,
    updateConfig,
    isSavingConfig,
    generateApiKey,
    isGeneratingKey,
    sessions,
    refreshSessions,
    disconnectSession,
    cleanupSessions,
    tools,
    resources,
    prompts,
    refreshCapabilities,
    metrics,
    refreshMetrics,
    resetMetrics,
    logs,
    refreshLogs,
    clearLogs,
    events,
    refreshEvents,
    toolCallLogs,
    refreshToolCallLogs,
  };
}
