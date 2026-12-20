import React, { useLayoutEffect, useRef, useState } from "react";
import type { RdpCue } from "../../hooks/window/mcpInputFeedback";
import {
  AUTOMATION_INDICATOR_COLORS,
  DEFAULT_AUTOMATION_ACTIVITY,
  type AutomationActivitySettings,
} from "../../types/settings/automationActivity";

export function cursorPosition(
  canvas: HTMLCanvasElement,
  viewport: HTMLElement,
  x: number,
  y: number,
) {
  const rect = canvas.getBoundingClientRect();
  const host = viewport.getBoundingClientRect();
  const style = getComputedStyle(canvas);
  const sx = canvas.clientWidth / canvas.width,
    sy = canvas.clientHeight / canvas.height;
  const fit = style.objectFit === "contain";
  const dx = (x + 0.5 - canvas.width / 2) * (fit ? Math.min(sx, sy) : sx);
  const dy = (y + 0.5 - canvas.height / 2) * (fit ? Math.min(sx, sy) : sy);
  const matrix =
    style.transform && style.transform !== "none"
      ? new DOMMatrixReadOnly(style.transform)
      : null;
  return {
    left:
      rect.left +
      rect.width / 2 -
      host.left -
      viewport.clientLeft +
      viewport.scrollLeft +
      (matrix ? matrix.a * dx + matrix.c * dy : dx),
    top:
      rect.top +
      rect.height / 2 -
      host.top -
      viewport.clientTop +
      viewport.scrollTop +
      (matrix ? matrix.b * dx + matrix.d * dy : dy),
  };
}
const labels: Record<string, string> = {
  click: "Click",
  rightClick: "Right click",
  doubleClick: "Double click",
  scrollUp: "Scroll up",
  scrollDown: "Scroll down",
  type: "Typing",
  key: "Key press",
};

export function McpCursor({
  canvasRef,
  activity = DEFAULT_AUTOMATION_ACTIVITY,
  rotation,
}: {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  activity?: AutomationActivitySettings;
  rotation: number;
}) {
  const [cue, setCue] = useState<RdpCue>();
  const pointer = useRef<HTMLDivElement>(null);
  const color = AUTOMATION_INDICATOR_COLORS[activity.indicatorColor];
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !activity.mcpCursor) return;
    let timer: ReturnType<typeof setTimeout>;
    const receive = (event: Event) => {
      const next = (event as CustomEvent<RdpCue>).detail;
      setCue((previous) => ({
        ...next,
        x: next.x ?? previous?.x,
        y: next.y ?? previous?.y,
      }));
      clearTimeout(timer);
      timer = setTimeout(
        () => setCue(undefined),
        activity.visibleSeconds * 1000,
      );
    };
    canvas.addEventListener("mcp-pointer", receive);
    return () => {
      canvas.removeEventListener("mcp-pointer", receive);
      clearTimeout(timer);
      setCue(undefined);
    };
  }, [canvasRef, activity.mcpCursor, activity.visibleSeconds]);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const node = pointer.current;
    const host = canvas?.parentElement;
    if (
      !node ||
      !canvas ||
      !host ||
      cue?.x === undefined ||
      cue.y === undefined
    )
      return;
    const { x, y } = cue;
    const update = () => {
      const { left, top } = cursorPosition(canvas, host, x, y);
      // Keep the clipped layer over the viewport when the desktop scrolls.
      if (node.parentElement)
        node.parentElement.style.transform =
          "translate(" + host.scrollLeft + "px," + host.scrollTop + "px)";
      node.style.left = left - host.scrollLeft + "px";
      node.style.top = top - host.scrollTop + "px";
      node.style.visibility =
        canvas.clientWidth &&
        canvas.clientHeight &&
        x < canvas.width &&
        y < canvas.height
          ? "visible"
          : "hidden";
      node.style.setProperty(
        "--label-x",
        left - host.scrollLeft > host.clientWidth - 140
          ? "calc(-100% - 8px)"
          : "13px",
      );
      node.style.setProperty(
        "--label-y",
        top - host.scrollTop > host.clientHeight - 50 ? "-28px" : "16px",
      );
    };
    update();
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(canvas);
    observer?.observe(host);
    canvas.addEventListener("transitionend", update);
    host.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      canvas.removeEventListener("transitionend", update);
      host.removeEventListener("scroll", update);
    };
  }, [canvasRef, cue, rotation]);
  useLayoutEffect(() => {
    if (
      !cue?.action.toLowerCase().includes("click") ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    )
      return;
    pointer.current?.querySelector("i")?.animate?.(
      [
        { transform: "scale(.35)", opacity: 1 },
        { transform: "scale(1.7)", opacity: 0 },
      ],
      { duration: 480, iterations: cue.action === "doubleClick" ? 2 : 1 },
    );
  }, [cue]);
  if (!cue || !activity.mcpCursor) return null;
  const label = (
    <span
      className="absolute whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold leading-4 text-black shadow-md"
      style={{
        background: color,
        left: "var(--label-x, 12px)",
        top: "var(--label-y, 12px)",
      }}
    >
      MCP{labels[cue.action] ? " · " + labels[cue.action] : ""}
    </span>
  );
  return (
    <div
      aria-hidden="true"
      data-testid="mcp-rdp-cursor"
      className="pointer-events-none absolute inset-0 z-30 overflow-clip select-none"
    >
      {cue.x === undefined ? (
        label
      ) : (
        <div className="absolute" ref={pointer}>
          <i
            className="absolute -left-3 -top-3 size-6 rounded-full border-2 opacity-0"
            style={{ borderColor: color }}
          />
          <svg
            className="absolute -left-px -top-px drop-shadow-md"
            width="21"
            height="25"
            viewBox="0 0 21 25"
          >
            <path
              d="M1 1L19 13L11.5 14.5L16 22L12 24L7.5 16L2 21Z"
              stroke="#18181b"
              strokeWidth="1.5"
              strokeLinejoin="round"
              fill={color}
            />
          </svg>
          {label}
        </div>
      )}
    </div>
  );
}
