import type { Terminal } from "@xterm/xterm";
import { useLayoutEffect, type RefObject } from "react";
import {
  AUTOMATION_INDICATOR_COLORS,
  DEFAULT_AUTOMATION_ACTIVITY,
} from "../../types/settings/automationActivity";

export function flashMcpRow(node: HTMLElement, color: string) {
  const reduced = window.matchMedia?.(
    "(prefers-reduced-motion: reduce)",
  )?.matches;
  const bright = {
    backgroundColor: color + "42",
    boxShadow: "inset 3px 0 " + color,
  };
  const clear = {
    backgroundColor: color + "00",
    boxShadow: "inset 3px 0 " + color + "00",
  };
  node.animate?.(
    reduced ? [bright, bright] : [bright, { ...bright, offset: 0.32 }, clear],
    { duration: 1400, easing: "ease-out" },
  );
}

// Only the tab and actor identity cross the UI boundary. No command content.
const terminals = new Map<string, (actor: string) => void>();
export function signalMcpLine(id: string, actor: string) {
  try {
    terminals.get(id)?.(actor);
  } catch {
    /* Feedback must never block input. */
  }
}
export function useMcpLineFlash(
  id: string,
  actor: RefObject<string | null | undefined>,
  term: RefObject<Terminal | null>,
  activity = DEFAULT_AUTOMATION_ACTIVITY,
) {
  const color = AUTOMATION_INDICATOR_COLORS[activity.indicatorColor];
  useLayoutEffect(() => {
    if (!activity.mcpCommandFlash) return;
    const pending = new Set<() => void>();
    const flash = (backend: string) => {
      const terminal = term.current;
      if (!terminal || backend !== actor.current) return;
      const marker = terminal.registerMarker?.(0);
      if (!marker) return;
      const decoration = terminal.registerDecoration({
        marker,
        width: terminal.cols,
        layer: "top",
      });
      if (!decoration) {
        marker.dispose();
        return;
      }
      let painted = false;
      decoration.onRender((node) => {
        if (painted) return;
        painted = true;
        node.style.pointerEvents = "none";
        flashMcpRow(node, color);
      });
      const dispose = () => {
        clearTimeout(timer);
        pending.delete(dispose);
        decoration.dispose();
        marker.dispose();
      };
      const timer = setTimeout(dispose, 1600);
      pending.add(dispose);
    };
    terminals.set(id, flash);
    return () => {
      if (terminals.get(id) === flash) terminals.delete(id);
      pending.forEach((dispose) => dispose());
    };
  }, [id, actor, term, color, activity.mcpCommandFlash]);
}

export type RdpCue = { action: string; x?: number; y?: number };
export function signalMcpPointer(canvas: HTMLCanvasElement, cue: RdpCue) {
  canvas.dispatchEvent(new CustomEvent("mcp-pointer", { detail: cue }));
}
