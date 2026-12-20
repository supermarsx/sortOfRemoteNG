import { webcrypto } from "node:crypto";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  SessionChannels,
  useLiveMcpTab,
  useMcpVirtualFocus,
  desktopEvents,
  terminalInput,
} from "../../src/hooks/window/useLiveMcpTab";
import type { ConnectionSession } from "../../src/types/connection/connection";

it("keeps a channel bound to one owner, database, tab and live actor", async () => {
  const run = vi.fn(async () => ({ status: "submitted" }));
  let identity = "first";
  const view = renderHook(() =>
    useLiveMcpTab("tab", true, () => ({ identity, run })),
  );
  const channels = new SessionChannels();
  const workspace = {
    activeTabId: "tab",
    databaseScope: "db",
    sessions: [
      { id: "tab", protocol: "ssh", status: "connected" } as ConnectionSession,
    ],
  };
  const open = await channels.execute(
    "client",
    {
      kind: "channel",
      tool: "open_session_channel",
      arguments: { sessionId: "tab" },
    },
    "db",
    () => workspace,
  );
  expect(open.status).toBe("opened");
  const input = {
    kind: "channel" as const,
    tool: "send_terminal_input",
    arguments: {
      channelId: open.channelId as string,
      text: "pwd",
      key: "Enter",
    },
  };
  const send = (owner = "client") =>
    channels.execute(owner, input, "db", () => workspace);
  expect((await send("other")).status).toBe("failed");
  workspace.activeTabId = "different";
  expect((await send()).status).toBe("submitted");
  workspace.activeTabId = "tab";
  workspace.databaseScope = "new";
  expect((await send()).status).toBe("failed");
  workspace.databaseScope = "db";
  expect((await send()).status).toBe("submitted");
  identity = "reconnected";
  expect((await send()).status).toBe("failed");
  expect(run).toHaveBeenCalledTimes(2);
  view.unmount();
});

it("uses shell keys and bounds RDP clicks to framebuffer pixels", () => {
  expect(terminalInput({ text: "pwd", key: "Enter" })).toBe("pwd\r");
  expect(
    desktopEvents({ action: "click", x: 800, y: 0 }, 800, 600),
  ).toBeUndefined();
  expect(desktopEvents({ action: "click", x: 799, y: 599 }, 800, 600)).toEqual([
    { type: "MouseMove", x: 799, y: 599 },
    { type: "MouseButton", button: 0, pressed: true, x: 799, y: 599 },
    { type: "MouseButton", button: 0, pressed: false, x: 799, y: 599 },
  ]);
  const keys = desktopEvents(
    { action: "key", keys: ["ControlLeft", "KeyL"] },
    800,
    600,
  );
  expect(keys).toMatchObject([
    { pressed: true, scancode: 29 },
    { pressed: true, scancode: 38 },
    { pressed: false, scancode: 38 },
    { pressed: false, scancode: 29 },
  ]);
});

it("virtually focuses a background tab while hidden and releases it on close", async () => {
  const hidden = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  const revealTab = vi.fn();
  const channels = new SessionChannels();
  const workspace = {
    activeTabId: "user",
    revealTab,
    databaseScope: "db",
    sessions: [
      {
        id: "background",
        protocol: "ssh",
        status: "connected",
      } as ConnectionSession,
    ],
  };
  const view = renderHook(() => {
    const focused = useMcpVirtualFocus("background");
    useLiveMcpTab("background", true, () => ({
      identity: "actor",
      run: async () => ({ status: "terminal", text: "ok" }),
    }));
    return focused;
  });
  try {
    let channelId = "";
    await act(async () => {
      const reply = await channels.execute(
        "client",
        {
          kind: "channel",
          tool: "open_session_channel",
          arguments: { sessionId: "background" },
        },
        "db",
        () => workspace,
      );
      channelId = reply.channelId as string;
    });
    expect(view.result.current).toBe(true);
    expect(
      await channels.execute(
        "client",
        {
          kind: "channel",
          tool: "read_terminal_screen",
          arguments: { channelId },
        },
        "db",
        () => workspace,
      ),
    ).toEqual({ status: "terminal", text: "ok" });
    expect(revealTab).not.toHaveBeenCalled();
    await act(async () => {
      await channels.execute(
        "client",
        {
          kind: "channel",
          tool: "close_session_channel",
          arguments: { channelId },
        },
        "db",
        () => workspace,
      );
    });
    expect(view.result.current).toBe(false);
  } finally {
    view.unmount();
    channels.clear();
    hidden.mockRestore();
  }
});

