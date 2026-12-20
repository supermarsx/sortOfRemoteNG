import { act, render, renderHook, screen } from "@testing-library/react";
import { expect, vi, it, afterEach } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { McpCursor, cursorPosition } from "../../src/components/rdp/McpCursor";
import {
  signalMcpPointer,
  signalMcpLine,
  useMcpLineFlash,
} from "../../src/hooks/window/mcpInputFeedback";
import { DEFAULT_AUTOMATION_ACTIVITY as defaults } from "../../src/types/settings/automationActivity";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function surface() {
  const host = document.createElement("div");
  const canvas = document.createElement("canvas");
  host.appendChild(canvas);
  canvas.width = 800;
  canvas.height = 400;
  canvas.style.objectFit = "contain";
  Object.defineProperties(canvas, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  canvas.getBoundingClientRect = () => new DOMRect(10, 20, 400, 300);
  return { canvas, host };
}
it("maps remote pixels through contain letterboxing, scroll and rotation", () => {
  const { canvas, host } = surface();
  document.body.appendChild(host);
  host.scrollLeft = 30;
  expect(cursorPosition(canvas, host, 0, 0)).toEqual({
    left: 40.25,
    top: 70.25,
  });
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      a = 0;
      b = 1;
      c = -1;
      d = 0;
    },
  );
  canvas.style.transform = "rotate(90deg)";
  expect(cursorPosition(canvas, host, 0, 0)).toEqual({
    left: 339.75,
    top: -29.75,
  });
  host.remove();
});
it("renders only the targeted cursor, updates gestures without text, and clears on expiry and disable", () => {
  vi.useFakeTimers();
  const { canvas } = surface();
  const ref = { current: canvas };
  const view = render(<McpCursor canvasRef={ref} rotation={0} />);
  act(() => signalMcpPointer(surface().canvas, { action: "move", x: 1, y: 2 }));
  expect(screen.queryByTestId("mcp-rdp-cursor")).toBeNull();
  act(() => signalMcpPointer(canvas, { action: "rightClick", x: 100, y: 200 }));
  expect(screen.getByText("MCP · Right click")).toBeInTheDocument();
  const cursor = screen.getByTestId("mcp-rdp-cursor");
  expect(cursor).toHaveClass("pointer-events-none");
  expect(cursor.firstElementChild).toHaveStyle({
    left: "60.25px",
    top: "170.25px",
  });
  act(() => signalMcpPointer(canvas, { action: "type" }));
  expect(cursor).toHaveTextContent("MCP · Typing");
  expect(cursor.firstElementChild).toHaveStyle({ left: "60.25px" });
  act(() => {
    vi.advanceTimersByTime(12000);
  });
  expect(screen.queryByTestId("mcp-rdp-cursor")).toBeNull();
  view.rerender(
    <McpCursor
      canvasRef={ref}
      rotation={0}
      activity={{ ...defaults, mcpCursor: false }}
    />,
  );
  act(() => signalMcpPointer(canvas, { action: "click", x: 1, y: 1 }));
  expect(screen.queryByTestId("mcp-rdp-cursor")).toBeNull();
});
it("anchors one flash to the intended shell row and disposes marker and decoration", () => {
  vi.useFakeTimers();
  const marker = { dispose: vi.fn() };
  const node = document.createElement("div");
  node.animate = vi.fn();
  const decoration = {
    dispose: vi.fn(),
    onRender: (fn: (node: HTMLElement) => void) => fn(node),
  };
  const registerDecoration = vi.fn(() => decoration);
  const terminal = {
    cols: 80,
    registerMarker: vi.fn(() => marker),
    registerDecoration,
  } as unknown as Terminal;
  const actor = { current: "live" };
  const term = { current: terminal };
  const view = renderHook(
    ({ enabled }) =>
      useMcpLineFlash("tab", actor, term, {
        ...defaults,
        mcpCommandFlash: enabled,
      }),
    { initialProps: { enabled: true } },
  );
  signalMcpLine("other", "live");
  signalMcpLine("tab", "old");
  expect(registerDecoration).not.toHaveBeenCalled();
  signalMcpLine("tab", "live");
  expect(registerDecoration).toHaveBeenCalledWith({
    marker,
    width: 80,
    layer: "top",
  });
  expect(node.animate).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1600);
  expect(marker.dispose).toHaveBeenCalledOnce();
  expect(decoration.dispose).toHaveBeenCalledOnce();
  view.rerender({ enabled: false });
  signalMcpLine("tab", "live");
  expect(registerDecoration).toHaveBeenCalledOnce();
});
