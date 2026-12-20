import {
  SessionChannels,
  channelFailure,
  type ChannelAction,
} from "../../hooks/window/useLiveMcpTab";
import { executeAutomationAction } from "../../hooks/window/mcpAutomation";
import type { DatabaseAutomationApi } from "../../types/recording/automationLibrary";
import { executeDocumentAction } from "../../hooks/window/mcpDocuments";
import type { DatabaseDocumentStore } from "../../types/documents/document";
import { executeVaultAction } from "../../hooks/window/mcpVault";
import type { DatabaseCredentialVaultApi } from "../../types/security/databaseCredentialVault";
import { signalMcpLine } from "../../hooks/window/mcpInputFeedback";
import { friendlyMcpName } from "../../types/mcp/mcpServer";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MousePointer2 } from "lucide-react";
import { McpExecPreview, type McpRun } from "../ssh/webTerminal/McpExecPreview";
import { listen } from "@tauri-apps/api/event";
import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  Connection,
  ConnectionSession,
} from "../../types/connection/connection";
import { isRealConnectionSession } from "../../utils/session/sessionClassification";
import { useMcpDecision } from "../../hooks/settings/useMcpDecision";
import { AutomationRequestToast } from "./AutomationRequestToast";
import { connectionSearch } from "../../utils/connection/connectionSearch";

const panelNames = {
  connections: "Connections",
  settings: "Settings",
  documents: "Documents",
  credential_vault: "Credential Vault",
  scripts: "Script Manager",
  macros: "Macro Manager",
  recordings: "Recording Manager",
  vpn: "VPN settings",
  trust_center: "Trust Center",
};
export type AppPanel = keyof typeof panelNames;
type Selector = { kind: "id" | "name"; value: string };
type ConnectionEdit = { name?: string; favorite?: boolean };
type WorkspaceAction =
  | ChannelAction
  | { kind: "approve_access"; name: string; prompt: boolean }
  | { kind: "connect_saved"; by: Selector }
  | { kind: "review_ssh_command"; by: Selector; command: string }
  | ({ kind: "edit_saved_connection"; by: Selector } & ConnectionEdit)
  | { kind: "open_databases"; notify_only?: boolean }
  | { kind: "open_panel"; panel: AppPanel; notify_only?: boolean }
  | {
      kind: "approve_read";
      tool:
        | "server_status"
        | "mcp_diagnostics"
        | "mcp_effective_permissions"
        | "rdp_session_status"
        | "saved_connections"
        | "active_sessions";
      offset?: number;
      query?: string;
    };
type WorkspaceRequest = {
  clientScope?: string;
  id: string;
  action: WorkspaceAction;
  notify_only?: boolean;
};
type PresentedRequest = {
  request: WorkspaceRequest;
  databaseScope: string | null;
};

interface Props {
  vault?: DatabaseCredentialVaultApi;
  documents?: DatabaseDocumentStore;
  automationLibrary?: DatabaseAutomationApi;
  databaseScope: string | null;
  highlightTarget?: boolean;
  flashCommands?: boolean;
  indicatorColor?: string;
  visibleSeconds?: number;
  activeTabId?: string | null;
  revealTab?: (id: string) => void;
  connections: Connection[];
  sessions?: ConnectionSession[];
  connect: (
    connection: Connection,
    assertCurrent: () => void,
  ) => void | Promise<unknown>;
  openDatabases: () => void;
  configureMcp?: () => void;
  openPanel?: (panel: AppPanel) => void;
  notify?: (message: string, review?: boolean) => void;
  editConnection?: (connection: Connection, edit: ConnectionEdit) => void;
}

function connectionMatches(props: Props, action: WorkspaceAction) {
  if (!props.databaseScope || !("by" in action)) return {};
  const { kind, value } = action.by;
  const eligible = props.connections.filter(
    (item) =>
      !item.isGroup &&
      (action.kind !== "review_ssh_command" || item.protocol === "ssh"),
  );
  const exact = eligible.filter((item) => item[kind] === value);
  if (exact.length === 1) return { exact: exact[0] };
  return {
    choices:
      exact.length > 1 ? exact : eligible.filter(connectionSearch(value)),
  };
}

function resolveConnection(
  matches: ReturnType<typeof connectionMatches>,
  selectedId?: string,
) {
  if (selectedId === undefined) return matches.exact;
  if (matches.exact)
    return matches.exact.id === selectedId ? matches.exact : undefined;
  const selected = matches.choices?.filter((item) => item.id === selectedId);
  return selected?.length === 1 ? selected[0] : undefined;
}

function inventoryPage<
  T extends { id: string; name: string; protocol: string },
>(entries: T[], offset: number) {
  const encoder = new TextEncoder();
  const validLabel = (label: unknown): label is string =>
    typeof label === "string" &&
    label.trim().length > 0 &&
    encoder.encode(label).length <= 128 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(label);
  const eligible = entries.filter((entry) =>
    Object.values(entry).every(validLabel),
  );
  const limit = offset + 100;
  return {
    entries: eligible.slice(offset, limit),
    ...(limit < eligible.length ? { nextOffset: limit } : {}),
  };
}

