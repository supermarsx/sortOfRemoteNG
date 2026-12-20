import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { McpOutputSlot } from "../../src/components/ssh/webTerminal/McpExecPreview";
import SettingsContext, {
  defaultSettings,
} from "../../src/contexts/SettingsContext";
import { useLiveMcpTab } from "../../src/hooks/window/useLiveMcpTab";
import { WorkspaceMcpRequest } from "../../src/components/app/WorkspaceMcpRequest";
import type {
  Connection,
  ConnectionSession,
} from "../../src/types/connection/connection";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage = () => {};
  },
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const action = {
  kind: "connect_saved",
  by: { kind: "name", value: "Saved server" },
};
const connection = {
  id: "test",
  name: "Saved server",
  hostname: "example.test",
  protocol: "ssh",
} as Connection;

it("shows duplicate names with distinct endpoints and connects only to the selection", async () => {
  receive(action);
  const second = {
    ...connection,
    id: "second",
    hostname: "other.example.test",
  };
  const connect = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection, second]}
      connect={connect}
      openDatabases={vi.fn()}
    />,
  );
  const approve = await screen.findByRole("button", {
    name: "Connect to saved server",
  });
  expect(approve).toBeDisabled();
  expect(screen.getAllByRole("radio")).toHaveLength(2);
  fireEvent.click(screen.getByRole("radio", { name: /other\.example\.test/ }));
  expect(connect).not.toHaveBeenCalled();
  expect(approve).toBeEnabled();
  fireEvent.click(approve);
  await waitFor(() =>
    expect(connect).toHaveBeenCalledWith(second, expect.any(Function)),
  );
});

it("lists close matches for an inexact name without committing to a target", async () => {
  receive({
    kind: "connect_saved",
    by: { kind: "name", value: "produciton db" },
  });
  const connect = vi.fn();
  const first = { ...connection, name: "Prod DB 01" };
  const view = render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[first, { ...connection, id: "dev", name: "Dev DB" }]}
      connect={connect}
      openDatabases={vi.fn()}
    />,
  );
  const approve = await screen.findByRole("button", {
    name: "Connect to saved server",
  });
  expect(approve).toBeDisabled();
  expect(screen.getAllByRole("radio")).toHaveLength(1);
  fireEvent.click(screen.getByRole("radio", { name: /Prod DB 01/ }));
  expect(approve).toBeEnabled();
  view.rerender(
    <WorkspaceMcpRequest
      databaseScope="other"
      connections={[first]}
      connect={connect}
      openDatabases={vi.fn()}
    />,
  );
  expect(approve).toBeDisabled();
  expect(connect).not.toHaveBeenCalled();
});

function receive(next: unknown, notify_only = false) {
  vi.mocked(invoke).mockClear();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.mocked(invoke).mockImplementation(
    async (command) =>
      (command === "mcp_pending_workspace_request"
        ? { id: "request", action: next, notify_only }
        : next) as never,
  );
}

it.each(["Always allow", "Always dismiss"])(
  "remembers %s for the selected template only",
  async (choice) => {
    const name = "connect-to-server";
    receive({ kind: "approve_access", name, prompt: true });
    const updateSettings = vi.fn().mockResolvedValue(undefined);
    render(
      <SettingsContext.Provider
        value={{
          settings: {
            ...defaultSettings,
            mcpServer: {
              ...defaultSettings.mcpServer,
              prompts_requiring_approval: [name, "server-audit"],
            },
          },
          updateSettings,
          reloadSettings: vi.fn(),
        }}
      >
        <WorkspaceMcpRequest
          databaseScope={null}
          connections={[]}
          connect={vi.fn()}
          openDatabases={vi.fn()}
        />
      </SettingsContext.Provider>,
    );
    expect(
      await screen.findByRole("button", { name: "Allow once" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: choice }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        mcpServer: expect.objectContaining({
          prompts_requiring_approval: ["server-audit"],
          denied_prompts: choice === "Always allow" ? [] : [name],
        }),
      }),
    );
    expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
      id: "request",
      approve: choice === "Always allow",
    });
  },
);

it("auto-connects only the exact saved ID when permitted", async () => {
  receive(
    { kind: "connect_saved", by: { kind: "id", value: connection.id } },
    true,
  );
  vi.mocked(document.hasFocus).mockReturnValue(false);
  const connect = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      connect={connect}
      openDatabases={vi.fn()}
      notify={vi.fn()}
    />,
  );
  await waitFor(() => expect(connect).toHaveBeenCalledOnce());
  expect(connect).toHaveBeenCalledWith(
    { ...connection, focusOnConnect: false },
    expect.any(Function),
  );
  expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
    id: "request",
    approve: true,
    automatic: true,
  });
});

