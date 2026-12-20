import {
  useCallback,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { flashMcpRow } from "../../../hooks/window/mcpInputFeedback";
import { createPortal } from "react-dom";
import type { ConnectionSession } from "../../../types/connection/connection";

// Only mounted terminal slots are registered. Command text stays in the
// request component and never enters persisted connection/session metadata.
const slots = new Map<string, { backend: string; node: HTMLDivElement }>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function McpOutputSlot({ session }: { session: ConnectionSession }) {
  const { id, backendSessionId } = session;
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      if (!backendSessionId) return;
      if (node) slots.set(id, { backend: backendSessionId, node });
      else if (slots.get(id)?.backend === backendSessionId) slots.delete(id);
      listeners.forEach((listener) => listener());
    },
    [id, backendSessionId],
  );
  return <div ref={attach} className="shrink-0 min-w-0 empty:hidden" />;
}

export interface McpRun {
  tabId: string;
  backend: string;
  interactive: boolean;
  scope: string;
  name: string;
  status: string;
  command: string;
  output?: string;
}

export function McpExecPreview({
  run,
  flashColor,
  close,
}: {
  run: McpRun;
  flashColor?: string;
  close: () => void;
}) {
  const slot = useSyncExternalStore(
    subscribe,
    () => slots.get(run.tabId),
    () => undefined,
  );
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const line = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (flashColor && line.current && run.status === "Running")
      flashMcpRow(line.current, flashColor);
  }, [flashColor, slot, run.status]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (node && follow.current) node.scrollTop = node.scrollHeight;
  }, [slot, run.output]);
  if (!slot || slot.backend !== run.backend || run.interactive) return null;
  return createPortal(
    <section
      aria-label="MCP command transcript"
      className="mx-3 mb-2 min-w-0 rounded border border-orange-400/60 bg-[var(--color-surface)] text-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1 text-[var(--color-textSecondary)]">
        <span>MCP · Separate SSH channel · {run.status}</span>
        {run.status !== "Running" && (
          <button
            type="button"
            className="sor-btn sor-btn-secondary"
            onClick={close}
          >
            Dismiss transcript
          </button>
        )}
      </div>
      <div
        ref={scroll}
        onScroll={(event) => {
          const node = event.currentTarget;
          follow.current =
            node.scrollHeight - node.clientHeight - node.scrollTop < 8;
        }}
        className="max-h-[25vh] overflow-auto px-3 pb-2 font-mono"
        dir="ltr"
      >
        <code
          ref={line}
          className="block whitespace-pre-wrap break-all text-orange-400"
        >
          {run.command}
        </code>
        {run.output && (
          <pre className="whitespace-pre-wrap break-all">{run.output}</pre>
        )}
      </div>
    </section>,
    slot.node,
  );
}
