import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import OriginMcpRequest from "../../src/components/protocol/webBrowser/OriginMcpRequest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

const commands = vi.mocked(invoke);

beforeEach(() => {
  commands.mockReset();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => vi.restoreAllMocks());

describe("CEF requests from MCP", () => {
  it.each([
    ["dev_tools_status", "Share diagnostics once", "completed"],
    ["open_dev_tools", "Open DevTools", "failed"],
    ["open_dev_tools", "Dismiss", "dismissed"],
  ])("reports %s after %s", async (action, label, status) => {
    const data = {
      connectionHealth: "degraded" as const,
      documentLoaded: true,
      loadFailed: false,
      devToolsAvailable: true,
      lastOpenFailed: false,
    };
    const openDevTools = vi.fn(async () => false);
    commands.mockImplementation(async (command) =>
      command === "mcp_pending_cef_request"
        ? { id: "review", action }
        : command === "mcp_consume_cef_request"
          ? action
          : true,
    );
    render(
      <OriginMcpRequest
        scope="tab"
        canOpenHome={false}
        canReviewScript={false}
        assertOwner={vi.fn()}
        openHome={vi.fn()}
        reviewScript={vi.fn()}
        diagnostics={data}
        openDevTools={openDevTools}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: label }));
    await waitFor(() =>
      expect(commands).toHaveBeenCalledWith("mcp_report_cef_result", {
        id: "review",
        status,
        ...(status === "completed" ? { data } : {}),
      }),
    );
    expect(openDevTools).toHaveBeenCalledTimes(status === "failed" ? 1 : 0);
  });

  it("can open the local script library with a notification when enabled", async () => {
    commands.mockImplementation(async (command) =>
      command === "mcp_pending_cef_request"
        ? {
            id: "automatic-script",
            action: "review_saved_script",
            notify_only: true,
          }
        : "review_saved_script",
    );
    const notify = vi.fn();
    const reviewScript = vi.fn(() => expect(notify).toHaveBeenCalledOnce());
    const openHome = vi.fn();
    render(
      <OriginMcpRequest
        scope="one"
        canOpenHome
        canReviewScript
        assertOwner={vi.fn()}
        notify={notify}
        reviewScript={reviewScript}
        openHome={openHome}
      />,
    );
    await waitFor(() => expect(reviewScript).toHaveBeenCalledOnce());
    expect(commands).toHaveBeenCalledWith("mcp_consume_cef_request", {
      id: "automatic-script",
      automatic: true,
    });
    expect(openHome).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Review scripts" }),
    ).not.toBeInTheDocument();
  });

  it("opens only the local saved-script review after the user approves", async () => {
    commands.mockImplementation(async (command) =>
      command === "mcp_pending_cef_request"
        ? { id: "request-1", action: "review_saved_script" }
        : "review_saved_script",
    );
    const reviewScript = vi.fn();
    const openHome = vi.fn();
    render(
      <OriginMcpRequest
        scope="one"
        canOpenHome
        canReviewScript
        assertOwner={vi.fn()}
        openHome={openHome}
        reviewScript={reviewScript}
      />,
    );
    const review = await screen.findByRole("button", {
      name: "Review scripts",
    });
    expect(reviewScript).not.toHaveBeenCalled();
    fireEvent.click(review);
    await waitFor(() => expect(reviewScript).toHaveBeenCalledTimes(1));
    expect(commands).toHaveBeenCalledWith("mcp_consume_cef_request", {
      id: "request-1",
    });
    expect(openHome).not.toHaveBeenCalled();
  });

  it("discards an approval if the native tab changes while it is consumed", async () => {
    let complete: (action: string) => void = () => {};
    commands.mockImplementation((command) =>
      command === "mcp_pending_cef_request"
        ? Promise.resolve({ id: "request-2", action: "open_saved_home" })
        : new Promise<string>((resolve) => {
            complete = resolve;
          }),
    );
    const props = {
      canOpenHome: true,
      canReviewScript: true,
      assertOwner: vi.fn(),
      openHome: vi.fn(),
      reviewScript: vi.fn(),
    };
    const { rerender } = render(<OriginMcpRequest scope="one" {...props} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open saved homepage" }),
    );
    rerender(<OriginMcpRequest scope="two" {...props} />);
    complete("open_saved_home");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open saved homepage" }),
      ).toBeEnabled(),
    );
    expect(props.openHome).not.toHaveBeenCalled();
  });
});