it("waits for the active viewer to attach and releases virtual focus after idle expiry", async () => {
  vi.useFakeTimers();
  const channels = new SessionChannels();
  const session = {
    id: "late",
    protocol: "ssh",
    status: "connected",
  } as ConnectionSession;
  const workspace = () => ({
    databaseScope: "db",
    sessions: [session],
    activeTabId: "late",
  });
  let ready = false;
  const view = renderHook(() => {
    useLiveMcpTab("late", true, () =>
      ready
        ? { identity: "shell", run: async () => ({ status: "terminal" }) }
        : undefined,
    );
    return useMcpVirtualFocus("late");
  });
  const start = () =>
    channels.execute(
      "client",
      {
        kind: "channel",
        tool: "open_session_channel",
        arguments: { sessionId: "late" },
      },
      "db",
      workspace,
    );
  try {
    let pending!: ReturnType<typeof start>;
    act(() => {
      pending = start();
    });
    expect(view.result.current).toBe(true);
    ready = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect((await pending).status).toBe("opened");
    act(() => {
      vi.advanceTimersByTime(300000);
    });
    expect(view.result.current).toBe(false);
    ready = false;
    act(() => {
      pending = start();
    });
    channels.clear();
    ready = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect((await pending).status).toBe("failed");
    expect(view.result.current).toBe(false);
  } finally {
    view.unmount();
    channels.clear();
    vi.useRealTimers();
  }
});

it("submits a single SSH line, observes the same shell and frees the temporary channel", async () => {
  const channels = new SessionChannels();
  const run = vi.fn(async (tool: string) =>
    tool === "send_terminal_input"
      ? { status: "submitted" }
      : { status: "terminal", text: "result" },
  );
  const view = renderHook(() =>
    useLiveMcpTab("fast", true, () => ({ identity: "actor", run })),
  );
  const workspace = () => ({
    databaseScope: "db",
    sessions: [
      { id: "fast", protocol: "ssh", status: "connected" } as ConnectionSession,
    ],
  });
  try {
    const reply = await channels.execute(
      "client",
      {
        kind: "channel",
        tool: "ssh_run",
        arguments: { sessionId: "fast", text: "pwd", settleMs: 100 },
      },
      "db",
      workspace,
    );
    expect(reply).toEqual({ status: "terminal", text: "result" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenNthCalledWith(
      1,
      "send_terminal_input",
      expect.objectContaining({ key: "Enter", text: "pwd" }),
    );
    const id = (
      run.mock.calls[0] as unknown as [string, { channelId: string }]
    )[1].channelId;
    expect(
      channels.target("client", {
        kind: "channel",
        tool: "read_terminal_screen",
        arguments: { channelId: id },
      }),
    ).toBeUndefined();
  } finally {
    view.unmount();
    channels.clear();
  }
});

it("returns only changed terminal rows and resets stale snapshot tokens", async () => {
  vi.stubGlobal("crypto", webcrypto);
  let text = "first\nsecond";
  const view = renderHook(() =>
    useLiveMcpTab("delta", true, () => ({
      identity: "actor",
      run: async () => ({ status: "terminal", text }),
    })),
  );
  const channels = new SessionChannels();
  const workspace = {
    activeTabId: "delta",
    databaseScope: "db",
    sessions: [
      {
        id: "delta",
        protocol: "ssh",
        status: "connected",
      } as ConnectionSession,
    ],
  };
  const call = (tool: string, args: Record<string, unknown>) =>
    channels.execute(
      "owner",
      { kind: "channel", tool, arguments: args },
      "db",
      () => workspace,
    );
  try {
    const { channelId } = await call("open_session_channel", {
      sessionId: "delta",
    });
    const read = (since?: unknown) =>
      call("read_terminal_screen", { channelId, incremental: true, since });
    const first = await read();
    expect(first).toMatchObject({
      text,
      replaceFrom: 0,
      token: expect.any(String),
    });
    expect(await read(first.token)).toEqual({
      status: "unchanged",
      token: first.token,
    });
    text = "first\nthird";
    expect(await read(first.token)).toMatchObject({
      text: "third",
      replaceFrom: 1,
    });
    expect(await read(first.token)).toMatchObject({ text, replaceFrom: 0 });
    await call("close_session_channel", { channelId });
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});
