import type {
  AutomationEntry,
  DatabaseAutomationApi,
} from "../../types/recording/automationLibrary";
import { createAutomationLibraryApi } from "../../utils/recording/automationLibrary";
import { normalizeAutomationEntry } from "../../utils/recording/automationLibraryValidation";
import { channelFailure, type ChannelAction } from "./useLiveMcpTab";

type Workspace = {
  databaseScope: string | null;
  automationLibrary?: DatabaseAutomationApi;
};
function metadata({ payload }: AutomationEntry) {
  return {
    id: payload.id,
    name: payload.name,
    updatedAt: payload.updatedAt,
    language: "language" in payload ? (payload.language ?? null) : null,
  };
}
export async function executeAutomationAction(
  { tool, arguments: a }: ChannelAction,
  scope: string | null,
  current: () => Workspace | null,
) {
  let saving = false;
  const getDatabase = () => {
    const active = current();
    const owner = active?.automationLibrary?.scope;
    if (
      !owner ||
      scope !== active?.databaseScope ||
      scope !== JSON.stringify([owner.databaseId, owner.generation])
    )
      return;
    return active.automationLibrary;
  };
  const api = createAutomationLibraryApi(getDatabase);
  try {
    const owner = getDatabase()?.scope;
    if (!owner || !a.family) return channelFailure("automation_unavailable");
    const snapshot = await api.read(
      { kind: "database", databaseId: owner.databaseId },
      a.family,
    );
    const result = {
      status: "automation",
      items: [] as ReturnType<typeof metadata>[],
      text: null,
      nextOffset: null,
    };
    if (tool === "automation_list") {
      const offset = a.offset ?? 0;
      const matches = snapshot.entries.filter((e) =>
        e.payload.name.toLowerCase().includes(a.query?.toLowerCase() ?? ""),
      );
      return {
        ...result,
        items: matches.slice(offset, offset + 50).map(metadata),
        nextOffset: matches.length > offset + 50 ? offset + 50 : null,
      };
    }
    const expected = snapshot.entries.find((e) => e.payload.id === a.itemId);
    if (tool === "automation_read" && expected) {
      const payload = expected.payload;
      const text =
        "script" in payload
          ? payload.script
          : "code" in payload
            ? payload.code
            : JSON.stringify(payload.steps);
      if (new TextEncoder().encode(text).length > 131072)
        return channelFailure("capture_failed");
      return { ...result, items: [metadata(expected)], text };
    }
    const create = tool === "automation_create";
    if (
      !create &&
      (!expected || expected.payload.updatedAt !== a.expectedUpdatedAt)
    )
      return channelFailure("automation_conflict");
    if (tool === "automation_delete" && expected) {
      saving = true;
      await api.apply(snapshot, [{ operation: "delete", expected }]);
      return result;
    }
    if (!create && tool !== "automation_update")
      return channelFailure("invalid_input");
    const original = expected?.payload;
    const name = a.name?.trim() ?? original?.name;
    if (
      !name ||
      snapshot.entries.some(
        (e) =>
          e !== expected && e.payload.name.toLowerCase() === name.toLowerCase(),
      )
    )
      return channelFailure("automation_conflict");
    const now = new Date(
      Math.max(Date.now(), original ? Date.parse(original.updatedAt) + 1 : 0),
    ).toISOString();
    const base = {
      ...(original ?? {
        id: crypto.randomUUID(),
        createdAt: now,
        description: "",
      }),
      name,
      updatedAt: now,
    };
    const body =
      a.family === "terminal-script"
        ? {
            category: "",
            osTags: [],
            language: "bash",
            ...base,
            ...(a.language ? { language: a.language } : {}),
            ...(a.text !== undefined ? { script: a.text } : {}),
          }
        : a.family === "website-script"
          ? {
              kind: "script",
              ...base,
              ...(a.language ? { language: a.language } : {}),
              ...(a.text !== undefined ? { code: a.text } : {}),
            }
          : {
              ...base,
              ...(a.family === "website-macro" ? { kind: "macro" } : {}),
              ...(a.text !== undefined ? { steps: JSON.parse(a.text) } : {}),
            };
    const entry = normalizeAutomationEntry({ family: a.family, payload: body });
    saving = true;
    const saved = await api.apply(snapshot, [
      { operation: "put", entry, expected },
    ]);
    const item = saved.entries.find((e) => e.payload.id === entry.payload.id);
    if (!item) return channelFailure("automation_save_unconfirmed");
    return { ...result, items: [metadata(item)] };
  } catch {
    return channelFailure(
      saving ? "automation_save_unconfirmed" : "automation_unavailable",
    );
  } finally {
    api.invalidateReviews();
  }
}
