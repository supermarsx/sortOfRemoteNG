import React, { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Connection } from "../../src/types/connection/connection";
import { useHTTPOptions } from "../../src/hooks/connection/useHTTPOptions";
import ProxyPolicySection from "../../src/components/connectionEditor/httpOptions/ProxyPolicySection";
import {
  DEFAULT_HTTP_PROXY_POLICY,
  DEFAULT_EXTERNAL_FONT_ORIGINS,
  DEFAULT_EXTERNAL_RESOURCE_ORIGINS,
} from "../../src/types/connection/httpProxyPolicy";
const shared = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
beforeEach(() => {
  shared.settings = {};
});
vi.mock("../../src/contexts/SettingsContext", () => ({
  useSettings: () => ({ settings: shared.settings }),
}));

function Fixture({
  initial = { protocol: "http" },
}: {
  initial?: Partial<Connection>;
}) {
  const [formData, setFormData] = useState(initial);
  const mgr = useHTTPOptions(formData, setFormData);
  return (
    <>
      <ProxyPolicySection mgr={mgr} />
      <output data-testid="draft">{JSON.stringify(formData)}</output>
    </>
  );
}
const draft = () => JSON.parse(screen.getByTestId("draft").textContent!);
const fontOptOut = (): Partial<Connection> => ({
  protocol: "http",
  httpProxyPolicy: {
    ...DEFAULT_HTTP_PROXY_POLICY,
    allowExternalFonts: false,
    externalFontOrigins: [],
  },
});

