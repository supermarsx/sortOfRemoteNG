import { executeAutomationAction } from "../../src/hooks/window/mcpAutomation";
import { emptyDatabaseAutomationLibrary } from "../../src/utils/recording/automationLibraryValidation";
import type {
  DatabaseAutomationApi,
  AutomationFamily,
} from "../../src/types/recording/automationLibrary";
import { it, expect, vi } from "vitest";
import { registerMcpPasswordTarget } from "../../src/hooks/window/mcpPasswordTarget";
import { executeVaultAction } from "../../src/hooks/window/mcpVault";
import { executeDocumentAction } from "../../src/hooks/window/mcpDocuments";
import {
  applyDatabaseCredentialChanges,
  databaseCredentialMetadata,
  emptyDatabaseCredentialVault,
  selectDatabaseCredentialFacets,
} from "../../src/utils/security/databaseCredentialVault";
import { emptyDatabaseDocuments } from "../../src/utils/documents/validation";
import { registerDocumentDraft } from "../../src/utils/documents/documentDrafts";
import {
  DEFAULT_MCP_CONFIG,
  mcpToolExposed,
} from "../../src/types/mcp/mcpServer";
import type { DatabaseCredentialVaultApi } from "../../src/types/security/databaseCredentialVault";
import type { DatabaseDocumentStore } from "../../src/types/documents/document";
import type { ChannelArgs } from "../../src/hooks/window/useLiveMcpTab";

const scope = { databaseId: "current", generation: 1 };
const key = JSON.stringify(["current", 1]);
function setup() {
  let data = emptyDatabaseCredentialVault();
  let library = emptyDatabaseDocuments();
  const vault: DatabaseCredentialVaultApi = {
    scope,
    changeRevision: 0,
    async list() {
      return {
        scope,
        revision: data.revision,
        receipt: "private-receipt",
        entries: data.entries.map(databaseCredentialMetadata),
      };
    },
    async resolve(_, id, keys) {
      return selectDatabaseCredentialFacets(
        data.entries.find((e) => e.id === id)!,
        keys,
      );
    },
    async compareAndSwap(snapshot, changes) {
      expect(snapshot.revision).toBe(data.revision);
      data = applyDatabaseCredentialChanges(data, changes);
    },
  };
  const documents: DatabaseDocumentStore = {
    scope,
    changeRevision: 0,
    async read() {
      return structuredClone(library);
    },
    async compareAndSwap(_, before, after) {
      expect(before).toEqual(library);
      library = after;
    },
  };
  const active = { databaseScope: key, vault, documents, connections: [] };
  const run = (tool: string, args: ChannelArgs = {}) =>
    (tool.startsWith("vault_") ? executeVaultAction : executeDocumentAction)(
      { kind: "channel", tool, arguments: args },
      key,
      () => active,
    );
  return { active, run, library: () => library, vault: () => data };
}
it("saves generated passwords, preserves unrelated facets and never reports a secret or receipt", async () => {
  const { run, vault } = setup();
  const created = await run("vault_generate_password", {
    name: "Admin",
    username: "account@example.invalid",
    length: 40,
  });
  expect(created.status).toBe("vault");
  const first = vault().entries[0];
  const secret = first.facets.password!;
  expect(secret.length).toBe(40);
  const credentialId = first.id;
  const edited = await run("vault_update_entry", {
    credentialId,
    revision: 1,
    name: "Team",
    tags: ["dev"],
  });
  expect(edited.status).toBe("vault");
  expect(vault().entries[0].facets.password).toBe(secret);
  expect(
    await run("vault_delete_entry", { credentialId, revision: 1 }),
  ).toMatchObject({ reason: "vault_conflict" });
  const rotated = await run("vault_rotate_password", {
    credentialId,
    revision: 2,
  });
  expect(vault().entries[0].facets.password).not.toBe(secret);
  expect(vault().entries[0].facets.username).toBe("account@example.invalid");
  const output = JSON.stringify([
    created,
    edited,
    rotated,
    await run("vault_list", { query: "dev" }),
    await run("vault_get_metadata", { credentialId }),
  ]);
  for (const hidden of [
    secret,
    vault().entries[0].facets.password!,
    "account@example.invalid",
    "private-receipt",
  ])
    expect(output).not.toContain(hidden);
  expect(
    await run("vault_delete_entry", { credentialId, revision: 3 }),
  ).toMatchObject({ revision: 4 });
  expect(vault().entries).toHaveLength(0);
});
it("fails closed on database changes or ambiguous persistence without retrying", async () => {
  const { active, run } = setup();
  active.databaseScope = "other";
  expect(await run("vault_list")).toMatchObject({
    reason: "vault_unavailable",
  });
  expect(await run("document_list")).toMatchObject({
    reason: "document_unavailable",
  });
  active.databaseScope = key;
  const write = vi.fn().mockRejectedValue(new Error("private diagnostic"));
  active.vault.compareAndSwap = write;
  expect(await run("vault_generate_password", { name: "new" })).toEqual({
    status: "failed",
    reason: "vault_save_unconfirmed",
  });
  expect(write).toHaveBeenCalledOnce();
});
it("edits one text block, excludes private data, and refuses conflicting or dirty drafts", async () => {
  const { run, library } = setup();
  expect(
    await run("document_create", { name: "Guide", text: "hello" }),
  ).toMatchObject({ revision: 1 });
  const doc = library().documents[0];
  const documentId = doc.id,
    blockId = doc.blocks[0].id;
  doc.blocks.push({
    type: "secret",
    id: "private",
    label: "Secret",
    value: "sensitive fixture",
  });
  const read = await run("document_read", { documentId });
  expect(read).toMatchObject({ omitted: 1, blocks: [{ text: "hello" }] });
  expect(JSON.stringify(read)).not.toContain("sensitive fixture");
  expect(
    await run("document_update_block", {
      documentId,
      revision: 1,
      blockId,
      text: "after",
    }),
  ).toMatchObject({ revision: 2 });
  expect(library().documents[0].blocks[1]).toEqual(doc.blocks[1]);
  expect(
    await run("document_delete", { documentId, revision: 1 }),
  ).toMatchObject({ reason: "document_conflict" });
  const clear = registerDocumentDraft("draft", () => ({
    databaseId: scope.databaseId,
    busy: false,
    dirty: true,
    revision: 2,
  }));
  try {
    expect(
      await run("document_append", {
        documentId,
        revision: 2,
        text: "pending",
      }),
    ).toMatchObject({ reason: "document_conflict" });
  } finally {
    clear();
  }
  expect(
    await run("document_append", { documentId, revision: 2, text: "ok" }),
  ).toMatchObject({ revision: 3 });
  expect(
    await run("document_delete", { documentId, revision: 3 }),
  ).toMatchObject({ revision: 4 });
  expect(library().documents).toHaveLength(0);
});
it("keeps all private tools off until independently enabled", () => {
  const config = { ...DEFAULT_MCP_CONFIG, skip_permission_prompts: true };
  for (const tool of [
    "vault_list",
    "vault_generate_password",
    "vault_delete_entry",
    "document_list",
    "document_append",
    "document_delete",
  ])
    expect(mcpToolExposed(config, tool)).toBe(false);
  expect(
    mcpToolExposed(
      { ...config, allow_vault_changes: true },
      "vault_generate_password",
    ),
  ).toBe(true);
  expect(
    mcpToolExposed({ ...config, allow_document_read: true }, "document_append"),
  ).toBe(false);
});

