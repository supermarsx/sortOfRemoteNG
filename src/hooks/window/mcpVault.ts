import { getMcpPasswordTarget } from "./mcpPasswordTarget";
import { connectionCredentialAccounts } from "../../utils/security/connectionCredentialAccounts";
import type { Connection } from "../../types/connection/connection";
import type {
  DatabaseCredentialVaultApi,
  DatabaseCredentialMetadata,
  DatabaseCredentialFacets,
} from "../../types/security/databaseCredentialVault";
import {
  credentialVaultAssignments,
  credentialVaultUsage,
} from "../../utils/security/credentialVaultUsage";
import {
  databaseCredentialMetadata,
  normalizeDatabaseCredentialEntry,
} from "../../utils/security/databaseCredentialVault";
import {
  DEFAULT_PASSWORD_OPTIONS,
  generatePassword,
} from "../../utils/security/passwordGenerator";
import { channelFailure, type ChannelAction } from "./useLiveMcpTab";

type Workspace = {
  activeTabId?: string | null;
  databaseScope: string | null;
  vault?: DatabaseCredentialVaultApi;
  connections: readonly Connection[];
};
const metadata = ({
  id,
  name,
  availableFacets,
  updatedAt,
  tags,
}: DatabaseCredentialMetadata) => ({
  id,
  name,
  availableFacets,
  updatedAt,
  tags: tags ?? [],
});

export async function executeVaultAction(
  { tool, arguments: a }: ChannelAction,
  scope: string | null,
  current: () => Workspace | null,
  automatic = true,
) {
  let saving = false;
  try {
    const vault = current()?.vault;
    const valid = () => {
      const active = current();
      const owner = active?.vault?.scope;
      return (
        !!owner &&
        scope === active?.databaseScope &&
        scope === JSON.stringify([owner.databaseId, owner.generation])
      );
    };
    if (!vault?.scope || !valid()) return channelFailure("vault_unavailable");
    const snapshot = await vault.list(vault.scope);
    if (!valid()) return channelFailure("vault_unavailable");
    const { entries, revision } = snapshot;
    const result = {
      status: "vault",
      revision,
      entries: [] as ReturnType<typeof metadata>[],
      references: [] as {
        connectionId: string;
        name: string;
        protocol: string;
      }[],
      more: false,
    };
    if (tool === "vault_list") {
      const query = a.query?.trim().toLowerCase() ?? "";
      const matches = entries.filter((row) =>
        [row.name, ...(row.tags ?? [])].some((label) =>
          label.toLowerCase().includes(query),
        ),
      );
      const start = a.offset ?? 0;
      return {
        ...result,
        entries: matches.slice(start, start + 50).map(metadata),
        more: matches.length > start + 50,
      };
    }
    const original = entries.find((row) => row.id === a.credentialId);
    if (!original && tool !== "vault_generate_password")
      return channelFailure("vault_not_found");
    if (tool === "vault_get_metadata" && original)
      return { ...result, entries: [metadata(original)] };
    if (tool === "vault_list_references" && original) {
      const refs =
        credentialVaultAssignments(current()!.connections, []).get(
          original.id,
        ) ?? [];
      return {
        ...result,
        references: refs
          .slice(0, 100)
          .map(({ connectionId, name, protocol }) => ({
            connectionId,
            name,
            protocol,
          })),
        more: refs.length > 100,
      };
    }
    if (original && revision !== a.revision)
      return channelFailure("vault_conflict");
    if (tool === "vault_fill_password" && original) {
      if (
        !a.sessionId ||
        !a.origin ||
        !original.availableFacets.includes("password")
      )
        return channelFailure("invalid_input");
      const target = getMcpPasswordTarget(a.sessionId);
      if (
        !target ||
        target.origin !== a.origin ||
        target.databaseId !== vault.scope.databaseId
      )
        return channelFailure("tab_unavailable");
      const check = () => {
        const active = current();
        const connection = active?.connections.find(
          (c) => c.id === target.connectionId,
        );
        if (
          !valid() ||
          active?.activeTabId !== a.sessionId ||
          !connection ||
          document.hidden ||
          (automatic &&
            !connectionCredentialAccounts(connection).some(
              (c) => c.credentialId === original.id,
            ))
        )
          throw new Error();
      };
      check();
      let attempted = false,
        completed = false;
      try {
        await target.type(async (field) => {
          check();
          field.assertCurrent();
          if (field.sessionId !== a.sessionId) throw new Error();
          const { password } = await vault.resolve(snapshot, original.id, [
            "password",
          ]);
          check();
          field.assertCurrent();
          if (!password) throw new Error();
          attempted = true;
          await field.type(password, check);
          completed = true;
        });
      } catch {
        /* Return only a fixed receipt. */
      }
      return completed
        ? { status: "submitted" }
        : channelFailure(attempted ? "delivery_unconfirmed" : "capture_failed");
    }
    if (tool === "vault_delete_entry" && original) {
      if (credentialVaultUsage(current()!.connections).get(original.id))
        return channelFailure("vault_in_use");
      saving = true;
      await vault.compareAndSwap(snapshot, [
        { operation: "delete", id: original.id },
      ]);
      return { ...result, revision: revision + 1 };
    }
    const create =
      tool === "vault_generate_password" || tool === "vault_create_similar";
    if (
      !create &&
      tool !== "vault_update_entry" &&
      tool !== "vault_rotate_password"
    )
      return channelFailure("invalid_input");
    const name = a.name?.trim() ?? original?.name;
    if (!name) return channelFailure("invalid_input");
    if (
      (create || a.name !== undefined) &&
      entries.some(
        (row) =>
          (create || row.id !== original?.id) &&
          row.name.trim().toLowerCase() === name.toLowerCase(),
      )
    )
      return channelFailure("vault_conflict");
    let facets: DatabaseCredentialFacets = {};
    if (original) {
      const keys = create
        ? original.availableFacets.filter(
            (k) => k === "username" || k === "domain",
          )
        : original.availableFacets;
      if (keys.length)
        facets = await vault.resolve(snapshot, original.id, keys);
    }
    if (!valid()) return channelFailure("vault_unavailable");
    if (a.username !== undefined) facets.username = a.username;
    if (a.domain !== undefined) facets.domain = a.domain;
    if (create || tool === "vault_rotate_password")
      facets.password = generatePassword({
        ...DEFAULT_PASSWORD_OPTIONS,
        length: a.length ?? 32,
        symbols: a.symbols ?? true,
      });
    const now = new Date().toISOString();
    const entry = normalizeDatabaseCredentialEntry({
      id: create ? crypto.randomUUID() : original!.id,
      name,
      createdAt: create ? now : original!.createdAt,
      updatedAt: now,
      tags: a.tags ?? original?.tags ?? [],
      facets,
    });
    saving = true;
    await vault.compareAndSwap(snapshot, [{ operation: "put", entry }]);
    if (!valid()) return channelFailure("vault_save_unconfirmed");
    return {
      ...result,
      revision: revision + 1,
      entries: [metadata(databaseCredentialMetadata(entry))],
    };
  } catch {
    // Native errors may contain private storage details. Never echo or replay writes.
    return channelFailure(
      saving ? "vault_save_unconfirmed" : "vault_unavailable",
    );
  }
}