function workspaceInventory(
  props: Props,
  tool: "saved_connections" | "active_sessions",
  offset: number,
  query = "",
) {
  const saved = props.connections.filter((connection) => !connection.isGroup);
  if (tool === "saved_connections") {
    const { entries, ...page } = inventoryPage(
      saved
        .filter(connectionSearch(query))
        .map(({ id, name, protocol }) => ({ id, name, protocol })),
      offset,
    );
    return { connections: entries, ...page };
  }
  const savedIds = new Set(saved.map(({ id }) => id));
  const active = (props.sessions ?? []).filter(
    (session) =>
      savedIds.has(session.connectionId) &&
      isRealConnectionSession(session) &&
      ["connecting", "connected", "reconnecting"].includes(session.status),
  );
  const { entries, ...page } = inventoryPage(
    active.map(({ id, name, protocol, connectionId, status }) => ({
      id,
      name,
      protocol,
      connectionId,
      status,
    })),
    offset,
  );
  return { sessions: entries, ...page };
}

function liveSsh(props: Props, connection?: Connection) {
  if (!connection || !props.databaseScope || connection.protocol !== "ssh")
    return;
  const matches = props.sessions?.filter(
    (session) =>
      session.connectionId === connection.id &&
      session.protocol === "ssh" &&
      session.hostname === connection.hostname &&
      session.status === "connected" &&
      session.backendSessionId &&
      !session.layout?.isDetached,
  );
  return matches?.length === 1 ? matches[0] : undefined;
}