it("fills only a linked vault credential in the intended active CEF tab and returns no value", async () => {
  const { active, run, vault } = setup();
  await run("vault_generate_password", { name: "site" });
  const { id, facets } = vault().entries[0];
  const args = {
    sessionId: "web",
    credentialId: id,
    revision: 1,
    origin: "https://site.test",
  };
  const type = vi.fn(async (_secret: string, check: () => void) => check());
  const unregister = registerMcpPasswordTarget("web", {
    databaseId: "current",
    origin: args.origin,
    connectionId: "target",
    async type(resolve) {
      await resolve({
        sessionId: "web",
        type,
        dispose: vi.fn(),
        assertCurrent: vi.fn(),
      });
    },
  });
  try {
    Object.assign(active, {
      activeTabId: "web",
      connections: [{ id: "target" }],
    });
    await run("vault_fill_password", args);
    expect(type).not.toHaveBeenCalled();
    Object.assign(active, {
      connections: [
        { id: "target", credentialSource: { kind: "vault", credentialId: id } },
      ],
    });
    await run("vault_fill_password", { ...args, origin: "https://other.test" });
    expect(type).not.toHaveBeenCalled();
    expect(await run("vault_fill_password", args)).toEqual({
      status: "submitted",
    });
    expect(type).toHaveBeenCalledWith(facets.password, expect.any(Function));
  } finally {
    unregister();
  }
});

it.each([
  ["terminal-script", "pwd"],
  ["website-script", "document.title"],
  [
    "terminal-macro",
    JSON.stringify([{ command: "pwd", delayMs: 100, sendNewline: true }]),
  ],
  [
    "website-macro",
    JSON.stringify([
      { kind: "click", selector: "html > body > button:nth-of-type(1)" },
    ]),
  ],
] as const)(
  "saves and updates %s using the database library without execution",
  async (family: AutomationFamily, text) => {
    let data = emptyDatabaseAutomationLibrary();
    const automationLibrary: DatabaseAutomationApi = {
      scope,
      async read() {
        return structuredClone(data);
      },
      async compareAndSwap(_, before, next) {
        expect(before).toEqual(data);
        data = next;
      },
    };
    const run = (tool: string, args: ChannelArgs = {}) =>
      executeAutomationAction(
        { kind: "channel", tool, arguments: { family, ...args } },
        key,
        () => ({ automationLibrary, databaseScope: key }),
      );
    const created = await run("automation_create", { text, name: "Fixture" });
    expect(created.status).toBe("automation");
    const listed = await run("automation_list");
    if (!("items" in listed)) throw new Error();
    const itemId = listed.items[0].id;
    const read = await run("automation_read", { itemId });
    expect(read.status).toBe("automation");
    const edit = {
      itemId,
      expectedUpdatedAt: listed.items[0].updatedAt,
      name: "Second",
    };
    const updated = await run("automation_update", edit);
    expect(updated.status).toBe("automation");
    expect(await run("automation_delete", edit)).toMatchObject({
      reason: "automation_conflict",
    });
    if (!("items" in updated)) throw new Error();
    expect(
      await run("automation_delete", {
        itemId,
        expectedUpdatedAt: updated.items[0].updatedAt,
      }),
    ).toMatchObject({ status: "automation" });
    expect(await run("automation_list")).toMatchObject({ items: [] });
  },
);
