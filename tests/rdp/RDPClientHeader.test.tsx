import { act, render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import RDPClientHeader from "../../src/components/rdp/RDPClientHeader";
import { useTooltipSystem } from "../../src/hooks/window/useTooltipSystem";

const buildProps = () => {
  const handleSendKeys = vi.fn();

  return {
    props: {
      sessionId: "session-1",
      sessionName: "Server",
      sessionHostname: "server.local",
      connectionStatus: "connected",
      statusMessage: "",
      desktopSize: { width: 1920, height: 1080 },
      colorDepth: 32,
      perfLabel: "balanced",
      magnifierActive: false,
      magnifierZoom: 2,
      magnifierPipSize: 200,
      setMagnifierZoom: vi.fn(),
      setMagnifierPipSize: vi.fn(),
      isFullscreen: false,
      recState: { isRecording: false, isPaused: false, duration: 0 },
      getStatusColor: () => "text-green-400",
      getStatusIcon: () => null,
      setMagnifierActive: vi.fn(),
      onOpenInternals: vi.fn(),
      handleScreenshot: vi.fn(),
      handleScreenshotToClipboard: vi.fn(),
      handleStopRecording: vi.fn(),
      toggleFullscreen: vi.fn(),
      startRecording: vi.fn(),
      pauseRecording: vi.fn(),
      resumeRecording: vi.fn(),
      handleReconnect: vi.fn(),
      handleDisconnect: vi.fn(),
      handleCopyToClipboard: vi.fn(),
      handlePasteFromClipboard: vi.fn(),
      handleSendKeys,
      handleSignOut: vi.fn(),
      handleForceReboot: vi.fn(),
      connectionId: "c1",
      certFingerprint: "",
      connectionName: "My Server",
      onRenameConnection: vi.fn(),
      totpConfigs: [],
      onUpdateTotpConfigs: vi.fn(),
      onUpdateServerCertValidation: vi.fn(),
      rotation: 0 as const,
      setRotation: vi.fn(),
    },
    handleSendKeys,
  };
};

describe("RDPClientHeader", () => {
  it("shows the full reconnect message on hover and keyboard focus", async () => {
    const { props } = buildProps();
    const message =
      "Reconnecting (12)... No connection could be made because the target machine actively refused it. (os error 10061)";
    function Header({ statusMessage }: { statusMessage: string }) {
      useTooltipSystem();
      return (
        <RDPClientHeader
          {...props}
          connectionStatus="reconnecting"
          statusMessage={statusMessage}
        />
      );
    }

    const view = render(<Header statusMessage={message} />);
    const status = screen.getByText(message);
    fireEvent.mouseOver(status);
    expect(screen.getByRole("tooltip")).toHaveTextContent(message);
    fireEvent.mouseOut(status);
    act(() => status.focus());
    expect(status).toHaveFocus();
    expect(screen.getByRole("tooltip")).toHaveTextContent(message);

    const nextMessage = message.replace("(12)", "(13)");
    await act(async () => view.rerender(<Header statusMessage={nextMessage} />));
    expect(screen.getByRole("tooltip")).toHaveTextContent(nextMessage);
  });
  it("disables local TOTP editing when the vault adapter is unavailable", () => {
    const { props } = buildProps();
    const reason = "Vault TOTP is unavailable. Local codes are ignored.";
    render(<RDPClientHeader {...props} totpUnavailableReason={reason} />);
    const button = screen.getByRole("button", { name: "Credentials & 2FA" });
    expect(button).toBeDisabled();
    expect(button.parentElement).toHaveAttribute("data-tooltip", reason);
    fireEvent.click(button);
    expect(props.onUpdateTotpConfigs).not.toHaveBeenCalled();
  });
  it("opens diagnostics and settings in the same session's Internals tab", () => {
    const { props } = buildProps();
    render(<RDPClientHeader {...props} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Open RDP Internals tab" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Open RDP settings in Internals tab",
      }),
    );
    expect(props.onOpenInternals.mock.calls).toEqual([
      ["diagnostics"],
      ["settings"],
    ]);
  });
  it("opens and closes send-keys popover, and dispatches selected option", () => {
    const { props, handleSendKeys } = buildProps();
    render(<RDPClientHeader {...props} />);

    const sendKeysBtn = document.querySelector(
      '[data-tooltip="Send key combination"]',
    ) as HTMLElement;
    fireEvent.click(sendKeysBtn);
    expect(screen.getByTestId("rdp-send-keys-popover")).toBeInTheDocument();
    expect(screen.getByText("Send Key Sequence")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Ctrl + Alt + Del"));
    expect(handleSendKeys).toHaveBeenCalledWith("ctrl-alt-del");
    expect(
      screen.queryByTestId("rdp-send-keys-popover"),
    ).not.toBeInTheDocument();
  });

  it("opens host-info popover and closes on outside click", () => {
    const { props } = buildProps();
    const { container } = render(<RDPClientHeader {...props} />);

    // Find the host info button - it contains an Info icon and opens the host-info-popover
    const allButtons = screen.getAllByRole("button");
    const hostInfoBtn = allButtons.find((btn) => {
      // The button is adjacent to the popover with data-testid="rdp-host-info-popover"
      // For simplicity, find button with tooltip text about "Host info"
      return btn.getAttribute("data-tooltip")?.includes("Host info");
    });
    expect(hostInfoBtn).toBeDefined();
    fireEvent.click(hostInfoBtn!);
    expect(screen.getByTestId("rdp-host-info-popover")).toBeInTheDocument();
    expect(screen.getByText("Friendly Name")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(
      screen.queryByTestId("rdp-host-info-popover"),
    ).not.toBeInTheDocument();
  });
});

describe("RDP clipboard direction controls", () => {
  it.each([
    [true, false],
    [false, true],
    [false, false],
  ] as const)(
    "exposes receive=%s send=%s and honors each direction",
    (receive, send) => {
      const { props } = buildProps();
      render(
        <RDPClientHeader
          {...props}
          clipboardCanSendToRemote={send}
          clipboardCanReceiveFromRemote={receive}
          clipboardPolicyStatus="ready"
        />,
      );
      const copy = screen.getByRole("button", {
        name: "Copy remote clipboard",
      });
      const paste = screen.getByRole("button", {
        name: "Paste from clipboard",
      });
      expect(copy.hasAttribute("disabled")).toBe(!receive);
      expect(paste.hasAttribute("disabled")).toBe(!send);
      fireEvent.click(copy);
      fireEvent.click(paste);
      expect(props.handleCopyToClipboard).toHaveBeenCalledTimes(
        receive ? 1 : 0,
      );
      expect(props.handlePasteFromClipboard).toHaveBeenCalledTimes(
        send ? 1 : 0,
      );
    },
  );
  it.each(["pending", "error"] as const)(
    "shows why clipboard controls are unavailable (%s)",
    (status) => {
      const { props } = buildProps();
      render(
        <RDPClientHeader
          {...props}
          clipboardCanSendToRemote={false}
          clipboardCanReceiveFromRemote={false}
          clipboardPolicyStatus={status}
        />,
      );
      expect(
        screen.getByRole("button", { name: "Paste from clipboard" }),
      ).toHaveAttribute(
        "data-tooltip",
        status === "pending"
          ? "Applying RDP clipboard settings…"
          : "Reconnect this session to apply clipboard settings.",
      );
    },
  );
});
