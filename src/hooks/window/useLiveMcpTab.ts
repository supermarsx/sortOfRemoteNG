import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ConnectionSession } from "../../types/connection/connection";
import { keyToScancode } from "../../utils/rdp/rdpKeyboard";

export type ChannelArgs = {
  settleMs?: number;
  actions?: Pick<ChannelArgs, "action" | "x" | "y" | "text" | "keys">[];
  family?: import("../../types/recording/automationLibrary").AutomationFamily;
  itemId?: string;
  expectedUpdatedAt?: string;
  language?: string;
  documentId?: string;
  blockId?: string;
  folderId?: string | null;
  format?: "markdown" | "mermaid" | "note";
  origin?: string;
  credentialId?: string;
  revision?: number;
  username?: string;
  domain?: string;
  tags?: string[];
  name?: string;
  length?: number;
  symbols?: boolean;
  offset?: number;
  query?: string;
  sessionId?: string;
  channelId?: string;
  linesBack?: number;
  incremental?: boolean;
  since?: string;
  region?: [number, number, number, number];
  maxWidth?: number;
  jpegQuality?: number;
  text?: string;
  key?: string;
  keys?: string[];
  action?: string;
  x?: number;
  y?: number;
};
export type ChannelAction = {
  kind: "channel";
  tool: string;
  arguments: ChannelArgs;
};
type Reply = { status: string; [key: string]: unknown };
type LiveTab = {
  identity: string;
  run: (tool: string, args: ChannelArgs) => Promise<Reply>;
};
type Provider = () => LiveTab | undefined;
const providers = new Map<string, { mount: symbol; get: Provider }>();