describe("Internal proxy controls", () => {
  it.each([
    { defaultPolicy: { ...DEFAULT_HTTP_PROXY_POLICY, sameOriginOnly: true } },
    { defaultPolicy: { ...DEFAULT_HTTP_PROXY_POLICY, pageScripts: "block" } },
    { crossOriginRequestsEnabled: false },
  ])(
    "shows inherited browser restrictions instead of claiming the social script default is effective: %j",
    (webBrowser) => {
      shared.settings = { webBrowser };
      const initial: Partial<Connection> = {
        id: "social",
        protocol: "https",
        hostname: "www.instagram.com",
        port: 443,
        httpApplication: { version: 1, id: "instagram", loginMode: "manual" },
      };
      render(<Fixture initial={initial} />);
      expect(
        screen.getByRole("checkbox", { name: /^Allow all website scripts/ }),
      ).not.toBeChecked();
      expect(draft()).toEqual(initial);
    },
  );
  it.each([
    ["instagram", "www.instagram.com"],
    ["linkedin", "www.linkedin.com"],
    ["zoom", "zoom.us"],
  ])(
    "shows %s's effective native script default and turns off through explicit website permissions",
    (id, hostname) => {
      const initial: Partial<Connection> = {
        id: "social-connection",
        protocol: "https",
        hostname,
        port: 443,
        httpApplication: { version: 1, id, loginMode: "manual" },
        httpProxyPolicy: { ...DEFAULT_HTTP_PROXY_POLICY },
      };
      render(<Fixture initial={initial} />);
      const checkbox = screen.getByRole("checkbox", {
        name: /^Allow all website scripts/,
      });
      expect(checkbox).toBeChecked();
      expect(
        screen.getByText(/Allow website scripts to load normally/),
      ).toBeVisible();
      expect(draft()).toEqual(initial);
      fireEvent.click(checkbox);
      expect(checkbox).not.toBeChecked();
      expect(draft().websiteDomainPermissions.websites[0]).toEqual({
        origin: `https://${hostname}`,
        requestClasses: { script: "deny" },
        destinations: [],
      });
      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
      expect(
        draft().websiteDomainPermissions.websites[0].requestClasses.script,
      ).toBe("allow");
    },
  );
  it("shows Zoom's effective request default and persists a source-bound opt-out across remount", () => {
    const initial: Partial<Connection> = {
      id: "zoom-connection",
      protocol: "https",
      hostname: "zoom.us",
      port: 443,
      httpApplication: { version: 1, id: "zoom", loginMode: "manual" },
      httpProxyPolicy: { ...DEFAULT_HTTP_PROXY_POLICY },
    };
    const view = render(<Fixture initial={initial} />);
    const toggle = () =>
      screen.getByRole("checkbox", { name: /^Allow all website requests/ });
    expect(toggle()).toBeChecked();
    expect(draft()).toEqual(initial);
    fireEvent.click(toggle());
    expect(toggle()).not.toBeChecked();
    expect(draft().httpProxyPolicy.allowAllRequests).toBe(false);
    expect(draft().httpProxyPolicy.nativeBrowsingMode).toBe("restricted");
    expect(draft().websiteDomainPermissions).toBeUndefined();
    const saved = draft();
    view.unmount();
    render(<Fixture initial={saved} />);
    expect(toggle()).not.toBeChecked();
    fireEvent.click(toggle());
    expect(toggle()).toBeChecked();
  });
  it.each([
    { defaultPolicy: { ...DEFAULT_HTTP_PROXY_POLICY, sameOriginOnly: true } },
    { defaultPolicy: { ...DEFAULT_HTTP_PROXY_POLICY, pageScripts: "block" } },
    { crossOriginRequestsEnabled: false },
  ])(
    "shows Zoom restrictions rather than a false full-access state: %j",
    (webBrowser) => {
      shared.settings = { webBrowser };
      render(
        <Fixture
          initial={{
            id: "zoom",
            protocol: "https",
            hostname: "zoom.us",
            port: 443,
            httpApplication: { version: 1, id: "zoom", loginMode: "manual" },
          }}
        />,
      );
      expect(
        screen.getByRole("checkbox", { name: /^Allow all website requests/ }),
      ).not.toBeChecked();
      expect(
        screen.getByRole("checkbox", { name: /^Allow all website scripts/ }),
      ).not.toBeChecked();
    },
  );
  it("persists restricted mode without adding destination rules to a full list", () => {
    const initial: Partial<Connection> = {
      id: "zoom-full",
      protocol: "https",
      hostname: "zoom.us",
      port: 443,
      httpApplication: { version: 1, id: "zoom", loginMode: "manual" },
      websiteDomainPermissions: {
        version: 1,
        websites: [
          {
            origin: "https://zoom.us",
            requestClasses: {},
            destinations: Array.from({ length: 32 }, (_, i) => ({
              origin: `https://asset${i}.example`,
              requestClasses: { script: "deny" as const },
            })),
          },
        ],
      },
    };
    render(<Fixture initial={initial} />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /^Allow all website requests/ }),
    );
    expect(draft().websiteDomainPermissions).toEqual(
      initial.websiteDomainPermissions,
    );
    expect(draft().httpProxyPolicy.nativeBrowsingMode).toBe("restricted");
  });
  it.each(["mode", "requests"])(
    "applies the selected level while preserving source lists when changing native %s",
    (control) => {
      const inherited = {
        ...DEFAULT_HTTP_PROXY_POLICY,
        sameOriginOnly: true,
        externalResourceOrigins: [],
        externalFontOrigins: [],
        nativeBrowsingMode: "restricted" as const,
      };
      shared.settings = { webBrowser: { defaultPolicy: inherited } };
      render(
        <Fixture
          initial={{
            id: "ordinary",
            protocol: "https",
            hostname: "ordinary.example",
          }}
        />,
      );
      if (control === "mode") {
        fireEvent.click(
          screen.getByRole("combobox", { name: "Browsing mode" }),
        );
        fireEvent.mouseDown(
          screen.getByRole("option", { name: "Standard browsing" }),
        );
      } else
        fireEvent.click(
          screen.getByRole("checkbox", { name: /^Allow all website requests/ }),
        );
      expect(draft().httpProxyPolicy).toMatchObject({
        sameOriginOnly: false,
        externalResourceOrigins: [],
        externalFontOrigins: [],
        nativeBrowsingMode: "standard",
      });
      expect(
        screen.getByRole("checkbox", { name: /^Allow all website requests/ }),
      ).toBeChecked();
    },
  );
  it("applies Strict browsing and restores website compatibility by selecting Standard", () => {
    render(
      <Fixture
        initial={{
          id: "pfsense",
          protocol: "https",
          hostname: "firewall.example",
        }}
      />,
    );
    const select = () =>
      screen.getByRole("combobox", { name: "Browsing mode" });
    fireEvent.click(select());
    fireEvent.mouseDown(
      screen.getByRole("option", { name: "Strict browsing" }),
    );
    expect(draft().httpProxyPolicy).toMatchObject({
      nativeBrowsingMode: "strict",
      sameOriginOnly: true,
      pageScripts: "allow",
    });
    fireEvent.click(select());
    fireEvent.mouseDown(
      screen.getByRole("option", { name: "Standard browsing" }),
    );
    expect(draft().httpProxyPolicy).toMatchObject({
      nativeBrowsingMode: "standard",
      sameOriginOnly: false,
      pageScripts: "allow",
    });
    expect(
      screen.getByRole("checkbox", { name: /^Allow all website requests/ }),
    ).toBeChecked();
  });
  it("defaults an ordinary native website to normal content and persists a restricted opt-out", () => {
    const initial = {
      id: "ordinary",
      protocol: "https" as const,
      hostname: "ordinary.example",
    };
    const view = render(<Fixture initial={initial} />);
    const toggle = () =>
      screen.getByRole("checkbox", { name: /^Allow all website requests/ });
    expect(toggle()).toBeChecked();
    expect(draft()).toEqual(initial);
    fireEvent.click(toggle());
    expect(toggle()).not.toBeChecked();
    const saved = draft();
    expect(saved.httpProxyPolicy.nativeBrowsingMode).toBe("restricted");
    view.unmount();
    render(<Fixture initial={saved} />);
    expect(toggle()).not.toBeChecked();
  });
  it("keeps social-app explicit destination and other-class denials when enabling the default", () => {
    render(
      <Fixture
        initial={{
          id: "social",
          protocol: "https",
          hostname: "www.instagram.com",
          port: 443,
          httpApplication: { version: 1, id: "instagram", loginMode: "manual" },
          websiteDomainPermissions: {
            version: 1,
            websites: [
              {
                origin: "https://www.instagram.com",
                requestClasses: { script: "deny", "fetch-xhr": "deny" },
                destinations: [
                  {
                    origin: "https://cdn.example",
                    requestClasses: { script: "deny" },
                  },
                ],
              },
            ],
          },
        }}
      />,
    );
    const checkbox = screen.getByRole("checkbox", {
      name: /^Allow all website scripts/,
    });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(draft().websiteDomainPermissions.websites[0]).toEqual({
      origin: "https://www.instagram.com",
      requestClasses: { script: "allow", "fetch-xhr": "deny" },
      destinations: [
        { origin: "https://cdn.example", requestClasses: { script: "deny" } },
      ],
    });
  });
  it("explains native routing and website security without promising a CSP bypass", () => {
    render(<Fixture />);
    expect(
      screen.getByText(/Native browser: supported website requests/),
    ).toHaveTextContent("internal proxy and isolated browser session");
    expect(
      screen.getByText(/Native browser: permits external script sources/),
    ).toHaveTextContent("the website still controls inline scripts and eval");
    expect(
      screen.getByText(/Native browser: permits external script sources/),
    ).toHaveTextContent("Explicit native domain denials remain in force");
    expect(draft().httpProxyPolicy).toBeUndefined();
  });
  it("mounts connection-only overrides with shared inheritance without copying shared grants", () => {
    shared.settings = {
      webBrowser: {
        domainPermissions: {
          version: 1,
          websites: [
            {
              origin: "https://fixture.invalid",
              requestClasses: { script: "allow" },
              destinations: [],
            },
          ],
        },
      },
    };
    const initial = { id: "connection-1", protocol: "https" as const };
    render(<Fixture initial={initial} />);
    expect(draft()).toEqual(initial);
    expect(
      screen.getByRole("heading", {
        name: "Connection website request overrides",
      }),
    ).toBeVisible();
    expect(
      screen.getByText("Effective default: Allow · Shared request class"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "Scripts" }));
    fireEvent.mouseDown(screen.getByRole("option", { name: "Deny" }));
    expect(draft().websiteDomainPermissions).toEqual({
      version: 1,
      websites: [
        {
          origin: "https://fixture.invalid",
          requestClasses: { script: "deny" },
          destinations: [],
        },
      ],
    });
    expect(draft().httpProxyPolicy).toBeUndefined();
    expect(shared.settings).toMatchObject({
      webBrowser: {
        domainPermissions: {
          websites: [{ requestClasses: { script: "allow" } }],
        },
      },
    });
  });
  it("enables, persists and revokes legacy all-request trust for only this connection across remount", () => {
    shared.settings = { webBrowser: { engine: "legacy" } };
    const initial: Partial<Connection> = {
      ...fontOptOut(),
      httpProxyPolicy: {
        ...fontOptOut().httpProxyPolicy!,
        pageScripts: "block",
        sameOriginOnly: true,
        httpsOnly: true,
        queryParameters: [{ name: "tenant", value: "synthetic" }],
      },
    };
    const before = structuredClone(initial);
    const view = render(<Fixture initial={initial} />);
    const toggle = () =>
      screen.getByRole("checkbox", { name: /Allow all website requests/ });
    expect(toggle()).not.toBeChecked();
    expect(draft()).toEqual(initial);
    fireEvent.click(toggle());
    expect(draft().httpProxyPolicy).toEqual({
      ...initial.httpProxyPolicy,
      allowAllRequests: true,
      pageScripts: "allow",
      sameOriginOnly: false,
    });
    expect(screen.getByText(/All-request trust is active/)).toBeVisible();
    const saved = draft();
    view.unmount();
    const restored = render(<Fixture initial={saved} />);
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle());
    expect(draft().httpProxyPolicy).toEqual({
      ...saved.httpProxyPolicy,
      allowAllRequests: false,
    });
    expect(initial).toEqual(before);
    restored.unmount();
    render(<Fixture />);
    expect(toggle()).not.toBeChecked();
    expect(draft().httpProxyPolicy).toBeUndefined();
  });

  it.each(["scripts", "origin", "all-scripts"])(
    "clears dormant all-request trust through the ordinary %s control",
    (control) => {
      render(
        <Fixture
          initial={{
            protocol: "https",
            httpProxyPolicy: {
              ...DEFAULT_HTTP_PROXY_POLICY,
              allowAllRequests: true,
              sameOriginOnly: true,
              pageScripts: "block",
            },
          }}
        />,
      );
      if (control === "scripts") {
        fireEvent.click(
          screen.getByRole("combobox", { name: "Website scripts" }),
        );
        fireEvent.mouseDown(
          screen.getByRole("option", { name: "Allow website scripts" }),
        );
      } else {
        fireEvent.click(
          screen.getByRole("checkbox", {
            name:
              control === "origin"
                ? /Same-origin resources and forms/
                : /Allow all website scripts/,
          }),
        );
      }
      expect(draft().httpProxyPolicy.allowAllRequests).toBe(false);
      expect(
        screen.getByRole("checkbox", { name: /Allow all website requests/ }),
      ).not.toBeChecked();
    },
  );
  it.each(["scripts", "origin"])(
    "does not reactivate imported all-script trust by removing the %s restriction",
    (restriction) => {
      render(
        <Fixture
          initial={{
            protocol: "https",
            httpProxyPolicy: {
              ...DEFAULT_HTTP_PROXY_POLICY,
              allowAllScripts: true,
              pageScripts: restriction === "scripts" ? "block" : "allow",
              sameOriginOnly: restriction === "origin",
            },
          }}
        />,
      );
      const toggle = screen.getByRole("checkbox", {
        name: /Allow all website scripts/,
      });
      expect(toggle).not.toBeChecked();
      if (restriction === "scripts") {
        fireEvent.click(
          screen.getByRole("combobox", { name: "Website scripts" }),
        );
        fireEvent.mouseDown(
          screen.getByRole("option", { name: "Allow website scripts" }),
        );
      } else {
        fireEvent.click(
          screen.getByRole("checkbox", {
            name: /Same-origin resources and forms/,
          }),
        );
      }
      expect(draft().httpProxyPolicy).toMatchObject({
        allowAllScripts: false,
        pageScripts: "allow",
        sameOriginOnly: false,
      });
      expect(toggle).not.toBeChecked();
    },
  );
  it("saves and revokes legacy all-script trust per connection, including after remount", () => {
    shared.settings = { webBrowser: { engine: "legacy" } };
    const initial = fontOptOut();
    const view = render(<Fixture initial={initial} />);
    const toggle = () =>
      screen.getByRole("checkbox", { name: /Allow all website scripts/ });
    expect(toggle()).not.toBeChecked();
    fireEvent.click(toggle());
    expect(draft().httpProxyPolicy).toMatchObject({
      allowAllScripts: true,
      pageScripts: "allow",
      sameOriginOnly: false,
      allowExternalFonts: false,
      externalFontOrigins: [],
      allowCrossOriginRedirects: false,
    });
    const saved = draft();
    view.unmount();
    render(<Fixture initial={saved} />);
    expect(toggle()).toBeChecked();
    expect(screen.getByText(/All-script trust is active/)).toBeVisible();
    fireEvent.click(toggle());
    expect(draft().httpProxyPolicy.allowAllScripts).toBe(false);
    expect(draft().httpProxyPolicy.externalResourceOrigins).toEqual(
      saved.httpProxyPolicy.externalResourceOrigins,
    );
    fireEvent.click(toggle());
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Same-origin resources and forms/ }),
    );
    expect(toggle()).not.toBeChecked();
    expect(draft().httpProxyPolicy.allowAllScripts).toBe(false);
    fireEvent.click(toggle());
    expect(draft().httpProxyPolicy.sameOriginOnly).toBe(false);
    fireEvent.click(screen.getByRole("combobox", { name: "Website scripts" }));
    fireEvent.mouseDown(
      screen.getByRole("option", { name: "Block external script files" }),
    );
    expect(draft().httpProxyPolicy).toMatchObject({
      allowAllScripts: false,
      pageScripts: "inline-only",
    });
  });
  it("shows common defaults for absent policies without saving a policy on render", () => {
    render(<Fixture />);
    expect(
      screen.getByRole("checkbox", {
        name: /Load external fonts through proxy/,
      }),
    ).toBeChecked();
    for (const origin of DEFAULT_EXTERNAL_FONT_ORIGINS)
      expect(
        screen.getByRole("button", { name: `Remove font origin ${origin}` }),
      ).toBeVisible();
    for (const row of DEFAULT_EXTERNAL_RESOURCE_ORIGINS)
      expect(
        screen.getByRole("button", {
          name: `Remove resource origin ${row.origin}`,
        }),
      ).toBeVisible();
    expect(draft().httpProxyPolicy).toBeUndefined();
  });

  it("saves exact resource kinds, preserves empty font opt-outs and other policy fields, and reopens the draft", () => {
    const initial: Partial<Connection> = {
      ...fontOptOut(),
      httpProxyPolicy: {
        ...fontOptOut().httpProxyPolicy!,
        externalResourceOrigins: [],
        queryParameters: [{ name: "tenant", value: "synthetic" }],
      },
    };
    const view = render(<Fixture initial={initial} />);
    expect(draft()).toEqual(initial);
    expect(
      screen.queryByRole("list", { name: "Saved external resource origins" }),
    ).toBeNull();
    fireEvent.change(screen.getByLabelText("External resource origin"), {
      target: { value: "https://Assets.Example.test/" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Scripts" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Stylesheets" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Add resource origin" }),
    );
    expect(draft().httpProxyPolicy).toMatchObject({
      externalResourceOrigins: [
        {
          origin: "https://assets.example.test",
          kinds: ["script", "stylesheet"],
        },
      ],
      allowExternalFonts: false,
      externalFontOrigins: [],
      queryParameters: [{ name: "tenant", value: "synthetic" }],
    });
    const saved = draft();
    view.unmount();
    render(<Fixture initial={saved} />);
    expect(draft()).toEqual(saved);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Same-origin resources and forms/ }),
    );
    expect(screen.getByLabelText("External resource origin")).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Restore common resource defaults" }),
    ).toBeDisabled();
    expect(draft().httpProxyPolicy.externalResourceOrigins).toEqual(
      saved.httpProxyPolicy.externalResourceOrigins,
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Same-origin resources and forms/ }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove resource origin https://assets.example.test",
      }),
    );
    expect(draft().httpProxyPolicy.externalResourceOrigins).toEqual([]);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore common resource defaults" }),
    );
    expect(draft().httpProxyPolicy.externalResourceOrigins).toEqual(
      DEFAULT_EXTERNAL_RESOURCE_ORIGINS,
    );
    expect(draft().httpProxyPolicy.allowExternalFonts).toBe(false);
    expect(draft().httpProxyPolicy.externalFontOrigins).toEqual([]);
  });

  it("opts in to fonts, adds both Google destinations idempotently and reopens saved settings", () => {
    const view = render(<Fixture initial={fontOptOut()} />);
    const toggle = screen.getByRole("checkbox", {
      name: /Load external fonts through proxy/,
    });
    expect(toggle).not.toBeChecked();
    expect(screen.getByLabelText("External font origin")).toBeDisabled();
    expect(draft().httpProxyPolicy.allowExternalFonts).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Add Google Fonts" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Google Fonts" }));
    expect(draft().httpProxyPolicy.externalFontOrigins).toEqual([
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
    expect(
      screen.getByText(/legacy mode sends anonymous requests/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Configure both font stylesheet and font binary/),
    ).toBeInTheDocument();
    const saved = draft();
    view.unmount();
    render(<Fixture initial={saved} />);
    expect(
      screen.getByRole("checkbox", {
        name: /Load external fonts through proxy/,
      }),
    ).toBeChecked();
    expect(draft().httpProxyPolicy).toEqual(saved.httpProxyPolicy);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove font origin https://fonts.gstatic.com",
      }),
    );
    expect(draft().httpProxyPolicy.externalFontOrigins).toEqual([
      "https://fonts.googleapis.com",
    ]);
  });
  it("keeps invalid and duplicate font drafts visible until corrected", () => {
    render(<Fixture initial={fontOptOut()} />);
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Load external fonts through proxy/,
      }),
    );
    const input = screen.getByLabelText("External font origin");
    const add = screen.getByRole("button", { name: "Add font origin" });
    fireEvent.change(input, {
      target: { value: "https://fonts.example.com/path" },
    });
    fireEvent.click(add);
    expect(input).toHaveValue("https://fonts.example.com/path");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "unique exact HTTPS origins",
    );
    expect(draft().httpProxyPolicy.externalFontOrigins).toEqual([]);
    fireEvent.change(input, {
      target: { value: " HTTPS://Fonts.Example.com:443/ " },
    });
    fireEvent.click(add);
    expect(input).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.change(input, {
      target: { value: "https://fonts.example.com/" },
    });
    fireEvent.click(add);
    expect(input).toHaveValue("https://fonts.example.com/");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Duplicate origins are rejected",
    );
    expect(draft().httpProxyPolicy.externalFontOrigins).toEqual([
      "https://fonts.example.com",
    ]);
  });
  it("disables effective font controls under same-origin restrictions and preserves drafts", () => {
    render(<Fixture initial={fontOptOut()} />);
    const fonts = screen.getByRole("checkbox", {
      name: /Load external fonts through proxy/,
    });
    fireEvent.click(fonts);
    fireEvent.click(screen.getByRole("button", { name: "Add Google Fonts" }));
    const input = screen.getByLabelText("External font origin");
    fireEvent.change(input, {
      target: { value: "https://pending.example.com" },
    });
    const sameOrigin = screen.getByRole("checkbox", {
      name: /Same-origin resources and forms/,
    });
    fireEvent.click(sameOrigin);
    expect(fonts).toBeDisabled();
    expect(fonts).not.toBeChecked();
    expect(input).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Add Google Fonts" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Add font origin" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", {
        name: "Remove font origin https://fonts.gstatic.com",
      }),
    ).toBeDisabled();
    expect(screen.getByText(/overrides external fonts/)).toBeInTheDocument();
    expect(draft().httpProxyPolicy.allowExternalFonts).toBe(true);
    expect(draft().httpProxyPolicy.externalFontOrigins).toHaveLength(2);
    fireEvent.click(sameOrigin);
    expect(fonts).toBeChecked();
    expect(input).toBeEnabled();
    expect(input).toHaveValue("https://pending.example.com");
  });
  it("saves default-off redirect authentication separately and preserves it on remount", () => {
    const view = render(<Fixture initial={{ protocol: "https" }} />);
    const carry = screen.getByRole("checkbox", {
      name: /Carry saved login through reviewed redirects/,
    });
    expect(carry).not.toBeChecked();
    const insecure = screen.getByRole("checkbox", {
      name: /Allow saved login to be sent to unencrypted HTTP/,
    });
    expect(insecure).toBeDisabled();
    fireEvent.click(carry);
    expect(draft().httpRedirectAuthentication).toEqual({
      version: 1,
      mode: "saved-login",
      allowInsecureHttp: false,
    });
    fireEvent.click(insecure);
    const saved = JSON.parse(JSON.stringify(draft()));
    view.unmount();
    render(<Fixture initial={saved} />);
    expect(
      screen.getByRole("checkbox", {
        name: /Carry saved login through reviewed redirects/,
      }),
    ).toBeChecked();
    expect(
      screen.getByRole("checkbox", {
        name: /Allow saved login to be sent to unencrypted HTTP/,
      }),
    ).toBeChecked();
  });
  it("offers default-off reviewed redirects without enabling or copying authentication", () => {
    render(<Fixture initial={{ protocol: "https" }} />);
    const control = screen.getByRole("checkbox", {
      name: /Allow reviewed cross-origin redirects/,
    });
    expect(control).not.toBeChecked();
    const downgrade = screen.getByRole("checkbox", {
      name: /Allow reviewed HTTPS-to-HTTP downgrades/,
    });
    expect(downgrade).not.toBeChecked();
    expect(downgrade).toBeDisabled();
    fireEvent.click(control);
    expect(downgrade).toBeEnabled();
    fireEvent.click(downgrade);
    expect(draft().httpProxyPolicy.allowHttpDowngradeRedirects).toBe(true);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Require HTTPS upstream/ }),
    );
    expect(downgrade).toBeDisabled();
    expect(draft().httpProxyPolicy.allowCrossOriginRedirects).toBe(true);
    expect(draft().httpAutoLogin).toBeUndefined();
    expect(draft().httpProxyPolicy.queryParameters).toEqual([]);
    fireEvent.click(control);
    expect(draft().httpProxyPolicy.allowCrossOriginRedirects).toBe(false);
  });
  it("does not silently change legacy drafts and makes HTTPS enforcement explicit", () => {
    render(<Fixture />);
    expect(draft().httpProxyPolicy).toBeUndefined();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Require HTTPS upstream/ }),
    );
    expect(draft().httpProxyPolicy.httpsOnly).toBe(true);
    expect(draft().protocol).toBe("http");
    expect(
      screen.getByText(/This connection currently uses HTTP/),
    ).toHaveAttribute("role", "status");
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Same-origin resources and forms/ }),
    );
    expect(draft().httpProxyPolicy.sameOriginOnly).toBe(true);
  });
  it("masks extra parameter values, rejects duplicate keys, and removes only the chosen row", () => {
    render(<Fixture />);
    fireEvent.change(screen.getByLabelText("Parameter name"), {
      target: { value: "tenant" },
    });
    fireEvent.change(screen.getByLabelText("Parameter value"), {
      target: { value: "synthetic-private-value" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add parameter" }));
    expect(screen.getByLabelText("Value for tenant")).toHaveAttribute(
      "type",
      "password",
    );
    expect(draft().httpProxyPolicy.queryParameters).toEqual([
      { name: "tenant", value: "synthetic-private-value" },
    ]);
    fireEvent.change(screen.getByLabelText("Parameter name"), {
      target: { value: "tenant" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add parameter" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "unique parameter names",
    );
    expect(draft().httpProxyPolicy.queryParameters).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Remove tenant" }));
    expect(draft().httpProxyPolicy.queryParameters).toEqual([]);
  });
  it("requires an explicit reset for malformed imported restrictions", () => {
    render(
      <Fixture
        initial={{
          httpProxyPolicy: {
            version: 99,
          } as unknown as Connection["httpProxyPolicy"],
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("blocked");
    expect(draft().httpProxyPolicy.version).toBe(99);
    fireEvent.click(
      screen.getByRole("button", { name: "Reset proxy controls" }),
    );
    expect(draft().httpProxyPolicy.version).toBe(1);
    expect(draft().httpProxyPolicy.externalFontOrigins).toEqual(
      DEFAULT_EXTERNAL_FONT_ORIGINS,
    );
    expect(draft().httpProxyPolicy.externalResourceOrigins).toEqual(
      DEFAULT_EXTERNAL_RESOURCE_ORIGINS,
    );
  });
});