it("connects to the reviewed saved server only after the desktop action is consumed", async () => {
  receive(action);
  const connect = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      connect={connect}
      openDatabases={vi.fn()}
    />,
  );
  const approve = await screen.findByRole("button", {
    name: "Connect to saved server",
  });
  expect(screen.getByRole("status")).toHaveTextContent("example.test");
  expect(connect).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await waitFor(() => expect(connect).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
    id: "request",
    approve: true,
  });
  expect(connect).toHaveBeenCalledWith(connection, expect.any(Function));
});

it("shares only inventory metadata with a notification after a per-tool opt-in", async () => {
  receive({ kind: "approve_read", tool: "saved_connections" }, true);
  const notify = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[{ ...connection, password: "private" }]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
      notify={notify}
    />,
  );
  await waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
    id: "request",
    automatic: true,
    inventory: {
      connections: [{ id: "test", name: "Saved server", protocol: "ssh" }],
    },
  });
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
});

it("shares only saved connection IDs, names, and protocols after approval", async () => {
  receive({ kind: "approve_read", tool: "saved_connections", offset: 1 });
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[
        { ...connection, password: "private" },
        { ...connection, id: "folder", isGroup: true },
        { ...connection, id: "next", password: "private" },
      ]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />,
  );
  const approve = await screen.findByRole("button", { name: "Allow once" });
  expect(invoke).not.toHaveBeenCalledWith(
    "mcp_consume_workspace_request",
    expect.anything(),
  );
  fireEvent.click(approve);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
      id: "request",
      approve: true,
      inventory: {
        connections: [{ id: "next", name: "Saved server", protocol: "ssh" }],
      },
    }),
  );
});

