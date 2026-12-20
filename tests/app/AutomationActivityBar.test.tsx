import { announceMcpAction } from "../../src/hooks/app/useAutomationActivity";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { listen } from "@tauri-apps/api/event";
import { AppBottomBars } from "../../src/components/app/AppBottomBars";
import { AutomationRequestToast } from "../../src/components/app/AutomationRequestToast";
import { DEFAULT_AUTOMATION_ACTIVITY } from "../../src/types/settings/automationActivity";
import type { DatabaseManager } from "../../src/utils/connection/databaseManager";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("../../src/components/app/ErrorLogBar", () => ({
  ErrorLogBar: () => null,
}));
vi.mock("../../src/components/app/SafeModeBanner", () => ({
  SafeModeBanner: () => null,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const props = {
  showStatusBar: true,
  showErrorLog: false,
  onToggleErrorLog: () => {},
  connections: [],
  sessions: [],
  isInitialized: true,
  databaseManager: {
    getCurrentDatabase: () => null,
  } as unknown as DatabaseManager,
};

function emit(payload: string) {
  const handler = vi.mocked(listen).mock.calls[0][1];
  act(() => handler({ event: "automation-activity", id: 1, payload }));
}

it("shows the MCP outline and status indicator and coalesces native toasts", async () => {
  vi.useFakeTimers();
  const unsubscribe = vi.fn();
  const nativeToast = vi.fn(function () {});
  vi.stubGlobal(
    "Notification",
    Object.assign(nativeToast, { permission: "granted" }),
  );
  vi.mocked(listen).mockResolvedValue(unsubscribe);
  const view = render(
    <AppBottomBars
      {...props}
      automationActivity={{
        ...DEFAULT_AUTOMATION_ACTIVITY,
        mcpAlerts: "start",
      }}
    />,
  );
  const outline = screen.getByTestId("mcp-activity-outline");

  expect(outline.parentElement).toBe(document.body);
  expect(outline.style.boxShadow).toContain("inset 0 0 0 2px");
  expect(Number(outline.style.zIndex)).toBeGreaterThan(1200);
  emit("api");
  expect(outline).toHaveAttribute("data-active", "false");
  emit("mcp");
  expect(outline).toHaveStyle({
    borderColor: "#fb923c",
  });
  expect(outline).toHaveAttribute("data-active", "false");
  act(() => vi.advanceTimersByTime(120));
  expect(outline).toHaveClass("transition-opacity", "opacity-100");
  expect(screen.getByRole("status")).toHaveTextContent("MCP active");
  act(() => vi.advanceTimersByTime(4_000));
  emit("mcp");
  expect(nativeToast).toHaveBeenCalledTimes(2);
  act(() => vi.advanceTimersByTime(8_000));
  expect(screen.getByText("MCP active")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(4_000));
  expect(screen.queryByText("MCP active")).not.toBeInTheDocument();
  expect(outline).toHaveClass("opacity-100");
  act(() => vi.advanceTimersByTime(125));
  emit("mcp");
  act(() => vi.advanceTimersByTime(250));
  expect(outline).toHaveClass("opacity-100");
  act(() => vi.advanceTimersByTime(12_000));
  act(() => vi.advanceTimersByTime(250));
  expect(outline).toHaveClass("opacity-0");
  view.unmount();
  await Promise.resolve();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("respects independent outline, status and toast settings", () => {
  vi.useFakeTimers();
  const nativeToast = vi.fn(function () {});
  vi.stubGlobal(
    "Notification",
    Object.assign(nativeToast, { permission: "granted" }),
  );
  vi.mocked(listen).mockResolvedValue(vi.fn());
  render(
    <AppBottomBars
      {...props}
      automationActivity={{
        ...DEFAULT_AUTOMATION_ACTIVITY,
        mcpOutline: false,
        mcpToast: "off",
        visibleSeconds: 5,
      }}
    />,
  );
  emit("mcp");
  expect(screen.getByText("MCP active")).toBeInTheDocument();
  expect(screen.queryByTestId("mcp-activity-outline")).not.toBeInTheDocument();
  expect(nativeToast).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(5_000));
  expect(screen.queryByText("MCP active")).not.toBeInTheDocument();
});

it("stacks workspace and CEF requests in the same bottom-right corner", () => {
  vi.mocked(listen).mockResolvedValue(vi.fn());
  const view = render(<AppBottomBars {...props} />);
  view.rerender(
    <>
      <AppBottomBars {...props} />
      <AutomationRequestToast label="MCP workspace request">
        Workspace
      </AutomationRequestToast>
      <AutomationRequestToast label="MCP browser request">
        CEF
      </AutomationRequestToast>
    </>,
  );
  const workspace = screen.getByRole("region", {
    name: "MCP workspace request",
  });
  const browser = screen.getByRole("region", { name: "MCP browser request" });
  expect(workspace.parentElement).toBe(browser.parentElement);
  expect(workspace.parentElement).toHaveClass(
    "bottom-14",
    "right-4",
    "flex-col-reverse",
  );
});

it("replaces routine MCP alerts with the latest safe action and opens settings", () => {
  vi.useFakeTimers();
  vi.mocked(listen).mockResolvedValue(vi.fn());
  const configureMcp = vi.fn();
  const toast = vi.fn();
  const settings = { ...DEFAULT_AUTOMATION_ACTIVITY, mcpToast: "app" as const };
  render(
    <AppBottomBars
      {...props}
      configureMcp={configureMcp}
      automationActivity={settings}
    />,
  );
  act(() => announceMcpAction(settings, "MCP · Read terminal screen", toast));
  expect(screen.getByRole("status")).toHaveTextContent("Read terminal screen");
  emit("mcp");
  act(() => announceMcpAction(settings, "MCP · Send terminal input", toast));
  expect(screen.queryByText("Read terminal screen")).toBeNull();
  fireEvent.click(screen.getByText("Send terminal input"));
  expect(configureMcp).toHaveBeenCalledOnce();
  expect(toast).not.toHaveBeenCalled();
  act(() => announceMcpAction(settings, "Review required", toast, true));
  expect(toast).toHaveBeenCalledOnce();
  act(() => {
    vi.advanceTimersByTime(12000);
  });
  expect(screen.queryByText("Review required")).toBeNull();
});
