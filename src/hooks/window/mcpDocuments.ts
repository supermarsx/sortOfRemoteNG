import type { Connection } from "../../types/connection/connection";
import type {
  DatabaseDocument,
  DatabaseDocumentStore,
  DocumentBlock,
  DocumentRichTextNode,
} from "../../types/documents/document";
import { hasPendingDocumentDraft } from "../../utils/documents/documentDrafts";
import {
  createDocumentService,
  createEmptyDocument,
} from "../../utils/documents/documentService";
import { generateId } from "../../utils/core/id";
import { channelFailure, type ChannelAction } from "./useLiveMcpTab";

type Workspace = {
  databaseScope: string | null;
  documents?: DatabaseDocumentStore;
  connections: readonly Connection[];
};
const row = ({ id, name, parentFolderId, updatedAt }: DatabaseDocument) => ({
  id,
  name,
  parentFolderId,
  updatedAt,
});
const editable = (b: DocumentBlock) =>
  b.type === "markdown" || b.type === "note" || b.type === "mermaid";
function plain(node: DocumentRichTextNode): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  return (node.content ?? []).map(plain).join(node.type === "doc" ? "\n" : "");
}
function readBlocks(doc: DatabaseDocument, offset: number) {
  const blocks: { id: string; format: string; text: string }[] = [];
  let omitted = 0;
  let count = 0,
    chars = 0;
  for (const block of doc.blocks) {
    const text =
      block.type === "rich-text"
        ? plain(block.content)
        : editable(block) && "text" in block
          ? block.text
          : null;
    if (text === null) {
      omitted++;
      continue;
    }
    // Chunk by Unicode scalar so pagination never splits a surrogate pair.
    const points = Array.from(text);
    for (let i = 0; i < Math.max(1, points.length); i += 32768) {
      if (count++ < offset) continue;
      const chunk = points.slice(i, i + 32768);
      if (blocks.length === 20 || chars + chunk.length > 32768)
        return { blocks, omitted, nextOffset: count - 1 };
      blocks.push({ id: block.id, format: block.type, text: chunk.join("") });
      chars += chunk.length;
    }
  }
  return { blocks, omitted, nextOffset: null };
}

export async function executeDocumentAction(
  { tool, arguments: a }: ChannelAction,
  scope: string | null,
  current: () => Workspace | null,
) {
  let saving = false;
  const service = createDocumentService(() => {
    const active = current();
    const owner = active?.documents?.scope;
    if (
      !owner ||
      owner.kind === "app" ||
      scope !== active?.databaseScope ||
      scope !== JSON.stringify([owner.databaseId, owner.generation])
    )
      return;
    return active.documents;
  });
  try {
    const owner = current()?.documents?.scope;
    if (!owner) return channelFailure("document_unavailable");
    const review = await service.read(owner);
    const { data } = review;
    const { documents, revision } = data;
    const result = {
      status: "documents",
      revision,
      documents: [] as ReturnType<typeof row>[],
      blocks: [],
      omitted: 0,
      nextOffset: null,
    };
    const offset = a.offset ?? 0;
    if (tool === "document_list") {
      const matches = documents.filter((doc) =>
        doc.name.toLowerCase().includes(a.query?.trim().toLowerCase() ?? ""),
      );
      return {
        ...result,
        documents: matches.slice(offset, offset + 50).map(row),
        nextOffset: matches.length > offset + 50 ? offset + 50 : null,
      };
    }
    const create = tool === "document_create";
    const doc = create
      ? createEmptyDocument(a.name?.trim(), a.folderId)
      : documents.find((d) => d.id === a.documentId);
    if (!doc) return channelFailure("document_not_found");
    if (tool === "document_read")
      return { ...result, documents: [row(doc)], ...readBlocks(doc, offset) };
    if (
      hasPendingDocumentDraft(owner.databaseId) ||
      (!create && a.revision !== revision)
    )
      return channelFailure("document_conflict");
    if (
      a.folderId != null &&
      !current()?.connections.some((c) => c.id === a.folderId && c.isGroup)
    )
      return channelFailure("document_not_found");
    const next = { ...doc, updatedAt: new Date().toISOString() };
    switch (tool) {
      case "document_create":
      case "document_append":
        if (a.text !== undefined)
          next.blocks = [
            ...doc.blocks,
            { id: generateId(), type: a.format ?? "markdown", text: a.text },
          ];
        break;
      case "document_update_block":
      case "document_delete_block": {
        const target = doc.blocks.find((b) => b.id === a.blockId);
        if (!target || !editable(target))
          return channelFailure("document_not_found");
        next.blocks =
          tool === "document_delete_block"
            ? doc.blocks.filter((b) => b !== target)
            : doc.blocks.map((b) =>
                b === target ? { ...b, text: a.text! } : b,
              );
        break;
      }
      case "document_rename":
        next.name = a.name!.trim();
        break;
      case "document_move":
        next.parentFolderId = a.folderId ?? null;
        break;
      case "document_delete":
        break;
      default:
        return channelFailure("invalid_input");
    }
    const remove = tool === "document_delete";
    if (
      !remove &&
      documents.some(
        (d) =>
          d.id !== next.id &&
          d.parentFolderId === next.parentFolderId &&
          d.name.toLowerCase() === next.name.toLowerCase(),
      ) &&
      (create || tool === "document_rename" || tool === "document_move")
    )
      return channelFailure("document_conflict");
    const replacement = create
      ? [...documents, next]
      : remove
        ? documents.filter((d) => d !== doc)
        : documents.map((d) => (d === doc ? next : d));
    saving = true;
    await service.apply(review, {
      ...data,
      revision: revision + 1,
      documents: replacement,
    });
    return {
      ...result,
      revision: revision + 1,
      documents: remove ? [] : [row(next)],
    };
  } catch {
    return channelFailure(
      saving ? "document_save_unconfirmed" : "document_unavailable",
    );
  } finally {
    service.clear();
  }
}