it("requires a manual copy of a reviewed command for the saved SSH target", async () => {
  receive({
    kind: "review_ssh_command",
    by: { kind: "id", value: "test" },
    command: "uptime",
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal(
    "navigator",
    Object.create(navigator, {
      clipboard: { value: { writeText } },
    }),
  );
  const connect = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      connect={connect}
      openDatabases={vi.fn()}
    />,
  );
  const copy = await screen.findByRole("button", {
    name: "Copy command draft",
  });
  expect(screen.getByText("uptime")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("example.test");
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(copy);
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("uptime"));
  expect(connect).not.toHaveBeenCalled();
});

it("shows an unfocused SSH review and marks its tab without executing", async () => {
  const draft = {
    kind: "review_ssh_command",
    by: { kind: "id", value: "test" },
    command: "uptime",
  };
  receive(draft);
  vi.mocked(document.hasFocus).mockReturnValue(false);
  const notify = vi.fn();
  render(
    <>
      <div id="session-tab-ssh" />
      <div data-session-id="other" />
      <div data-session-id="ssh" />
      <WorkspaceMcpRequest
        databaseScope="db"
        connections={[connection]}
        notify={notify}
        sessions={[
          {
            id: "ssh",
            connectionId: "test",
            hostname: connection.hostname,
            name: "My server",
            protocol: "ssh",
            status: "connected",
            backendSessionId: "backend",
            startTime: new Date(),
          },
        ]}
        connect={vi.fn()}
        openDatabases={vi.fn()}
      />
    </>,
  );
  expect(await screen.findByText("uptime")).toBeVisible();
  expect(screen.getByTestId("mcp-tab-target").parentElement?.id).toBe(
    "session-tab-ssh",
  );
  const pane = screen.getByTestId("mcp-pane-target");
  expect(pane.parentElement?.dataset.sessionId).toBe("ssh");
  expect(pane).toHaveClass("pointer-events-none", "inset-0");
  expect(pane.style.boxShadow).toContain("inset 0 0 0 2px");
  expect(notify).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalledWith(
    "execute_command_with_preview",
    expect.anything(),
  );
});

const liveTab: ConnectionSession = {
  id: "ssh",
  connectionId: "test",
  hostname: connection.hostname,
  name: "My server",
  protocol: "ssh",
  status: "connected",
  backendSessionId: "backend",
  shellId: "original-shell",
  startTime: new Date(),
};

it("submits a reviewed line to the visible shell exactly once without an independent exec", async () => {
  const draft = {
    kind: "review_ssh_command",
    by: { kind: "id", value: "test" },
    command: "uptime",
  };
  receive(draft);
  const reveal = vi.fn();
  const view = (activeTabId: string) => (
    <WorkspaceMcpRequest
      activeTabId={activeTabId}
      revealTab={reveal}
      databaseScope="db"
      connections={[connection]}
      sessions={[liveTab]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />
  );
  const { rerender } = render(view("different"));
  fireEvent.click(await screen.findByRole("button", { name: "Show SSH tab" }));
  expect(reveal).toHaveBeenCalledWith("ssh");
  expect(invoke).not.toHaveBeenCalledWith(
    "submit_reviewed_ssh_line",
    expect.anything(),
  );
  rerender(view("ssh"));
  fireEvent.click(
    await screen.findByRole("button", { name: "Run in terminal" }),
  );
  expect(await screen.findByText(/Sent to the shell/)).toBeVisible();
  expect(
    vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "submit_reviewed_ssh_line"),
  ).toEqual([
    [
      "submit_reviewed_ssh_line",
      {
        sessionId: "backend",
        expectedShellId: "original-shell",
        command: "uptime",
      },
    ],
  ]);
  expect(invoke).not.toHaveBeenCalledWith(
    "execute_command_with_preview",
    expect.anything(),
  );
  expect(invoke).toHaveBeenCalledWith("mcp_report_ssh_review", {
    id: "request",
    status: "submitted",
  });
  expect(invoke).not.toHaveBeenCalledWith("mcp_report_ssh_review", {
    id: "request",
    status: "completed",
  });
});

it("streams a separate exec into the matching terminal pane before completion", async () => {
  const draft = {
    kind: "review_ssh_command",
    by: { kind: "id", value: "test" },
    command: "uptime",
  };
  receive(draft);
  let finish!: (value: string) => void;
  const result = new Promise<string>((resolve) => {
    finish = resolve;
  });
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "mcp_pending_workspace_request")
      return { id: "request", action: draft } as never;
    if (cmd === "mcp_consume_workspace_request") return draft as never;
    if (cmd === "execute_command_with_preview") {
      const { channel } = args as {
        channel: { onmessage: (bytes: number[]) => void };
      };
      const bytes = Array.from(new TextEncoder().encode("live ✓"));
      channel.onmessage(bytes.slice(0, -1));
      channel.onmessage(bytes.slice(-1));
      return (await result) as never;
    }
    return true as never;
  });
  render(
    <>
      <div data-testid="target">
        <McpOutputSlot session={liveTab} />
      </div>
      <div data-testid="other">
        <McpOutputSlot session={{ ...liveTab, id: "other" }} />
      </div>
      <WorkspaceMcpRequest
        databaseScope="db"
        connections={[connection]}
        sessions={[liveTab]}
        connect={vi.fn()}
        openDatabases={vi.fn()}
      />
    </>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Run once" }));
  await waitFor(() =>
    expect(screen.getByTestId("target")).toHaveTextContent("live ✓"),
  );
  expect(screen.getByTestId("target")).toHaveTextContent("uptime");
  expect(screen.getByTestId("other")).not.toHaveTextContent("uptime");
  finish("live ✓ done");
  await waitFor(() =>
    expect(screen.getByTestId("target")).toHaveTextContent("live ✓ done"),
  );
});

it("runs a reviewed SSH command only on the matching backend and keeps output local", async () => {
  const draft = {
    kind: "review_ssh_command",
    by: { kind: "id", value: "test" },
    command: "uptime",
  };
  receive(draft);
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === "mcp_pending_workspace_request")
      return { id: "request", action: draft, clientScope: "one" } as never;
    if (cmd === "mcp_consume_workspace_request") return draft as never;
    if (cmd === "execute_command_with_preview") return "local output" as never;
    return true as never;
  });
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      sessions={[
        {
          id: "ssh",
          connectionId: "test",
          hostname: connection.hostname,
          name: "My server",
          protocol: "ssh",
          status: "connected",
          backendSessionId: "backend",
          startTime: new Date(),
        },
      ]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Run once" }));
  expect(await screen.findByText("local output")).toBeVisible();
  expect(invoke).toHaveBeenCalledWith("execute_command_with_preview", {
    sessionId: "backend",
    command: "uptime",
    timeout: 120000,
    channel: expect.anything(),
  });
  expect(invoke).toHaveBeenCalledWith("mcp_report_ssh_review", {
    id: "request",
    status: "completed",
  });
  expect(JSON.stringify(vi.mocked(invoke).mock.calls)).not.toContain(
    "local output",
  );
});

