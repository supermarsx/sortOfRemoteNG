import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { LaunchScreen } from "../../src/components/app/LaunchScreen";

it("switches from indeterminate startup to the reported loading stage", () => {
  const { rerender } = render(<LaunchScreen />);
  expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
  expect(screen.getByRole("status")).toHaveTextContent("Starting up");
  rerender(<LaunchScreen status="Loading connections..." progress={72} />);
  expect(screen.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "72",
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "Loading connections...",
  );
  expect(screen.getByText("72%")).toBeVisible();
});

it("uses the desktop app icon throughout startup", () => {
  const { container } = render(<LaunchScreen />);
  expect(container.querySelector(".launch-mark img")).toHaveAttribute(
    "src",
    "/favicon.ico",
  );
});
