import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import AuthSection from "../../src/components/connectionEditor/winrmOptions/AuthSection";
import TransportSection from "../../src/components/connectionEditor/winrmOptions/TransportSection";
import type { WinrmConnectionSettings } from "../../src/types/connection/connection";

const settings = (
  overrides: Partial<WinrmConnectionSettings> = {},
): WinrmConnectionSettings => ({
  httpPort: 5985,
  httpsPort: 5986,
  preferSsl: true,
  authMethod: "basic",
  ...overrides,
});

/** Open the select next to `label` and return its listed options. */
const openOptions = (label: RegExp) => {
  const field = screen.getByText(label).closest("div")!;
  fireEvent.click(within(field).getByRole("combobox"));
  return screen.getAllByRole("option");
};

describe("WinRM options the transport cannot serve", () => {
  it("offers Basic and marks every other auth method unavailable", () => {
    const update = vi.fn();
    render(<AuthSection ws={settings()} update={update} />);
    expect(screen.queryByTestId("winrm-auth-unavailable")).toBeNull();

    const options = openOptions(/Authentication Method/);
    const available = options.filter(
      (option) => option.getAttribute("aria-disabled") !== "true",
    );
    expect(available.map((option) => option.textContent)).toEqual([
      "Basic (username:password)",
    ]);
    const unavailable = options.filter(
      (option) => option.getAttribute("aria-disabled") === "true",
    );
    expect(unavailable).toHaveLength(4);
    unavailable.forEach((option) => {
      expect(option.textContent).toContain("not available yet");
      fireEvent.click(option);
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("warns when a saved connection still holds an unavailable auth method", () => {
    render(
      <AuthSection
        ws={settings({ authMethod: "negotiate" })}
        update={vi.fn()}
      />,
    );
    expect(screen.getByTestId("winrm-auth-unavailable").textContent).toContain(
      "Switch to Basic",
    );
  });

  it("offers HTTPS and marks plain HTTP unavailable", () => {
    const update = vi.fn();
    render(<TransportSection ws={settings()} update={update} />);
    expect(screen.queryByTestId("winrm-http-unavailable")).toBeNull();

    const options = openOptions(/Preferred Protocol/);
    const http = options.find((option) =>
      option.textContent?.startsWith("HTTP (port 5985)"),
    )!;
    expect(http.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(http);
    expect(update).not.toHaveBeenCalled();
  });

  it("warns when a saved connection still prefers plain HTTP", () => {
    render(
      <TransportSection ws={settings({ preferSsl: false })} update={vi.fn()} />,
    );
    expect(screen.getByTestId("winrm-http-unavailable").textContent).toContain(
      "Switch to HTTPS",
    );
  });
});
