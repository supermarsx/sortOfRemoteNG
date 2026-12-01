import React, { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionContext,
  type ConnectionContextType,
} from "../../src/contexts/ConnectionContextTypes";
import type { Connection } from "../../src/types/connection/connection";
import type {
  DatabaseCredentialEntry,
  DatabaseCredentialSnapshot,
  DatabaseCredentialVaultApi,
} from "../../src/types/security/databaseCredentialVault";
import {
  databaseCredentialMetadata,
  normalizeDatabaseCredentialEntry,
} from "../../src/utils/security/databaseCredentialVault";
import SettingsContext, {
  defaultSettings,
} from "../../src/contexts/SettingsContext";
import type { GlobalSettings } from "../../src/types/settings/settings";
import { normalizeCredentialVaultView } from "../../src/utils/settings/credentialVaultView";
import DatabaseCredentialVault from "../../src/components/security/DatabaseCredentialVault";
import CredentialEditorTab from "../../src/components/security/databaseCredentialVault/CredentialEditorTab";
import type { CredentialEditorRequest } from "../../src/types/security/credentialEditor";
import { getCredentialVaultDraft } from "../../src/utils/security/credentialVaultDrafts";
import CredentialSourceSection from "../../src/components/connectionEditor/CredentialSourceSection";
import DatabaseCredentialVaultSection from "../../src/components/SettingsDialog/sections/security/DatabaseCredentialVaultSection";
import { useTooltipSystem } from "../../src/hooks/window/useTooltipSystem";
function TooltipFixture({ children }: { children: React.ReactNode }) {
  useTooltipSystem();
  return <>{children}</>;
}
vi.mock("../../src/components/ui/dialogs/ConfirmDialog", () => ({
  ConfirmDialog: ({
    isOpen,
    message,
    onConfirm,
    onCancel,
  }: {
    isOpen: boolean;
    message: string;
    onConfirm: () => void;
    onCancel: () => void;
  }) =>
    isOpen ? (
      <div role="dialog">
        <p>{message}</p>
        <button onClick={onConfirm}>Confirm review</button>
        <button onClick={onCancel}>Cancel review</button>
      </div>
    ) : null,
}));
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const entry = (): DatabaseCredentialEntry => ({
  id,
  name: "NAS operator",
  createdAt: "2026-09-10T00:00:00.000Z",
  updatedAt: "2026-09-10T00:00:00.000Z",
  facets: {
    username: "PRIVATE_ACCOUNT",
    password: "PRIVATE_PASSWORD",
    privateKey: "PRIVATE_KEY\nSECOND_LINE",
    totp: [
      {
        id,
        label: "OTP",
        secret: "JBSWY3DPEHPK3PXP",
        digits: 6,
        period: 30,
        algorithm: "sha1",
      },
    ],
  },
});
function facade(initial: DatabaseCredentialEntry[] = []) {
  let rows = structuredClone(initial),
    revision = 0;
  const scope = { databaseId: "db-a", generation: 1 };
  const snapshot = (): DatabaseCredentialSnapshot => ({
    scope,
    revision,
    receipt: `review-${revision}`,
    entries: rows.map(databaseCredentialMetadata),
  });
  const api: DatabaseCredentialVaultApi = {
    scope,
    changeRevision: 0,
    list: vi.fn(async () => snapshot()),
    resolve: vi.fn<DatabaseCredentialVaultApi["resolve"]>(
      async (_snapshot, id, requested) =>
        structuredClone(
          Object.fromEntries(
            requested.map((key) => [
              key,
              rows.find((row) => row.id === id)!.facets[key],
            ]),
          ),
        ),
    ),
    compareAndSwap: vi.fn(async (review, changes) => {
      if (review.revision !== revision) throw Error("stale review");
      for (const change of changes) {
        if (change.operation === "delete")
          rows = rows.filter((row) => row.id !== change.id);
        else {
          const next = normalizeDatabaseCredentialEntry(change.entry);
          rows = [...rows.filter((row) => row.id !== next.id), next];
        }
      }
      revision++;
      // The Provider bumps its change revision on every committed write.
      api.changeRevision++;
    }),
  };
  return { api, snapshot };
}
const context = (api: DatabaseCredentialVaultApi): ConnectionContextType =>
  ({
    credentialVault: api,
    databaseAvailability: {
      status: "ready",
      databaseId: api.scope?.databaseId,
      generation: 7,
    },
  }) as ConnectionContextType;
function VaultTabs({
  sessionId = "vault-tab",
  onClose = () => {},
}: {
  sessionId?: string;
  onClose?: () => void;
}) {
  const [request, setRequest] = useState<CredentialEditorRequest | null>(null);
  return request ? (
    <CredentialEditorTab
      sessionId={sessionId}
      request={request}
      onClose={() => {
        onClose();
        setRequest(null);
      }}
    />
  ) : (
    <DatabaseCredentialVault sessionId={sessionId} onOpenEditor={setRequest} />
  );
}
const mount = (
  api: DatabaseCredentialVaultApi,
  children: React.ReactNode = <VaultTabs />,
) =>
  render(
    <ConnectionContext.Provider value={context(api)}>
      {children}
    </ConnectionContext.Provider>,
  );
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(cleanup);