// A virtual focus lease keeps the renderer fed, without selecting a tab,
// changing keyboard focus, or giving it clipboard ownership.
const idleMs = 5 * 60 * 1000;
const leases = new Map<string, number>();
const listeners = new Set<() => void>();
let focusedIds: readonly string[] = [];
function publishFocus() {
  focusedIds = Array.from(leases.keys());
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useMcpFocusedTabs() {
  return useSyncExternalStore(
    subscribe,
    () => focusedIds,
    () => focusedIds,
  );
}
export function useMcpVirtualFocus(id: string) {
  return useSyncExternalStore(
    subscribe,
    () => leases.has(id),
    () => false,
  );
}
function retainTab(id: string) {
  const count = leases.get(id) ?? 0;
  leases.set(id, count + 1);
  if (!count) publishFocus();
  return () => {
    const remaining = (leases.get(id) ?? 1) - 1;
    if (remaining) leases.set(id, remaining);
    else {
      leases.delete(id);
      publishFocus();
    }
  };
}

// Keep a stable mount identity. A reconnect or replacement tab invalidates
// the channel even when a frontend session ID gets reused.
export function useLiveMcpTab(
  id: string,
  enabled: boolean,
  provider: Provider,
) {
  const latest = useRef(provider);
  useLayoutEffect(() => {
    latest.current = provider;
  });
  useLayoutEffect(() => {
    if (!enabled) return;
    const mount = Symbol();
    providers.set(id, { mount, get: () => latest.current() });
    return () => {
      if (providers.get(id)?.mount === mount) providers.delete(id);
    };
  }, [id, enabled]);
}

type Workspace = {
  sessions?: ConnectionSession[];
  databaseScope: string | null;
};
type Channel = {
  owner: string;
  scope: string;
  tab: string;
  mount: symbol;
  identity: string;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
  release: () => void;
  snapshot?: { token: string; rows: string[]; geometry: string };
};
export const channelFailure = (reason: string) => ({
  status: "failed",
  reason,
});
export class SessionChannels {
  private generation = 0;
  private channels = new Map<string, Channel>();
  private drop(id: string) {
    const channel = this.channels.get(id);
    if (!channel) return;
    this.channels.delete(id);
    clearTimeout(channel.timer);
    channel.release();
  }
  clear() {
    this.generation++;
    for (const id of this.channels.keys()) this.drop(id);
  }
  private renew(id: string) {
    return setTimeout(() => this.drop(id), idleMs);
  }
  private find(owner: string, id?: string) {
    const channel = id && this.channels.get(id);
    return channel && channel.owner === owner && channel.expires > Date.now()
      ? channel
      : undefined;
  }
  target(owner: string, action: ChannelAction) {
    return action.arguments.sessionId !== undefined
      ? action.arguments.sessionId
      : this.find(owner, action.arguments.channelId)?.tab;
  }
  async execute(
    owner: string,
    action: ChannelAction,
    scope: string | null,
    current: () => Workspace | null,
  ): Promise<Reply> {
    const { tool, arguments: args } = action;
    if (tool === "ssh_run" || tool === "rdp_act_and_observe") {
      const ssh = tool === "ssh_run";
      const fail = () => channelFailure("delivery_unconfirmed");
      const call = (tool: string, arguments_: ChannelArgs): Promise<Reply> =>
        this.execute(
          owner,
          { kind: "channel", tool, arguments: arguments_ },
          scope,
          current,
        );
      let channelId = args.channelId;
      if (args.sessionId) {
        const opened = await call("open_session_channel", {
          sessionId: args.sessionId,
        });
        if (opened.status !== "opened") return opened;
        channelId = opened.channelId as string;
      }
      if (!channelId) return channelFailure("channel_expired");
      let sent = false;
      try {
        const inputs = ssh
          ? [{ text: args.text, key: "Enter" }]
          : (args.actions ?? []);
        if (!inputs.length) return channelFailure("invalid_input");
        for (const input of inputs) {
          const result = await call(
            ssh ? "send_terminal_input" : "send_rdp_input",
            { ...input, channelId },
          );
          if (result.status !== "submitted") return sent ? fail() : result;
          sent = true;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, args.settleMs ?? 400),
        );
        const result = await call(
          ssh ? "read_terminal_screen" : "capture_rdp_screen",
          { channelId },
        );
        return result.status === "failed" ? fail() : result;
      } catch {
        return fail();
      } finally {
        if (args.sessionId) this.drop(channelId);
      }
    }
    const channel = this.find(owner, args.channelId);
    if (!owner || (!channel && tool !== "open_session_channel"))
      return channelFailure("channel_expired");
    if (tool === "close_session_channel") {
      this.drop(args.channelId!);
      return { status: "closed" };
    }
    const id = this.target(owner, action);
    const connected = () => {
      const active = current();
      const session = active?.sessions?.find((s) => s.id === id);
      return scope &&
        active?.databaseScope === scope &&
        session?.status === "connected" &&
        !session.layout?.isDetached &&
        (session.protocol === "ssh" || session.protocol === "rdp")
        ? session
        : undefined;
    };
    const session = connected();
    if (!id || !session || !scope || (channel && channel.scope !== scope))
      return channelFailure("tab_unavailable");
    if (!channel) {
      for (const [key, c] of this.channels) {
        if (
          c.expires <= Date.now() ||
          c.scope !== scope ||
          providers.get(c.tab)?.mount !== c.mount
        )
          this.drop(key);
      }
      if (this.channels.size >= 32) return channelFailure("tab_unavailable");
      const generation = this.generation;
      const release = retainTab(id);
      let opened = false;
      try {
        // A connected actor may still be mounting or finishing reattachment.
        // Retry only acquisition, never replay a submitted input.
        const deadline = Date.now() + 4000;
        do {
          const latest = connected();
          if (
            generation !== this.generation ||
            !latest ||
            latest.protocol !== session.protocol ||
            latest.connectionId !== session.connectionId ||
            latest.backendSessionId !== session.backendSessionId ||
            latest.shellId !== session.shellId
          )
            break;
          const provider = providers.get(id);
          let tab: LiveTab | undefined;
          try {
            tab = provider?.get();
          } catch {
            /* still attaching or locked */
          }
          if (provider && tab) {
            if (this.channels.size >= 32) break;
            const channelId = crypto.randomUUID();
            this.channels.set(channelId, {
              owner,
              scope,
              tab: id,
              mount: provider.mount,
              identity: tab.identity,
              expires: Date.now() + idleMs,
              timer: this.renew(channelId),
              release,
            });
            opened = true;
            return { status: "opened", channelId, protocol: session.protocol };
          }
          await new Promise((resolve) => setTimeout(resolve, 80));
        } while (Date.now() < deadline);
        return channelFailure("tab_unavailable");
      } finally {
        if (!opened) release();
      }
    }
    const provider = providers.get(id);
    let tab: LiveTab | undefined;
    try {
      tab = provider?.get();
    } catch {
      /* the actor is no longer available */
    }
    if (
      !provider ||
      !tab ||
      channel.mount !== provider.mount ||
      channel.identity !== tab.identity
    ) {
      this.drop(args.channelId!);
      return channelFailure("channel_expired");
    }
    clearTimeout(channel.timer);
    channel.timer = this.renew(args.channelId!);
    channel.expires = Date.now() + idleMs;
    const reply = await tab.run(tool, args);
    if (
      !crypto.subtle ||
      !(args.incremental || args.since) ||
      !(reply.status === "terminal" || reply.status === "frame")
    )
      return reply;
    // Keep only hashes, never a second history of private text or screenshots.
    const { text, data, ...details } = reply;
    const geometry = JSON.stringify(details);
    const terminal = reply.status === "terminal";
    const lines = terminal ? String(text).split("\n") : [String(data)];
    const rows = await Promise.all(
      lines.map(async (line) => {
        const bytes = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(line),
        );
        return String.fromCharCode(...new Uint8Array(bytes));
      }),
    );
    if (this.find(owner, args.channelId) !== channel || !connected())
      return channelFailure("channel_expired");
    const previous = channel.snapshot;
    let replaceFrom = 0;
    if (previous && previous.token === args.since) {
      while (
        replaceFrom < rows.length &&
        previous.rows[replaceFrom] === rows[replaceFrom]
      )
        replaceFrom++;
      if (
        replaceFrom === rows.length &&
        previous.rows.length === rows.length &&
        previous.geometry === geometry
      )
        return { status: "unchanged", token: previous.token };
      // Always include at least the last line when only dimensions/cursor changed.
      if (terminal) replaceFrom = Math.min(rows.length - 1, replaceFrom);
    }
    const token = crypto.randomUUID();
    channel.snapshot = { token, rows, geometry };
    return terminal
      ? {
          ...reply,
          token,
          replaceFrom,
          text: lines.slice(replaceFrom).join("\n"),
        }
      : { ...reply, token };
  }
}