it("repeats only for the same MCP client and exact approved command", async () => {
  const draft = {
    kind: "review_ssh_command",
    by: { kind: "id", value: "test" },
    command: "uptime",
  };
  receive(draft);
  let page = 0;
  let executions = 0;
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === "mcp_pending_workspace_request") {
      page++;
      return {
        id: "request" + page,
        action: draft,
        clientScope: page < 3 ? "first" : "another",
      } as never;
    }
    if (cmd === "mcp_consume_workspace_request") return draft as never;
    if (cmd === "execute_command_with_preview")
      return ("run " + ++executions) as never;
    return true as never;
  });
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      sessions={[
        {
          id: "ssh",
          connectionId: "test",
          hostname: connection.hostname,
          name: "My server",
          protocol: "ssh",
          status: "connected",
          backendSessionId: "backend",
          startTime: new Date(),
        },
      ]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: /Run and allow 5 identical/ }),
  );
  expect(await screen.findByText("run 2", {}, { timeout: 3000 })).toBeVisible();
  expect(
    await screen.findByRole("button", { name: "Run once" }, { timeout: 3000 }),
  ).toBeVisible();
  expect(executions).toBe(2);
  fireEvent.click(screen.getByRole("button", { name: "Stop repeats" }));
  expect(screen.queryByText("Stop repeats")).toBeNull();
}, 8000);

it("lists active sessions for connections in the current database", async () => {
  receive({ kind: "approve_read", tool: "active_sessions" });
  const session: ConnectionSession = {
    id: "session",
    connectionId: connection.id,
    name: connection.name,
    protocol: "ssh",
    status: "connected",
    hostname: "private.test",
    startTime: new Date(),
  };
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      sessions={[
        session,
        { ...session, id: "different-db", connectionId: "foreign" },
        { ...session, id: "closed", status: "disconnected" },
      ]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
      id: "request",
      approve: true,
      inventory: {
        sessions: [
          {
            id: "session",
            connectionId: "test",
            name: "Saved server",
            protocol: "ssh",
            status: "connected",
          },
        ],
      },
    }),
  );
});

it("filters MCP connection inventory by related words and close spellings before sharing", async () => {
  receive({
    kind: "approve_read",
    tool: "saved_connections",
    query: "production databsae",
  });
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[
        {
          ...connection,
          id: "prod-db",
          name: "Prod DB 01",
          description: "Private notes",
        },
        { ...connection, id: "dev-db", name: "Dev DB 01" },
        { ...connection, id: "prod-web", name: "Prod Web 01" },
      ]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />,
  );
  const approve = await screen.findByRole("button", { name: "Allow once" });
  expect(screen.getByRole("status")).toHaveTextContent("production databsae");
  expect(
    screen.getByRole("region", { name: "MCP workspace request" }),
  ).toHaveClass("fixed", "bottom-14", "right-4");
  fireEvent.click(approve);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
      id: "request",
      approve: true,
      inventory: {
        connections: [{ id: "prod-db", name: "Prod DB 01", protocol: "ssh" }],
      },
    }),
  );
});

it("applies only the reviewed saved-connection edit", async () => {
  receive({
    kind: "edit_saved_connection",
    by: { kind: "id", value: "test" },
    name: "Renamed",
    favorite: false,
  });
  const editConnection = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
      editConnection={editConnection}
    />,
  );
  const approve = await screen.findByRole("button", {
    name: "Apply connection edit",
  });
  expect(screen.getByRole("status")).toHaveTextContent("Renamed");
  expect(editConnection).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await waitFor(() =>
    expect(editConnection).toHaveBeenCalledWith(connection, {
      name: "Renamed",
      favorite: false,
    }),
  );
});

it("dismisses a read request without granting it", async () => {
  receive({ kind: "approve_read", tool: "server_status" });
  render(
    <WorkspaceMcpRequest
      databaseScope={null}
      connections={[]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
      id: "request",
      approve: false,
    }),
  );
});