describe("database vault manager", () => {
  it("shows actual metadata types and dates, sorts by updated metadata, and never resolves list secrets", async () => {
    const second = {
      ...entry(),
      id: crypto.randomUUID(),
      name: "Zulu operator",
      updatedAt: "2026-10-31T12:00:00Z",
    };
    const { api } = facade([entry(), second]);
    const ctx = {
      ...context(api),
      getCurrentConnections: () =>
        [
          {
            id: "connection-one",
            name: "Local connection",
            protocol: "ssh",
            username: "SECRET_ACCOUNT",
            password: "SECRET_VALUE",
          },
        ] as Connection[],
    };
    render(
      <ConnectionContext.Provider value={ctx}>
        <DatabaseCredentialVault />
      </ConnectionContext.Provider>,
    );
    const row = (
      await screen.findByRole("button", { name: "Edit NAS operator" })
    ).closest("tr")!;
    expect(row).toHaveTextContent(
      "Username · Password · Private key · TOTP authenticators",
    );
    expect(row.querySelector("time")).toHaveAttribute(
      "datetime",
      entry().updatedAt,
    );
    const connection = screen
      .getByRole("button", {
        name: "Edit credentials in connection Local connection",
      })
      .closest("tr")!;
    expect(connection).toHaveTextContent("Account / domain · Password");
    expect(within(connection).getByText("Not reported")).toBeVisible();
    const sortUpdated = screen.getByRole("button", {
      name: "Sort credentials by updated",
    });
    fireEvent.click(sortUpdated);
    expect(sortUpdated.closest("th")).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(sortUpdated);
    expect(sortUpdated.closest("th")).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    const rows = within(
      screen.getByRole("table", { name: "Database vault credentials" }),
    )
      .getAllByRole("row")
      .slice(1);
    expect(rows[0]).toHaveTextContent("Zulu operator");
    expect(rows[rows.length - 1]).toHaveTextContent("Local connection");
    fireEvent.click(
      screen.getByRole("button", { name: "Sort credentials by source" }),
    );
    expect(
      screen
        .getByRole("button", { name: "Sort credentials by source" })
        .closest("th"),
    ).toHaveAttribute("aria-sort", "ascending");
    expect(api.resolve).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toMatch(
      /PRIVATE_|JBSW|SECRET_VALUE|SECRET_ACCOUNT/,
    );
  });

  it("ANDs keyboard and pointer metadata choices and keeps clear/count visible when collapsed", async () => {
    const { api } = facade([
      { ...entry(), tags: ["Finance"] },
      {
        ...entry(),
        id: crypto.randomUUID(),
        name: "Other account",
        tags: ["Other"],
      },
      {
        ...entry(),
        id: crypto.randomUUID(),
        name: "No tags",
        facets: { username: "SECRET_ACCOUNT", password: "SECRET_VALUE" },
      },
    ]);
    const connection = {
      id: "webmin-one",
      name: "Webmin administration",
      protocol: "https",
      httpApplication: { version: 1, id: "webmin", loginMode: "digest" },
      credentialSource: { kind: "vault", credentialId: id },
    } as Connection;
    const ctx = { ...context(api), getCurrentConnections: () => [connection] };
    render(
      <ConnectionContext.Provider value={ctx}>
        <DatabaseCredentialVault />
      </ConnectionContext.Provider>,
    );
    await screen.findByRole("button", { name: "Edit NAS operator" });
    const toggle = screen.getByRole("button", { name: "Advanced filters" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const choose = (label: string, option: string) => {
      fireEvent.click(screen.getByRole("combobox", { name: label }));
      fireEvent.mouseDown(screen.getByRole("option", { name: option }));
    };
    const typeFilter = screen.getByRole("combobox", {
      name: "Credential type filter",
    });
    typeFilter.focus();
    fireEvent.keyDown(typeFilter, { key: "Enter" });
    const passwordIndex = screen
      .getAllByRole("option")
      .findIndex((option) => option.textContent === "Password");
    expect(passwordIndex).toBeGreaterThan(0);
    fireEvent.keyDown(typeFilter, { key: "Home" });
    for (let index = 0; index < passwordIndex; index++)
      fireEvent.keyDown(typeFilter, { key: "ArrowDown" });
    fireEvent.keyDown(typeFilter, { key: "Enter" });
    expect(typeFilter).toHaveTextContent("Password");
    choose("Category tag filter", "Finance");
    choose("Protocol filter", "https");
    choose("Application filter", "Webmin");
    choose("Assignment filter", "Assigned vault entries");
    choose("Credential storage filter", "Database vault");
    const table = screen.getByRole("table", {
      name: "Database vault credentials",
    });
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByText("NAS operator")).toBeVisible();
    expect(screen.getByText("6 active filters")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Advanced filters (6)" }),
    );
    expect(
      screen.queryByRole("group", { name: "Advanced credential filters" }),
    ).toBeNull();
    expect(screen.getByText("6 active filters")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(within(table).getAllByRole("row")).toHaveLength(5);
    expect(
      screen.getByRole("button", { name: "Advanced filters" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(api.resolve).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toMatch(
      /PRIVATE_|JBSW|SECRET_VALUE|SECRET_ACCOUNT/,
    );
  });

  it.each(["paged", "infinite"] as const)(
    "applies advanced filters before %s navigation and resets its window",
    async (mode) => {
      const entries = manyEntries(60).map((row, index) => ({
        ...row,
        tags: [index === 59 ? "Final" : "Other"],
      }));
      const { api } = facade(entries);
      render(<VaultLayoutFixture api={api} mode={mode} pageSize={25} />);
      await screen.findByText("Fixture credential 024");
      if (mode === "paged")
        fireEvent.click(screen.getByRole("button", { name: "Next" }));
      else {
        fireEvent.scroll(
          screen.getByRole("region", { name: "Credential inventory" }),
        );
        expect(screen.getByText("Fixture credential 049")).toBeVisible();
      }
      fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
      fireEvent.click(
        screen.getByRole("combobox", { name: "Category tag filter" }),
      );
      fireEvent.mouseDown(screen.getByRole("option", { name: "Final" }));
      expect(screen.getByText("Fixture credential 059")).toBeVisible();
      if (mode === "paged")
        expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
      expect(
        within(
          screen.getByRole("table", { name: "Database vault credentials" }),
        ).getAllByRole("row"),
      ).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(screen.getByText("Fixture credential 024")).toBeVisible();
      expect(
        screen.queryByText("Fixture credential 025"),
      ).not.toBeInTheDocument();
      expect(api.resolve).not.toHaveBeenCalled();
    },
  );

  it("shows compact icon-only rows, category tags and actual application assignments with no secret resolution, then drops revoked assignment metadata", async () => {
    const { api } = facade([{ ...entry(), tags: ["SMTP", "Finance"] }]);
    const rows = [
      {
        id: "mail-app",
        name: "Mail administration",
        protocol: "https",
        httpApplication: { version: 1, id: "webmin", loginMode: "digest" },
        credentialSource: { kind: "vault", credentialId: id },
      },
    ] as Connection[];
    const ctx = { ...context(api), getCurrentConnections: vi.fn(() => rows) };
    const view = render(
      <TooltipFixture>
        <ConnectionContext.Provider value={ctx}>
          <DatabaseCredentialVault />
        </ConnectionContext.Provider>
      </TooltipFixture>,
    );
    const edit = await screen.findByRole("button", {
      name: "Edit NAS operator",
    });
    const row = edit.closest("tr")!;
    expect(row).toHaveTextContent("SMTP");
    expect(row).toHaveTextContent("Mail administration (Webmin)");
    expect(row).not.toHaveTextContent("Digest");
    for (const button of within(row).getAllByRole("button")) {
      expect(button).toHaveAttribute("aria-label");
      expect(button).toHaveAttribute("data-tooltip");
      expect(button.textContent).toBe("");
      expect(button).not.toHaveAttribute("title");
    }
    fireEvent.mouseOver(edit);
    expect(document.querySelectorAll(".app-tooltip.is-visible")).toHaveLength(
      1,
    );
    expect(document.querySelector(".app-tooltip.is-visible")).toHaveTextContent(
      "Explicitly load this credential into the private editor",
    );
    fireEvent.mouseOut(edit);
    expect(
      screen.getByRole("table", { name: "Database vault credentials" })
        .className,
    ).toContain("whitespace-nowrap");
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search vault credentials" }),
      { target: { value: "Webmin" } },
    );
    expect(
      screen.getByRole("button", { name: "Edit NAS operator" }),
    ).toBeInTheDocument();
    expect(api.resolve).not.toHaveBeenCalled();
    expect(view.container.innerHTML).not.toMatch(/PRIVATE_|JBSW/);
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search vault credentials" }),
      { target: { value: "" } },
    );
    view.rerender(
      <TooltipFixture>
        <ConnectionContext.Provider
          value={{
            ...ctx,
            getCurrentConnections: () => {
              throw new Error("Owner revoked");
            },
          }}
        >
          <DatabaseCredentialVault />
        </ConnectionContext.Provider>
      </TooltipFixture>,
    );
    expect(view.container.innerHTML).not.toContain("Mail administration");
    expect(view.container.innerHTML).not.toContain("Webmin");
  });

  it("preserves saved tags while renaming and saves selected categories/custom labels through the real editor", async () => {
    const { api, snapshot } = facade([
      { ...entry(), tags: ["SMTP", "Finance"] },
    ]);
    mount(api);
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit NAS operator" }),
    );
    await screen.findByLabelText("Credential name");
    expect(screen.getByRole("checkbox", { name: "SMTP" })).toBeChecked();
    fireEvent.change(screen.getByLabelText("Credential name"), {
      target: { value: "Mail operator" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "VPN" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Custom label" }), {
      target: { value: "Operations" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add custom label" }));
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit Mail operator" });
    expect(snapshot().entries[0].tags).toEqual([
      "SMTP",
      "Finance",
      "VPN",
      "Operations",
    ]);
    const changes = vi.mocked(api.compareAndSwap).mock.calls[0][1];
    expect(changes[0]).toMatchObject({
      operation: "put",
      entry: {
        facets: entry().facets,
        tags: ["SMTP", "Finance", "VPN", "Operations"],
      },
    });
  });
  it("reads metadata only until explicit Edit, masks every secret and preserves multiline keys", async () => {
    const { api } = facade([entry()]);
    mount(api);
    await screen.findByRole("button", { name: "Edit NAS operator" });
    expect(api.resolve).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/PRIVATE_|JBSW/);
    fireEvent.click(screen.getByRole("button", { name: "Edit NAS operator" }));
    const password = await screen.findByLabelText("Password", {
      selector: "input[type=password]",
    });
    expect(password).toHaveValue("PRIVATE_PASSWORD");
    expect(
      screen.getByLabelText("Private key", {
        selector: "input[type=password]",
      }),
    ).toHaveAttribute("readonly");
    expect(screen.getByLabelText("Authenticator 1 seed")).toHaveAttribute(
      "type",
      "password",
    );
    fireEvent.click(screen.getByRole("button", { name: "Reveal private key" }));
    expect(screen.getByRole("textbox", { name: "Private key" })).toHaveValue(
      "PRIVATE_KEY\nSECOND_LINE",
    );
    fireEvent.click(screen.getByRole("button", { name: "Hide private key" }));
    fireEvent.change(screen.getByLabelText("Credential name"), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit Renamed" });
    expect(api.compareAndSwap).toHaveBeenCalledWith(expect.anything(), [
      {
        operation: "put",
        entry: expect.objectContaining({
          name: "Renamed",
          facets: expect.objectContaining({
            privateKey: "PRIVATE_KEY\nSECOND_LINE",
          }),
        }),
      },
    ]);
  });
  it("creates independent username/password/TOTP combinations using validated fields", async () => {
    const { api } = facade();
    mount(api);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New credential" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "New credential" }));
    await screen.findByLabelText("Credential name");
    expect(
      screen.getByRole("button", { name: "Save credential" }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Credential name"), {
      target: { value: "Reusable" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Username" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Password" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "TOTP authenticators" }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Username" }), {
      target: { value: "account" },
    });
    fireEvent.change(
      screen.getByLabelText("Password", { selector: "input[type=password]" }),
      { target: { value: "new-secret" } },
    );
    fireEvent.change(screen.getByLabelText("Authenticator 1 seed"), {
      target: { value: "jbsw y3dp ehpk 3pxp" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit Reusable" });
    expect(api.resolve).not.toHaveBeenCalled();
    expect(api.compareAndSwap).toHaveBeenCalledWith(expect.anything(), [
      {
        operation: "put",
        entry: expect.objectContaining({
          facets: expect.objectContaining({
            username: "account",
            password: "new-secret",
            totp: [expect.objectContaining({ secret: "JBSWY3DPEHPK3PXP" })],
          }),
        }),
      },
    ]);
  });
  it("creates a credential through New, password generation, explicit Use and verified Save", async () => {
    const { api } = facade();
    mount(api);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New credential" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "New credential" }));
    fireEvent.change(await screen.findByLabelText("Credential name"), {
      target: { value: "Generated login" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Password" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate password" }));
    const proposed = (await screen.findByLabelText(
      "Proposed password",
    )) as HTMLTextAreaElement;
    const generated = proposed.value;
    expect(generated.length).toBeGreaterThanOrEqual(16);
    expect(
      screen.getByLabelText("Password", { selector: "input[type=password]" }),
    ).toHaveValue("");
    expect(api.compareAndSwap).not.toHaveBeenCalled();
    fireEvent.click(
      await screen.findByRole("button", { name: "Use password" }),
    );
    expect(
      screen.getByLabelText("Password", { selector: "input[type=password]" }),
    ).toHaveValue(generated);
    expect(api.compareAndSwap).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit Generated login" });
    expect(api.compareAndSwap).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      [
        {
          operation: "put",
          entry: expect.objectContaining({
            name: "Generated login",
            facets: { password: generated },
          }),
        },
      ],
    );
    expect(
      screen.queryByLabelText("Password", { selector: "input[type=password]" }),
    ).not.toBeInTheDocument();
  });
  it("keeps a failed-save draft and requires explicit review before deletion", async () => {
    const { api } = facade([entry()]);
    mount(api);
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit NAS operator" }),
    );
    fireEvent.change(await screen.findByLabelText("Credential name"), {
      target: { value: "Keep me" },
    });
    vi.mocked(api.compareAndSwap).mockRejectedValueOnce(
      Error("PRIVATE_BACKEND_VALUE"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    expect(await screen.findByRole("alert")).not.toHaveTextContent(
      "PRIVATE_BACKEND_VALUE",
    );
    expect(screen.getByLabelText("Credential name")).toHaveValue("Keep me");
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel review" }));
    expect(screen.getByLabelText("Credential name")).toHaveValue("Keep me");
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm review" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete NAS operator" }),
    );
    expect(api.compareAndSwap).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Confirm review" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Edit NAS operator" }),
      ).not.toBeInTheDocument(),
    );
    expect(api.compareAndSwap).toHaveBeenLastCalledWith(
      expect.objectContaining({ receipt: "review-0" }),
      [{ operation: "delete", id }],
    );
  });
  it("drops an in-flight secret edit when its owning scope is replaced", async () => {
    const { api } = facade([entry()]),
      gate = deferred<DatabaseCredentialEntry["facets"]>();
    vi.mocked(api.resolve).mockReturnValueOnce(gate.promise);
    const view = mount(api);
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit NAS operator" }),
    );
    const other = facade().api;
    other.scope = { databaseId: "db-b", generation: 2 };
    view.rerender(
      <ConnectionContext.Provider value={context(other)}>
        <DatabaseCredentialVault />
      </ConnectionContext.Provider>,
    );
    await act(async () => gate.resolve(entry().facets));
    expect(screen.queryByLabelText("Credential name")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("PRIVATE_");
    expect(other.resolve).not.toHaveBeenCalled();
  });
  it("accepts provider bindings only as non-portable metadata and exposes no token fields", async () => {
    const { api } = facade();
    mount(api);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New credential" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "New credential" }));
    await screen.findByLabelText("Credential name");
    fireEvent.change(screen.getByLabelText("Credential name"), {
      target: { value: "External identity" },
    });
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Social sign-in bindings" }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Passkey bindings" }));
    fireEvent.change(screen.getByLabelText("Social binding 1 provider"), {
      target: { value: "Example SSO" },
    });
    fireEvent.change(
      screen.getByLabelText(
        "Social binding 1 Website HTTPS origin where sign-in starts",
      ),
      {
        target: { value: "https://example.com" },
      },
    );
    fireEvent.change(screen.getByLabelText("Passkey binding 1 provider"), {
      target: { value: "Hardware key" },
    });
    fireEvent.change(
      screen.getByLabelText("Passkey binding 1 relying-party domain"),
      { target: { value: "example.com" } },
    );
    expect(screen.queryByLabelText(/access token/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit External identity" });
    const changes = vi.mocked(api.compareAndSwap).mock.calls[0][1];
    expect(changes[0]).toMatchObject({
      entry: {
        facets: {
          social: [{ portable: false }],
          passkey: [{ portable: false }],
        },
      },
    });
  });
});

describe("trusted NAS devices in the vault editor", () => {
  const DEVICE_ID = "PRIVATE_DEVICE_TOKEN_did";
  const trusted = (index: number, account: string) => ({
    id: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${index}`,
    surface: "synology-api" as const,
    target: `https://nas${index}.example.test:5001`,
    account,
    deviceName: `SortOfRemoteNG · DESKTOP-${index}`,
    deviceId: `${DEVICE_ID}_${index}`,
    createdAt: "2026-09-12T10:30:00.000Z",
    portable: false as const,
  });
  const withDevices = (): DatabaseCredentialEntry => ({
    ...entry(),
    facets: {
      username: "admin",
      password: "PRIVATE_PASSWORD",
      deviceTrust: [trusted(1, "admin"), trusted(2, "ops")],
    },
  });
  const inputValues = () =>
    [...document.querySelectorAll("input, textarea")].map(
      (node) => (node as HTMLInputElement).value,
    );

  it("lists devices without their token, offers no manual creation, and forgets through the reviewed save", async () => {
    const { api } = facade([withDevices()]);
    mount(api);
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit NAS operator" }),
    );
    const group = await screen.findByRole("group", {
      name: "Trusted NAS devices",
    });
    for (const text of [
      "https://nas1.example.test:5001",
      "admin",
      "SortOfRemoteNG · DESKTOP-1",
      "https://nas2.example.test:5001",
      "ops",
      "SortOfRemoteNG · DESKTOP-2",
      new Date("2026-09-12T10:30:00.000Z").toLocaleString(),
    ])
      expect(within(group).getAllByText(text).length).toBeGreaterThan(0);
    expect(document.body.innerHTML).not.toContain(DEVICE_ID);
    expect(inputValues().join(" ")).not.toContain(DEVICE_ID);
    expect(
      screen.queryByRole("checkbox", { name: "Trusted NAS devices" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(group).getByRole("button", { name: "Forget trusted device 1" }),
    );
    expect(group).not.toHaveTextContent("nas1.example.test");
    expect(group).toHaveTextContent("nas2.example.test");
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit NAS operator" });
    expect(api.compareAndSwap).toHaveBeenLastCalledWith(expect.anything(), [
      {
        operation: "put",
        entry: expect.objectContaining({
          facets: {
            username: "admin",
            password: "PRIVATE_PASSWORD",
            deviceTrust: [trusted(2, "ops")],
          },
        }),
      },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Edit NAS operator" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Forget trusted device 1" }),
    );
    expect(
      screen.queryByRole("group", { name: "Trusted NAS devices" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit NAS operator" });
    const calls = vi.mocked(api.compareAndSwap).mock.calls;
    const changes = calls[calls.length - 1][1];
    expect(changes).toEqual([
      {
        operation: "put",
        entry: expect.objectContaining({
          facets: { username: "admin", password: "PRIVATE_PASSWORD" },
        }),
      },
    ]);
    expect(document.body.innerHTML).not.toContain(DEVICE_ID);
  });

  it("keeps trusted devices when other fields of the entry are edited", async () => {
    const { api } = facade([withDevices()]);
    mount(api);
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit NAS operator" }),
    );
    fireEvent.change(await screen.findByLabelText("Credential name"), {
      target: { value: "Renamed NAS" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save credential" }));
    await screen.findByRole("button", { name: "Edit Renamed NAS" });
    expect(api.compareAndSwap).toHaveBeenCalledWith(expect.anything(), [
      {
        operation: "put",
        entry: expect.objectContaining({
          name: "Renamed NAS",
          facets: expect.objectContaining({
            deviceTrust: [trusted(1, "admin"), trusted(2, "ops")],
          }),
        }),
      },
    ]);
    expect(document.body.innerHTML).not.toContain(DEVICE_ID);
  });
});

describe("vault picker and settings entry point", () => {
  function Picker({
    initial = { password: "LOCAL_SECRET" },
    capture,
  }: {
    initial?: Partial<Connection>;
    capture?: (value: Partial<Connection>) => void;
  }) {
    const [form, setForm] = useState(initial);
    capture?.(form);
    return <CredentialSourceSection formData={form} setFormData={setForm} />;
  }
  it("searches only same-owner metadata and saves a reference without resolving secrets", async () => {
    const { api } = facade([entry()]);
    let saved: Partial<Connection> = {};
    mount(
      api,
      <Picker
        capture={(value) => {
          saved = value;
        }}
      />,
    );
    expect(api.list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Database vault" }));
    const picker = await screen.findByRole("combobox", {
      name: "Reusable vault credential",
    });
    await waitFor(() => expect(picker).toBeEnabled());
    fireEvent.click(picker);
    fireEvent.change(
      screen.getByRole("textbox", { name: "Search credential names or types" }),
      { target: { value: "NAS" } },
    );
    fireEvent.mouseDown(screen.getByRole("option", { name: /NAS operator/ }));
    expect(saved).toMatchObject({
      password: "LOCAL_SECRET",
      credentialSource: { kind: "vault", credentialId: id },
    });
    expect(api.resolve).not.toHaveBeenCalled();
    expect(api.compareAndSwap).not.toHaveBeenCalled();
    expect(screen.getByRole("note")).toHaveTextContent("preserved but ignored");
    fireEvent.click(screen.getByRole("button", { name: "Connection-local" }));
    expect(saved.credentialSource).toEqual({ kind: "local" });
    expect(saved.password).toBe("LOCAL_SECRET");
  });
  it("does not display stale-owner picker rows after a database change", async () => {
    const { api } = facade([entry()]);
    const view = mount(
      api,
      <Picker
        initial={{ credentialSource: { kind: "vault", credentialId: id } }}
      />,
    );
    // Credential picker plus the explicit selected-authenticator metadata picker.
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    const other = facade().api;
    other.scope = { databaseId: "db-b", generation: 2 };
    view.rerender(
      <ConnectionContext.Provider value={context(other)}>
        <Picker />
      </ConnectionContext.Provider>,
    );
    expect(
      screen.getByRole("combobox", { name: "Reusable vault credential" }),
    ).toBeDisabled();
    expect(screen.getByText(/the owning database changed/i)).toHaveAttribute(
      "role",
      "status",
    );
    expect(other.list).not.toHaveBeenCalled();
  });
  it("launches the dedicated vault from Settings without mounting another secret editor", () => {
    const { api } = facade();
    const open = vi.fn();
    mount(api, <DatabaseCredentialVaultSection onOpen={open} />);
    expect(api.list).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Manage database credentials" }),
    );
    expect(open).toHaveBeenCalledOnce();
    expect(api.list).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "New credential" }),
    ).not.toBeInTheDocument();
  });
  it("registers only close metadata and advances revision for each private draft edit", async () => {
    const { api } = facade();
    const view = mount(api, <VaultTabs sessionId="vault-tab" />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New credential" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "New credential" }));
    await screen.findByLabelText("Credential name");
    fireEvent.change(screen.getByLabelText("Credential name"), {
      target: { value: "SECRET_DRAFT_NAME" },
    });
    const first = getCredentialVaultDraft("vault-tab")!;
    expect(first.dirty).toBe(true);
    expect(JSON.stringify(first)).not.toContain("SECRET_DRAFT_NAME");
    fireEvent.change(screen.getByLabelText("Credential name"), {
      target: { value: "SECOND_SECRET" },
    });
    expect(getCredentialVaultDraft("vault-tab")!.revision).toBeGreaterThan(
      first.revision,
    );
    view.unmount();
    expect(first.isCurrent()).toBe(false);
    expect(getCredentialVaultDraft("vault-tab")).toBeUndefined();
  });
  it("shows locked state without a current database instead of global credentials", () => {
    const { api } = facade([entry()]);
    api.scope = null;
    mount(api);
    expect(
      screen.getByText("Database credential vault unavailable"),
    ).toBeInTheDocument();
    expect(api.list).not.toHaveBeenCalled();
  });
});

function VaultLayoutFixture({
  api,
  mode = "paged",
  pageSize = 100,
}: {
  api: DatabaseCredentialVaultApi;
  mode?: "paged" | "infinite";
  pageSize?: 25 | 50 | 100 | 250;
}) {
  const [settings, setSettings] = useState<GlobalSettings>({
    ...defaultSettings,
    credentialVaultView: normalizeCredentialVaultView({ mode, pageSize }),
  });
  return (
    <SettingsContext.Provider
      value={{
        settings,
        reloadSettings: async () => {},
        updateSettings: async (patch) => {
          setSettings((old) => ({ ...old, ...patch }));
        },
      }}
    >
      <ConnectionContext.Provider value={context(api)}>
        <DatabaseCredentialVault />
      </ConnectionContext.Provider>
    </SettingsContext.Provider>
  );
}
const manyEntries = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...entry(),
    id: crypto.randomUUID(),
    name: `Fixture credential ${index.toString().padStart(3, "0")}`,
  }));
describe("vault list layout and navigation", () => {
  it("shows 100 rows by default, persists keyboard and pointer resizing, and allows smaller pages", async () => {
    const { api } = facade(manyEntries(121));
    render(<VaultLayoutFixture api={api} />);
    await screen.findByText("Fixture credential 099");
    expect(
      screen.queryByText("Fixture credential 100"),
    ).not.toBeInTheDocument();
    const separator = screen.getByRole("separator", {
      name: "Resize Assigned to column",
    });
    expect(separator).toHaveAttribute("aria-valuenow", "160");
    fireEvent.keyDown(separator, { key: "ArrowLeft" });
    expect(separator).toHaveAttribute("aria-valuenow", "150");
    const capture = vi.fn(),
      release = vi.fn();
    Object.assign(separator, {
      setPointerCapture: capture,
      releasePointerCapture: release,
    });
    const oldPointer = window.PointerEvent;
    window.PointerEvent = MouseEvent as typeof PointerEvent;
    try {
      fireEvent.pointerDown(separator, { clientX: 200, pointerId: 1 });
      fireEvent.pointerMove(separator, { clientX: 170, pointerId: 1 });
      fireEvent.pointerUp(separator, { clientX: 170, pointerId: 1 });
    } finally {
      window.PointerEvent = oldPointer;
    }
    expect(separator).toHaveAttribute("aria-valuenow", "120");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Fixture credential 120")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("combobox", { name: "Credentials per page" }),
    );
    fireEvent.mouseDown(screen.getByRole("option", { name: "25" }));
    expect(screen.getByText("Fixture credential 000")).toBeInTheDocument();
    expect(
      screen.queryByText("Fixture credential 025"),
    ).not.toBeInTheDocument();
    expect(api.resolve).not.toHaveBeenCalled();
  }, 30_000);
  it("grows infinite scroll in bounded chunks and resets on search, source and owner changes", async () => {
    const { api } = facade(manyEntries(75));
    const view = render(
      <VaultLayoutFixture api={api} mode="infinite" pageSize={25} />,
    );
    await screen.findByText("Fixture credential 024");
    const pane = screen.getByRole("region", { name: "Credential inventory" });
    Object.defineProperties(pane, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, writable: true, value: 600 },
    });
    fireEvent.scroll(pane);
    expect(screen.getByText("Fixture credential 049")).toBeInTheDocument();
    expect(
      screen.queryByText("Fixture credential 050"),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search vault credentials"), {
      target: { value: "074" },
    });
    expect(screen.getByText("Fixture credential 074")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search vault credentials"), {
      target: { value: "" },
    });
    expect(
      screen.queryByText("Fixture credential 025"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Load more credentials" }),
    );
    expect(screen.getByText("Fixture credential 049")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("combobox", { name: "Credential source filter" }),
    );
    fireEvent.mouseDown(screen.getByRole("option", { name: "Connections" }));
    fireEvent.click(
      screen.getByRole("combobox", { name: "Credential source filter" }),
    );
    fireEvent.mouseDown(screen.getByRole("option", { name: "All sources" }));
    expect(
      screen.queryByText("Fixture credential 025"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Load more credentials" }),
    );
    const replacement = facade(manyEntries(51)).api;
    replacement.scope = {
      ...replacement.scope!,
      databaseId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    };
    view.rerender(
      <VaultLayoutFixture api={replacement} mode="infinite" pageSize={25} />,
    );
    await screen.findByText("Fixture credential 024");
    expect(
      screen.queryByText("Fixture credential 025"),
    ).not.toBeInTheDocument();
    expect(api.resolve).not.toHaveBeenCalled();
    expect(replacement.resolve).not.toHaveBeenCalled();
  });
});