function McpTarget({ id, color = "#fb923c" }: { id?: string; color?: string }) {
  const [retained, setRetained] = useState(id);
  const target = id ?? retained;
  const [nodes, setNodes] = useState<{
    tab: HTMLElement | null;
    pane: HTMLElement | null;
  }>({ tab: null, pane: null });
  useLayoutEffect(() => {
    if (id) {
      setRetained(id);
      return;
    }
    const timer = setTimeout(() => setRetained(undefined), 220);
    return () => clearTimeout(timer);
  }, [id]);
  useLayoutEffect(() => {
    if (!target) {
      setNodes({ tab: null, pane: null });
      return;
    }
    let tab: HTMLElement | null = null;
    let pane: HTMLElement | null = null;
    const find = () => {
      if (tab?.isConnected && pane?.isConnected) return;
      tab = document.getElementById("session-tab-" + target);
      pane =
        Array.from(
          document.querySelectorAll<HTMLElement>("[data-session-id]"),
        ).find((node) => node.dataset.sessionId === target) ?? null;
      setNodes((previous) =>
        previous.tab === tab && previous.pane === pane
          ? previous
          : { tab, pane },
      );
    };
    find();
    // Tiling, reconnecting and revealing a suspended tab can replace either node.
    const observer = new MutationObserver(find);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [target]);
  const frame = { boxShadow: `inset 0 0 0 2px ${color}`, opacity: id ? 1 : 0 };
  const overlay =
    "pointer-events-none absolute inset-0 transition-opacity duration-200 motion-reduce:transition-none";
  return (
    <>
      {nodes.tab &&
        createPortal(
          <span
            data-testid="mcp-tab-target"
            aria-hidden="true"
            className={overlay + " z-10 rounded-sm"}
            style={frame}
          >
            <span
              className="absolute right-0 bottom-0 flex items-center rounded-tl px-1 text-[10px] font-bold text-black"
              style={{ backgroundColor: color }}
            >
              <MousePointer2 size={13} fill="currentColor" /> MCP
            </span>
          </span>,
          nodes.tab,
        )}
      {nodes.pane &&
        createPortal(
          <div
            data-testid="mcp-pane-target"
            aria-hidden="true"
            className={overlay}
            style={{ ...frame, zIndex: 1201 }}
          />,
          nodes.pane,
        )}
    </>
  );
}

type SshGrant = {
  scope: string;
  client: string;
  connection: Connection;
  tabId: string;
  backend: string;
  command: string;
  until: number;
  remaining: number;
};

async function reportSsh(id: string, status: string) {
  return invoke<boolean>("mcp_report_ssh_review", { id, status }).catch(
    () => false,
  );
}

function policyName(action: WorkspaceAction) {
  switch (action.kind) {
    case "channel":
      return action.tool;
    case "approve_access":
      return action.name;
    case "approve_read":
      return action.tool === "saved_connections"
        ? "list_saved_connections"
        : action.tool === "active_sessions"
          ? "list_active_sessions"
          : action.tool;
    case "connect_saved":
      return "request_connect_saved_server";
    case "edit_saved_connection":
      return "request_edit_saved_connection";
    case "review_ssh_command":
      return "request_review_ssh_command";
    case "open_panel":
      return "request_open_app_panel";
    case "open_databases":
      return "request_open_databases";
  }
}

export function WorkspaceMcpRequest(props: Props) {
  const remember = useMcpDecision();
  const [channels] = useState(() => new SessionChannels());
  useLayoutEffect(
    () => () => channels.clear(),
    [channels, props.databaseScope],
  );
  const current = useRef<Props | null>(null);
  const responding = useRef(false);
  const revision = useRef(0);
  const [presented, setPresented] = useState<PresentedRequest | null>(null);
  const request = presented?.request;
  const [grant, setGrant] = useState<SshGrant | null>(null);
  const [run, setRun] = useState<McpRun | null>(null);
  const [recent, setRecent] = useState<{
    tabId?: string;
    connectionId?: string;
    scope: string | null;
  } | null>(null);
  useEffect(() => {
    if (!recent) return;
    const timeout = setTimeout(
      () => setRecent(null),
      (props.visibleSeconds ?? 12) * 1000,
    );
    return () => clearTimeout(timeout);
  }, [recent, props.visibleSeconds]);
  const lastNotified = useRef<string | null>(null);
  const activeGrant = useRef<SshGrant | null>(null);

  useLayoutEffect(() => {
    const session = grant && liveSsh(props, grant.connection);
    if (
      !grant ||
      grant.scope !== props.databaseScope ||
      !props.connections.includes(grant.connection) ||
      session?.backendSessionId !== grant.backend ||
      session.id !== grant.tabId ||
      grant.until <= Date.now()
    ) {
      activeGrant.current = null;
      if (grant) setGrant(null);
      return;
    }
    activeGrant.current = grant;
    const timeout = setTimeout(() => setGrant(null), grant.until - Date.now());
    return () => clearTimeout(timeout);
  }, [grant, props]);

  useEffect(() => {
    if (run && run.scope !== props.databaseScope) setRun(null);
  }, [props.databaseScope, run]);
  const [selection, setSelection] = useState<{
    requestId: string;
    connectionId: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    current.current = props;
    return () => {
      current.current = null;
    };
  }, [props]);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    let wake = false;
    async function poll() {
      if (disposed) return;
      if (polling) {
        wake = true;
        return;
      }
      if (responding.current) {
        timer = setTimeout(poll, 100);
        return;
      }
      polling = true;
      clearTimeout(timer);
      wake = false;
      try {
        if (!responding.current) {
          const started = revision.current;
          const scope = current.current?.databaseScope;
          const next = await invoke<WorkspaceRequest | null>(
            "mcp_pending_workspace_request",
          );
          if (!disposed && started === revision.current) {
            if (next?.notify_only && next.action.kind === "approve_read") {
              setPresented(null);
              const active = current.current;
              const { tool, offset, query } = next.action;
              if (
                !active?.notify ||
                !scope ||
                active.databaseScope !== scope ||
                (tool !== "saved_connections" && tool !== "active_sessions")
              )
                return;
              const result = await invoke<WorkspaceAction | null>(
                "mcp_consume_workspace_request",
                {
                  id: next.id,
                  automatic: true,
                  inventory: workspaceInventory(
                    active,
                    tool,
                    offset ?? 0,
                    query,
                  ),
                },
              );
              if (
                !disposed &&
                result?.kind === "approve_read" &&
                result.tool === tool
              ) {
                active.notify(
                  tool === "saved_connections"
                    ? "MCP read a page of saved connections."
                    : "MCP read a page of active sessions.",
                );
              }
              return;
            }
            if (
              next &&
              (next.action.kind === "open_panel" ||
                next.action.kind === "open_databases") &&
              next.action.notify_only
            ) {
              setPresented(null);
              const active = current.current;
              if (
                !active?.notify ||
                !document.hasFocus() ||
                (next.action.kind === "open_panel" && !active.openPanel)
              )
                return;
              const action = await invoke<WorkspaceAction | null>(
                "mcp_consume_workspace_request",
                { id: next.id, automatic: true },
              );
              const latest = current.current;
              if (disposed || !document.hasFocus() || !latest?.notify) return;
              if (
                action?.kind === "open_databases" &&
                action.notify_only &&
                next.action.kind === action.kind
              ) {
                latest.notify("MCP requested opening Databases.");
                latest.openDatabases();
              } else if (
                action?.kind === "open_panel" &&
                action.notify_only &&
                next.action.kind === action.kind &&
                action.panel === next.action.panel &&
                latest.openPanel
              ) {
                latest.notify(
                  `MCP requested opening ${panelNames[action.panel]}.`,
                );
                latest.openPanel(action.panel);
              }
              return;
            }
            if (next && !next.notify_only && lastNotified.current !== next.id) {
              lastNotified.current = next.id;
              if (
                !document.hasFocus() ||
                document.visibilityState !== "visible"
              ) {
                current.current?.notify?.(
                  next.action.kind === "review_ssh_command"
                    ? "An SSH command is awaiting review in sortOfRemoteNG."
                    : "An MCP request is awaiting review in sortOfRemoteNG.",
                  true,
                );
              }
            }
            const databaseScope = current.current?.databaseScope ?? null;
            setPresented((previous) => {
              if (!next) return null;
              if (previous?.request.id === next.id) return previous;
              return { request: next, databaseScope };
            });
          }
        }
      } catch {
        if (!disposed) setPresented(null);
      } finally {
        polling = false;
        if (!disposed) timer = setTimeout(poll, wake ? 60 : 1500);
      }
    }
    // A native event wakes the queue without a second LLM round trip.
    // Keep a slow fallback for older desktops and missed/coalesced events.
    const subscription = listen<string>(
      "automation-activity",
      ({ payload }) => {
        if (disposed || payload !== "mcp") return;
        clearTimeout(timer);
        wake = true;
        timer = setTimeout(poll, 60);
      },
    ).catch(() => undefined);
    void poll();
    return () => {
      disposed = true;
      void subscription.then((stop) => stop?.());
      clearTimeout(timer);
    };
  }, []);

  const matches =
    request && presented.databaseScope === props.databaseScope
      ? connectionMatches(props, request.action)
      : {};
  const selectedId =
    selection?.requestId === request?.id ? selection?.connectionId : undefined;
  const connection = resolveConnection(matches, selectedId);
  const ssh = liveSsh(props, connection);
  const matchingTabs = props.sessions?.filter(
    (s) =>
      connection &&
      s.connectionId === connection.id &&
      s.protocol === connection.protocol,
  );
  const channelTab =
    request?.action.kind === "channel"
      ? channels.target(request.clientScope ?? "stateless", request.action)
      : undefined;
  const targetId =
    channelTab ??
    ssh?.id ??
    (matchingTabs?.length === 1 ? matchingTabs[0].id : undefined);
  const inventoryRequest =
    request?.action.kind === "approve_read" &&
    (request.action.tool === "saved_connections" ||
      request.action.tool === "active_sessions")
      ? {
          tool: request.action.tool,
          offset: request.action.offset ?? 0,
          query: request.action.query,
        }
      : undefined;
  const databaseAvailable =
    Boolean(props.databaseScope) &&
    presented?.databaseScope === props.databaseScope;

  const repeat =
    grant &&
    ssh &&
    request?.action.kind === "review_ssh_command" &&
    request.action.by.kind === "id" &&
    request.clientScope === grant.client &&
    connection === grant.connection &&
    request.action.command === grant.command &&
    ssh.id === grant.tabId &&
    ssh.backendSessionId === grant.backend &&
    grant.scope === props.databaseScope &&
    grant.until > Date.now()
      ? grant
      : null;

  useEffect(() => {
    if (repeat && !busy && !error && document.visibilityState === "visible") {
      void respond(true, "repeat");
    }
  }, [repeat, request, busy, error]);

  const backgroundConnect =
    request?.notify_only &&
    request.action.kind === "connect_saved" &&
    request.action.by.kind === "id" &&
    (connection?.protocol === "ssh" || connection?.protocol === "rdp");

  useEffect(() => {
    if (
      !request?.notify_only ||
      !connection ||
      !databaseAvailable ||
      busy ||
      error ||
      (request.action.kind !== "connect_saved" &&
        request.action.kind !== "edit_saved_connection") ||
      request.action.by.kind !== "id"
    )
      return;
    const run = () => {
      if (
        backgroundConnect ||
        (document.hasFocus() && document.visibilityState === "visible")
      )
        void respond(true, "permitted");
    };
    run();
    window.addEventListener("focus", run);
    return () => window.removeEventListener("focus", run);
  }, [request, connection, databaseAvailable, busy, error, backgroundConnect]);

  const lastChannelRequest = useRef<string | null>(null);
  useEffect(() => {
    if (
      request?.action.kind === "channel" &&
      request.notify_only &&
      !busy &&
      request.id !== lastChannelRequest.current
    ) {
      lastChannelRequest.current = request.id;
      void respond(true, "permitted");
    }
  }, [request, busy]);

  async function respond(
    approve: boolean,
    mode:
      | "manual"
      | "terminal"
      | "run"
      | "grant"
      | "repeat"
      | "permitted" = "manual",
    save?: "allow" | "deny",
  ) {
    const automatic = mode === "repeat";
    if (mode === "terminal" && (!ssh?.shellId || props.activeTabId !== ssh.id))
      return;
    const autoConnect = mode === "permitted" && backgroundConnect;
    const autoChannel =
      mode === "permitted" && request?.action.kind === "channel";
    if (
      !request ||
      responding.current ||
      (!automatic && !autoChannel && !autoConnect && !document.hasFocus())
    )
      return;
    if (
      automatic &&
      (!repeat || activeGrant.current !== repeat || repeat.until <= Date.now())
    )
      return;
    if (
      mode !== "manual" &&
      mode !== "permitted" &&
      (!ssh?.backendSessionId || request.action.kind !== "review_ssh_command")
    )
      return;
    const active = current.current;
    if (
      approve &&
      inventoryRequest &&
      (!databaseAvailable ||
        !active ||
        active.databaseScope !== presented?.databaseScope)
    )
      return;
    if (
      approve &&
      "by" in request.action &&
      (!active ||
        !connection ||
        active.databaseScope !== presented?.databaseScope ||
        resolveConnection(
          connectionMatches(active, request.action),
          selectedId,
        ) !== connection)
    )
      return;
    responding.current = true;
    revision.current++;
    setBusy(true);
    setError(null);
    try {
      const action = await invoke<WorkspaceAction | null>(
        "mcp_consume_workspace_request",
        {
          id: request.id,
          approve,
          ...(mode === "permitted" ? { automatic: true } : {}),
          ...(approve && inventoryRequest && active
            ? {
                inventory: workspaceInventory(
                  active,
                  inventoryRequest.tool,
                  inventoryRequest.offset,
                  inventoryRequest.query,
                ),
              }
            : {}),
        },
      );
      const latest = current.current;
      if (approve && action?.kind === "channel") {
        setPresented(null);
        let reply: Record<string, unknown> = channelFailure("tab_unavailable");
        if (
          latest &&
          action.kind === request.action.kind &&
          (autoChannel || document.hasFocus())
        ) {
          if (channelTab)
            setRecent({ tabId: channelTab, scope: latest.databaseScope });
          latest.notify?.("MCP · " + friendlyMcpName(action.tool));
          try {
            reply = action.tool.startsWith("automation_")
              ? await executeAutomationAction(
                  action,
                  presented?.databaseScope ?? null,
                  () => current.current,
                )
              : action.tool.startsWith("document_")
                ? await executeDocumentAction(
                    action,
                    presented?.databaseScope ?? null,
                    () => current.current,
                  )
                : action.tool.startsWith("vault_")
                  ? await executeVaultAction(
                      action,
                      presented?.databaseScope ?? null,
                      () => current.current,
                      autoChannel,
                    )
                  : await channels.execute(
                      request.clientScope ?? "stateless",
                      action,
                      presented?.databaseScope ?? null,
                      () => current.current,
                    );
          } catch {
            reply = channelFailure(
              action.tool.startsWith("send_")
                ? "delivery_unconfirmed"
                : "tab_unavailable",
            );
          }
        }
        const accepted = await invoke<boolean>("mcp_report_channel", {
          id: request.id,
          reply,
        });
        if (!accepted) throw new Error();
        if (save && remember) await remember(action.tool, false, save);
        return;
      }
      if (!latest) return;
      setPresented(null);
      if (action && save && remember) {
        void remember(
          policyName(action),
          action.kind === "approve_access" && action.prompt,
          save,
        ).catch(() => setError("Could not save this MCP permission."));
      }
      if (!approve) return;
      if (
        !action ||
        action.kind !== request.action.kind ||
        (!automatic && !autoConnect && !document.hasFocus())
      )
        throw new Error();
      if (action.kind === "open_databases") latest.openDatabases();
      else if (action.kind === "open_panel") latest.openPanel?.(action.panel);
      else if (
        action.kind === "approve_read" ||
        action.kind === "approve_access"
      )
        return;
      else if (
        connection &&
        latest.databaseScope === props.databaseScope &&
        resolveConnection(connectionMatches(latest, action), selectedId) ===
          connection
      ) {
        const assertCurrent = () => {
          const owner = current.current;
          if (
            !owner ||
            owner.databaseScope !== props.databaseScope ||
            resolveConnection(connectionMatches(owner, action), selectedId) !==
              connection
          )
            throw new Error("The approved connection is no longer available");
        };
        assertCurrent();
        if (mode === "permitted")
          latest.notify?.(
            action.kind === "edit_saved_connection"
              ? "MCP requested a saved connection edit."
              : "MCP requested a saved connection.",
          );
        if (action.kind === "edit_saved_connection") {
          latest.editConnection?.(connection, {
            name: action.name,
            favorite: action.favorite,
          });
        } else if (action.kind === "review_ssh_command") {
          if (
            request.action.kind !== "review_ssh_command" ||
            action.command !== request.action.command
          )
            throw new Error();
          if (mode !== "manual") {
            const backend = ssh?.backendSessionId;
            const scope = latest.databaseScope;
            if (!ssh || !backend || !scope) throw new Error();
            if (!(await reportSsh(request.id, "running"))) throw new Error();
            try {
              assertCurrent();
              const live =
                current.current && liveSsh(current.current, connection);
              if (
                !live ||
                live.id !== ssh.id ||
                live.backendSessionId !== backend ||
                (mode === "terminal" &&
                  (!ssh.shellId ||
                    live.shellId !== ssh.shellId ||
                    current.current?.activeTabId !== ssh.id)) ||
                (!automatic && !document.hasFocus()) ||
                (automatic &&
                  (!repeat ||
                    activeGrant.current !== repeat ||
                    repeat.until <= Date.now() ||
                    document.visibilityState !== "visible"))
              ) {
                throw new Error(
                  "The selected SSH session or approval changed.",
                );
              }
              if (automatic && repeat) {
                setGrant(
                  repeat.remaining > 1
                    ? { ...repeat, remaining: repeat.remaining - 1 }
                    : null,
                );
              }
              const target = {
                interactive: mode === "terminal",
                scope,
                tabId: ssh.id,
                backend,
                name: connection.name,
                command: action.command,
              };
              setRun({ ...target, status: "Running" });
              setRecent({ tabId: ssh.id, connectionId: connection.id, scope });
              latest.notify?.("MCP is running an approved SSH command.");
              if (mode === "terminal") {
                // One mailbox write, including Enter. Let the server echo it
                // through normal PTY output without synthesizing local echo.
                signalMcpLine(ssh.id, backend);
                await invoke("submit_reviewed_ssh_line", {
                  sessionId: backend,
                  expectedShellId: ssh.shellId,
                  command: action.command,
                });
                await reportSsh(request.id, "submitted");
                if (current.current?.databaseScope === scope)
                  setRun({ ...target, status: "Submitted" });
                return;
              }
              const preview = new Channel<number[]>();
              const decoder = new TextDecoder();
              let transcript = "";
              preview.onmessage = (chunk) => {
                if (current.current?.databaseScope !== scope) return;
                transcript += decoder.decode(new Uint8Array(chunk), {
                  stream: true,
                });
                setRun({ ...target, status: "Running", output: transcript });
              };
              let output: string;
              try {
                output = await invoke<string>("execute_command_with_preview", {
                  sessionId: backend,
                  command: action.command,
                  timeout: 120000,
                  channel: preview,
                });
              } finally {
                preview.onmessage = () => {};
              }
              await reportSsh(request.id, "completed");
              if (current.current?.databaseScope !== scope) return;
              const text = transcript + decoder.decode();
              setRun({
                ...target,
                status: "Completed",
                output:
                  (text && !output.startsWith(text) ? text : output).slice(
                    0,
                    8192,
                  ) || "No output",
              });
              if (
                mode === "grant" &&
                request.clientScope &&
                action.by.kind === "id" &&
                liveSsh(current.current, connection)?.backendSessionId ===
                  backend
              ) {
                setGrant({
                  scope,
                  client: request.clientScope,
                  connection,
                  tabId: ssh.id,
                  backend,
                  command: action.command,
                  until: Date.now() + 300000,
                  remaining: 5,
                });
              }
            } catch (reason) {
              await reportSsh(request.id, "failed");
              setGrant(null);
              if (current.current?.databaseScope === scope)
                setRun({
                  scope,
                  tabId: ssh.id,
                  name: connection.name,
                  command: action.command,
                  backend,
                  status: "Failed",
                  interactive: mode === "terminal",
                  output: String(reason).slice(0, 2048),
                });
            }
            return;
          }
          try {
            await navigator.clipboard.writeText(action.command);
            await reportSsh(request.id, "copied");
            latest.notify?.("MCP command draft copied to the clipboard.");
          } catch {
            if (current.current)
              setError("Could not copy the MCP command draft.");
            await reportSsh(request.id, "failed");
          }
        } else {
          setRecent({
            connectionId: connection.id,
            scope: latest.databaseScope,
          });
          const started = revision.current;
          const target = autoConnect
            ? { ...connection, focusOnConnect: false }
            : connection;
          void Promise.resolve(latest.connect(target, assertCurrent)).catch(
            () => {
              if (current.current && revision.current === started) {
                setError("The MCP connection could not be started.");
              }
            },
          );
        }
      } else throw new Error();
    } catch {
      if (current.current)
        setError("The MCP request expired or the workspace changed.");
    } finally {
      responding.current = false;
      if (current.current) setBusy(false);
    }
  }

  const visibleRun = run?.scope === props.databaseScope ? run : null;
  const recentTabs =
    recent && recent.scope === props.databaseScope
      ? props.sessions?.filter(
          (tab) => tab.connectionId === recent.connectionId,
        )
      : undefined;
  const markerId =
    targetId ??
    (visibleRun?.status === "Running"
      ? visibleRun.tabId
      : recent?.scope === props.databaseScope && recent?.tabId
        ? recent.tabId
        : recentTabs?.length === 1
          ? recentTabs[0].id
          : undefined);
  const marker =
    props.highlightTarget !== false ? (
      <McpTarget id={markerId} color={props.indicatorColor} />
    ) : null;
  // Avoid flashing a review (including its input text) for requests already
  // authorized to run in the background. Keep errors and manual reviews visible.
  const backgroundRequest =
    request?.notify_only &&
    (request.action.kind === "channel" ||
      (backgroundConnect && databaseAvailable));
  if ((!request || backgroundRequest) && !error && !visibleRun && !grant)
    return marker;
  const action = request?.action;
  const requiresConnection = action && "by" in action;
  const missingConnection = requiresConnection && !connection;
  const choices = matches.choices ?? [];
  const target = connection
    ? `${connection.name} (${connection.hostname})`
    : "";
  let description = "";
  let button = "";
  switch (action?.kind) {
    case "channel": {
      const session = props.sessions?.find((s) => s.id === channelTab);
      const { action: gesture, x, y, key, keys, linesBack } = action.arguments;
      description = [
        friendlyMcpName(action.tool),
        ...(action.tool.startsWith("automation_")
          ? [
              action.arguments.family,
              action.arguments.name,
              action.arguments.itemId,
              action.arguments.query,
              action.arguments.language,
              action.tool === "automation_delete" && "Permanent deletion",
            ]
          : action.tool.startsWith("document_")
            ? [
                action.arguments.name,
                action.arguments.documentId,
                action.arguments.blockId,
                action.arguments.query,
                action.arguments.format,
                action.arguments.folderId === null
                  ? "Root folder"
                  : action.arguments.folderId,
                action.tool === "document_delete" &&
                  "Permanent deletion including all private blocks",
                action.tool === "document_read" &&
                  "Share saved text with the client",
              ]
            : action.tool.startsWith("vault_")
              ? [
                  action.arguments.name,
                  action.arguments.credentialId,
                  action.arguments.origin,
                  action.tool === "vault_fill_password" &&
                    "Disclose the stored password to this website in the selected tab. No form submission.",
                  action.arguments.query,
                  action.arguments.tags?.join(", "),
                  action.arguments.username &&
                    "Set username to " + action.arguments.username,
                  action.arguments.domain &&
                    "Set domain to " + action.arguments.domain,
                  action.tool === "vault_rotate_password" &&
                    "Replaces the stored password only. The remote account will not change.",
                  action.tool === "vault_delete_entry" && "Permanent deletion",
                ]
              : [session?.name ?? "Unavailable tab"]),
        action.tool === "ssh_run" &&
          "Submit with Enter and share the terminal screen",
        action.tool === "rdp_act_and_observe" &&
          "Send gestures and share the resulting screenshot",
        gesture && friendlyMcpName(gesture),
        x !== undefined ? `(${x}, ${y})` : null,
        key,
        keys?.join(" + "),
        linesBack ? `${linesBack} lines back` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      button = "Allow once";
      break;
    }
    case "approve_access":
      description = action.prompt
        ? `MCP requests the prompt template “${friendlyMcpName(action.name)}”.`
        : `MCP requests permission to use ${friendlyMcpName(action.name)}.`;
      button = "Allow once";
      break;
    case "connect_saved":
      description = `MCP requests connecting to ${target}.`;
      button = "Connect to saved server";
      break;
    case "review_ssh_command":
      description = request?.notify_only
        ? `SSH draft for ${target}. Nothing has run. The client requested human review.`
        : `MCP requests reviewing an SSH command for ${target}.`;
      button = "Copy command draft";
      break;
    case "edit_saved_connection": {
      const changes = [
        action.name === undefined ? null : `rename to “${action.name}”`,
        action.favorite === undefined
          ? null
          : action.favorite
            ? "add to favorites"
            : "remove from favorites",
      ]
        .filter(Boolean)
        .join(" and ");
      description = `MCP requests editing ${target}: ${changes}.`;
      button = "Apply connection edit";
      break;
    }
    case "open_databases":
      description =
        "MCP requests opening Databases. You choose which collection to open.";
      button = "Open Databases";
      break;
    case "open_panel":
      button = `Open ${panelNames[action.panel]}`;
      description = `MCP requests opening ${panelNames[action.panel]}.`;
      break;
    case "approve_read":
      description =
        action.tool === "active_sessions"
          ? "MCP requests sharing active session IDs, connection names, protocols, and status."
          : action.tool === "saved_connections"
            ? action.query
              ? `MCP requests saved connections matching “${action.query}”. Only IDs, names, and protocols will be shared.`
              : "MCP requests sharing a page of saved connection IDs, names, and protocols from the active database."
            : action.tool === "mcp_diagnostics"
              ? "Share MCP capacity, review state and error counters once?"
              : action.tool === "mcp_effective_permissions"
                ? "Share enabled tools, prompts and their approval requirements once?"
                : action.tool === "server_status"
                  ? "MCP requests reading the server status once."
                  : "MCP requests reading the number of active RDP sessions once.";
      button = "Allow once";
      break;
  }
  return (
    <AutomationRequestToast label="MCP workspace request">
      {marker}
      {visibleRun && (
        <McpExecPreview
          run={visibleRun}
          flashColor={
            props.flashCommands === false
              ? undefined
              : (props.indicatorColor ?? "#fb923c")
          }
          close={() => setRun(null)}
        />
      )}
      {visibleRun && (
        <div className="grid gap-1">
          <strong>
            SSH · {visibleRun.name} · {visibleRun.status}
          </strong>
          {visibleRun.status === "Submitted" && (
            <span>Sent to the shell. Check the terminal for the result.</span>
          )}
          {props.revealTab &&
            props.activeTabId !== visibleRun.tabId &&
            props.sessions?.some(
              (tab) =>
                tab.id === visibleRun.tabId &&
                tab.backendSessionId === visibleRun.backend,
            ) && (
              <button
                type="button"
                className="sor-btn sor-btn-secondary"
                onClick={() => props.revealTab?.(visibleRun.tabId)}
              >
                Show command tab
              </button>
            )}
          {visibleRun.output &&
            (visibleRun.interactive ||
              props.activeTabId !== visibleRun.tabId) && (
              <pre
                dir="ltr"
                className="max-h-36 overflow-auto whitespace-pre-wrap break-all text-xs"
              >
                {visibleRun.output}
              </pre>
            )}
          {visibleRun.status !== "Running" && (
            <button
              className="sor-btn sor-btn-secondary"
              type="button"
              onClick={() => setRun(null)}
            >
              Close output
            </button>
          )}
        </div>
      )}
      {grant && (
        <div>
          <p>
            Approved repeats on {grant.connection.name} · {grant.remaining} left
          </p>
          <code className="block truncate">{grant.command}</code>
          <button
            type="button"
            className="sor-btn sor-btn-secondary"
            onClick={() => {
              activeGrant.current = null;
              setGrant(null);
            }}
          >
            Stop repeats
          </button>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
      {request && !backgroundRequest && (
        <>
          <span
            role="status"
            className="max-h-44 overflow-auto whitespace-pre-wrap break-all"
          >
            {missingConnection
              ? choices.length
                ? `Choose a saved server matching “${action.by.value}”.`
                : databaseAvailable
                  ? `No saved ${action.kind === "review_ssh_command" ? "SSH " : ""}servers match “${action.by.value}”.`
                  : "The active database changed or is unavailable for this MCP request."
              : inventoryRequest && !databaseAvailable
                ? "No current database is available for this MCP request."
                : description}
          </span>
          {choices.length > 0 && (
            <fieldset className="max-h-40 min-w-0 space-y-1 overflow-y-auto">
              <legend className="sr-only">Matching saved servers</legend>
              {choices.map((candidate) => (
                <label
                  key={candidate.id}
                  className="flex cursor-pointer items-start gap-2 rounded border border-[var(--color-border)] p-2"
                >
                  <input
                    type="radio"
                    name={`mcp-server-${request.id}`}
                    className="sor-settings-checkbox mt-1 shrink-0"
                    checked={selectedId === candidate.id}
                    disabled={busy}
                    onChange={() =>
                      setSelection({
                        requestId: request.id,
                        connectionId: candidate.id,
                      })
                    }
                  />
                  <span className="min-w-0 break-words">
                    <span className="block font-medium">{candidate.name}</span>
                    <span className="block text-xs text-[var(--color-textSecondary)]">
                      {candidate.hostname} · {candidate.protocol?.toUpperCase()}
                    </span>
                    <span className="block font-mono text-[10px] text-[var(--color-textMuted)]">
                      {candidate.id}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {action?.kind === "channel" && action.arguments.actions && (
            <pre
              dir="ltr"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2 text-xs"
            >
              {action.arguments.actions
                .map((input, i) =>
                  [
                    i + 1,
                    input.action,
                    input.x,
                    input.y,
                    input.keys?.join("+"),
                    input.text,
                  ]
                    .filter((x) => x !== undefined)
                    .join(" "),
                )
                .join("\n")}
            </pre>
          )}
          {action?.kind === "channel" && action.arguments.text && (
            <pre
              dir="ltr"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--color-input)] p-2 text-xs"
            >
              {action.arguments.text}
            </pre>
          )}
          {action?.kind === "review_ssh_command" && props.configureMcp && (
            <button
              type="button"
              className="sor-btn sor-btn-secondary"
              disabled={busy}
              onClick={() => props.configureMcp?.()}
            >
              Configure live SSH
            </button>
          )}
          {action?.kind === "review_ssh_command" && connection && (
            <code
              dir="ltr"
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--color-input)] p-2 text-xs"
            >
              {action.command}
            </code>
          )}
          {action?.kind === "review_ssh_command" &&
            connection &&
            (ssh ? (
              <>
                {ssh.shellId &&
                  (props.activeTabId === ssh.id ? (
                    <>
                      <p className="text-xs">
                        Check that {ssh.name} is at an empty shell prompt. This
                        sends the line and Enter to the visible terminal.
                      </p>
                      <button
                        type="button"
                        className="sor-btn sor-btn-primary"
                        disabled={busy}
                        onClick={() => void respond(true, "terminal")}
                      >
                        Run in terminal
                      </button>
                    </>
                  ) : (
                    props.revealTab && (
                      <button
                        type="button"
                        className="sor-btn sor-btn-secondary"
                        onClick={() => props.revealTab?.(ssh.id)}
                      >
                        Show SSH tab
                      </button>
                    )
                  ))}
                <p className="text-xs">
                  Run once and repeats use a separate SSH channel. The tab shows
                  a live transcript. The terminal’s working directory does not
                  carry over.
                </p>
                <button
                  type="button"
                  className="sor-btn sor-btn-primary"
                  disabled={busy}
                  onClick={() => void respond(true, "run")}
                >
                  Run once
                </button>
                {request.clientScope && action.by.kind === "id" && (
                  <button
                    type="button"
                    className="sor-btn sor-btn-secondary"
                    disabled={busy}
                    onClick={() => void respond(true, "grant")}
                  >
                    Run and allow 5 identical repeats for this client for 5
                    minutes
                  </button>
                )}
              </>
            ) : (
              <p className="text-xs">
                Open exactly one connected SSH tab for this saved server to run
                here.
              </p>
            ))}
          {remember && !request.notify_only && (
            <div className="space-y-1">
              <p className="text-xs text-[var(--color-textSecondary)]">
                Remember for all MCP clients · {policyName(request.action)}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="sor-btn sor-btn-secondary"
                  disabled={
                    busy ||
                    missingConnection ||
                    (inventoryRequest && !databaseAvailable)
                  }
                  onClick={() => void respond(true, "manual", "allow")}
                >
                  {action?.kind === "review_ssh_command"
                    ? "Copy and always allow drafts"
                    : "Always allow"}
                </button>
                <button
                  type="button"
                  className="sor-btn sor-btn-secondary"
                  disabled={busy}
                  onClick={() => void respond(false, "manual", "deny")}
                >
                  Always dismiss
                </button>
              </div>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              className="sor-btn sor-btn-primary"
              disabled={
                busy ||
                missingConnection ||
                (inventoryRequest && !databaseAvailable)
              }
              onClick={() => void respond(true)}
            >
              {button}
            </button>
            <button
              type="button"
              className="sor-btn sor-btn-secondary"
              disabled={busy}
              onClick={() => void respond(false)}
            >
              Dismiss
            </button>
          </div>
        </>
      )}
      {!request && error && (
        <button
          type="button"
          className="sor-btn sor-btn-secondary"
          onClick={() => setError(null)}
        >
          Dismiss
        </button>
      )}
    </AutomationRequestToast>
  );
}