const terminalKeys: Record<string, string> = {
  Enter: "\r",
  Tab: "\t",
  Escape: "\x1b",
  Backspace: "\x7f",
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowLeft: "\x1b[D",
  ArrowRight: "\x1b[C",
  "Ctrl+C": "\x03",
  "Ctrl+D": "\x04",
};
export function terminalInput(args: ChannelArgs) {
  return (args.text ?? "") + (args.key ? terminalKeys[args.key] : "");
}

export function desktopEvents(
  args: ChannelArgs,
  width: number,
  height: number,
) {
  const { action, x, y } = args;
  if (action === "type" && args.text) {
    return args.text.split("").flatMap((c) =>
      [true, false].map((pressed) => ({
        type: "Unicode",
        code: c.charCodeAt(0),
        pressed,
      })),
    );
  }
  if (action === "key" && args.keys?.length) {
    const keys = args.keys.map((code) =>
      keyToScancode(new KeyboardEvent("keydown", { code })),
    );
    if (keys.some((k) => !k)) return;
    return [
      ...keys.map((k) => ({ type: "KeyboardKey", ...k, pressed: true })),
      ...keys
        .reverse()
        .map((k) => ({ type: "KeyboardKey", ...k, pressed: false })),
    ];
  }
  if (
    x === undefined ||
    y === undefined ||
    x < 0 ||
    y < 0 ||
    x >= width ||
    y >= height
  )
    return;
  const move = { type: "MouseMove", x, y };
  if (action === "move") return [move];
  if (action === "scrollUp" || action === "scrollDown")
    return [
      move,
      {
        type: "Wheel",
        x,
        y,
        delta: action === "scrollUp" ? 120 : -120,
        horizontal: false,
      },
    ];
  if (action !== "click" && action !== "doubleClick" && action !== "rightClick")
    return;
  const click = [true, false].map((pressed) => ({
    type: "MouseButton",
    x,
    y,
    button: action === "rightClick" ? 2 : 0,
    pressed,
  }));
  return [move, ...click, ...(action === "doubleClick" ? click : [])];
}