describe("user-assigned vault tags and stationary controls", () => {
  it("never infers category tags from password/private-key facets or saved assignments", async () => {
    const tagged = {
      ...entry(),
      id: crypto.randomUUID(),
      name: "Custom tags saved",
      tags: ["SMTP", "Accounts team"],
    };
    const { api } = facade([entry(), tagged]);
    const connections = [
      {
        id: "smtp-owner",
        name: "Outgoing mail",
        hostname: "fixture.invalid",
        protocol: "ssh",
        port: 22,
        isGroup: false,
        createdAt: "2026-10-22T00:00:00.000Z",
        updatedAt: "2026-10-22T00:00:00.000Z",
        credentialSource: { kind: "vault", credentialId: id },
      },
    ] as Connection[];
    render(
      <ConnectionContext.Provider
        value={{ ...context(api), getCurrentConnections: () => connections }}
      >
        <DatabaseCredentialVault />
      </ConnectionContext.Provider>,
    );
    const untaggedRow = (
      await screen.findByRole("button", { name: "Edit NAS operator" })
    ).closest("tr")!;
    const categoryColumn = screen.getByRole("columnheader", {
      name: /^Category tags/,
    }) as HTMLTableCellElement;
    expect(
      within(untaggedRow).getAllByRole("cell")[categoryColumn.cellIndex],
    ).toHaveTextContent(/^—$/);
    const connectionRow = screen
      .getByRole("button", {
        name: "Edit credentials in connection Outgoing mail",
      })
      .closest("tr")!;
    expect(
      within(connectionRow).getAllByRole("cell")[categoryColumn.cellIndex],
    ).toHaveTextContent(/^—$/);
    const taggedRow = screen
      .getByRole("button", { name: "Edit Custom tags saved" })
      .closest("tr")!;
    expect(
      within(taggedRow).getAllByRole("cell")[categoryColumn.cellIndex],
    ).toHaveTextContent("SMTP · Accounts team");
    expect(
      within(taggedRow).getAllByRole("cell")[categoryColumn.cellIndex],
    ).not.toHaveTextContent(/User\/password|Private key|Other/);
    fireEvent.change(screen.getByLabelText("Search vault credentials"), {
      target: { value: "User/password" },
    });
    expect(
      screen.queryByRole("button", { name: "Edit NAS operator" }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search vault credentials"), {
      target: { value: "Accounts team" },
    });
    expect(
      screen.getByRole("button", { name: "Edit Custom tags saved" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Edit NAS operator" }),
    ).not.toBeInTheDocument();
    expect(api.resolve).not.toHaveBeenCalled();
  });
  it("keeps search, source and page controls outside the row scroll pane and centers the resizable table", async () => {
    const { api } = facade(manyEntries(121));
    render(<VaultLayoutFixture api={api} mode="infinite" />);
    await screen.findByText("Fixture credential 099");
    const pane = screen.getByRole("region", { name: "Credential inventory" });
    const toolbar = screen.getByRole("toolbar", {
      name: "Credential list controls",
    });
    expect(toolbar).toHaveClass("shrink-0");
    expect(toolbar).toContainElement(
      screen.getByLabelText("Search vault credentials"),
    );
    expect(toolbar).toContainElement(
      screen.getByRole("combobox", { name: "Credential source filter" }),
    );
    expect(pane).not.toContainElement(toolbar);
    expect(pane).not.toContainElement(
      screen.getByRole("combobox", { name: "Credentials per page" }),
    );
    expect(pane).not.toContainElement(
      screen.getByRole("button", { name: "Load more credentials" }),
    );
    expect(
      screen.getByRole("table", { name: "Database vault credentials" }),
    ).toHaveClass("mx-auto");
    expect(
      screen.getByRole("separator", { name: "Resize Assigned to column" }),
    ).toBeInTheDocument();
    fireEvent.scroll(pane);
    expect(screen.getByText("Fixture credential 120")).toBeInTheDocument();
    expect(toolbar).toBeInTheDocument();
  });
});