it("requires a fresh request after the active collection changes", async () => {
  receive(action);
  const props = {
    connections: [connection],
    connect: vi.fn(),
    openDatabases: vi.fn(),
  };
  const view = render(
    <WorkspaceMcpRequest {...props} databaseScope="original" />,
  );
  const approve = await screen.findByRole("button", {
    name: "Connect to saved server",
  });
  expect(approve).toBeEnabled();
  view.rerender(<WorkspaceMcpRequest {...props} databaseScope="different" />);
  expect(approve).toBeDisabled();
  fireEvent.click(approve);
  expect(props.connect).not.toHaveBeenCalled();
});

it("alerts before opening an eligible panel without a confirmation click", async () => {
  receive({ kind: "open_panel", panel: "settings", notify_only: true });
  const notify = vi.fn();
  const openPanel = vi.fn(() => expect(notify).toHaveBeenCalledOnce());
  render(
    <WorkspaceMcpRequest
      databaseScope={null}
      connections={[]}
      connect={vi.fn()}
      openDatabases={vi.fn()}
      openPanel={openPanel}
      notify={notify}
    />,
  );
  await waitFor(() => expect(openPanel).toHaveBeenCalledWith("settings"));
  expect(notify).toHaveBeenCalledWith("MCP requested opening Settings.");
  expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
    id: "request",
    automatic: true,
  });
  expect(
    screen.queryByRole("button", { name: "Open Settings" }),
  ).not.toBeInTheDocument();
});

it("opens the database picker after approval while no collection is open", async () => {
  receive({ kind: "open_databases" });
  const openDatabases = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope={null}
      connections={[]}
      connect={vi.fn()}
      openDatabases={openDatabases}
    />,
  );
  expect(openDatabases).not.toHaveBeenCalled();
  fireEvent.click(
    await screen.findByRole("button", { name: "Open Databases" }),
  );
  await waitFor(() => expect(openDatabases).toHaveBeenCalledOnce());
});

it("opens only the local database picker on a notification-only request", async () => {
  receive({ kind: "open_databases", notify_only: true });
  const notify = vi.fn();
  const openDatabases = vi.fn(() => expect(notify).toHaveBeenCalledOnce());
  const connect = vi.fn();
  render(
    <WorkspaceMcpRequest
      databaseScope={null}
      connections={[]}
      connect={connect}
      openDatabases={openDatabases}
      notify={notify}
    />,
  );
  await waitFor(() => expect(openDatabases).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
    id: "request",
    automatic: true,
  });
  expect(connect).not.toHaveBeenCalled();
});

it("keeps polling for approvals while a previous connection is starting", async () => {
  receive(action);
  let pending: { id: string; action: unknown } = { id: "connect", action };
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "mcp_pending_workspace_request") return pending as never;
    pending = { id: "databases", action: { kind: "open_databases" } };
    return action as never;
  });
  const connect = vi.fn(() => new Promise<never>(() => {}));
  render(
    <WorkspaceMcpRequest
      databaseScope="db"
      connections={[connection]}
      connect={connect}
      openDatabases={vi.fn()}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect to saved server" }),
  );
  expect(
    await screen.findByRole(
      "button",
      { name: "Open Databases" },
      { timeout: 3000 },
    ),
  ).toBeEnabled();
  expect(connect).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "returns a channel receipt after the requested approval path (automatic %s)",
  async (automatic) => {
    const channel = {
      kind: "channel",
      tool: "open_session_channel",
      arguments: { sessionId: "tab" },
    };
    receive(channel, automatic);
    function Session() {
      useLiveMcpTab("tab", true, () => ({ identity: "actor", run: vi.fn() }));
      return (
        <WorkspaceMcpRequest
          databaseScope="db"
          activeTabId="tab"
          connections={[connection]}
          sessions={[
            {
              id: "tab",
              name: "server",
              protocol: "ssh",
              status: "connected",
            } as ConnectionSession,
          ]}
          connect={vi.fn()}
          openDatabases={vi.fn()}
          notify={vi.fn()}
        />
      );
    }
    render(<Session />);
    if (!automatic) {
      const button = await screen.findByRole("button", { name: "Allow once" });
      expect(invoke).not.toHaveBeenCalledWith(
        "mcp_report_channel",
        expect.anything(),
      );
      fireEvent.click(button);
    }
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("mcp_report_channel", {
        id: "request",
        reply: {
          status: "opened",
          channelId: expect.any(String),
          protocol: "ssh",
        },
      }),
    );
    expect(invoke).toHaveBeenCalledWith("mcp_consume_workspace_request", {
      id: "request",
      approve: true,
      ...(automatic ? { automatic: true } : {}),
    });
  },
);
