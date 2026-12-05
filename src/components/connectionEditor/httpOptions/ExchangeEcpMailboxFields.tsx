import { useState } from "react";
import { Checkbox } from "../../ui/forms";
import {
  MAX_ECP_MAILBOXES,
  MAX_ECP_MAILBOX_NAME,
  normalizeExchangeEcpMailboxes,
} from "../../../utils/connection/exchangeEcpProfile";
import type {
  ExchangeEcpMailbox,
  HttpApplicationSettings,
} from "../../../types/connection/connection";
import type { Mgr } from "./types";

export default function ExchangeEcpMailboxFields({ mgr }: { mgr: Mgr }) {
  const application = mgr.formData.httpApplication;
  const entries = Array.isArray(application?.exchangeEcpMailboxes)
    ? application.exchangeEcpMailboxes
    : [];
  const [draft, setDraft] = useState<
    (ExchangeEcpMailbox & { index: number }) | null
  >(null);
  const update = (patch: Partial<HttpApplicationSettings>) =>
    mgr.setFormData((previous) =>
      previous.httpApplication?.id === "exchange-ecp"
        ? {
            ...previous,
            httpApplication: { ...previous.httpApplication, ...patch },
          }
        : previous,
    );
  const next = draft
    ? normalizeExchangeEcpMailboxes(
        draft.index < 0
          ? [...entries, draft]
          : entries.map((row, index) => (index === draft.index ? draft : row)),
      )
    : undefined;
  return (
    <fieldset className="max-w-xl space-y-3">
      <legend className="text-sm font-medium">Exchange mailboxes</legend>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={application?.exchangeEcpAskMailbox === true}
          onChange={(checked) =>
            update({ exchangeEcpAskMailbox: checked || undefined })
          }
        />
        Ask which mailbox to open
      </label>
      <p className="text-xs text-[var(--color-textMuted)]">
        In the native browser, choose a mailbox after ECP opens. Mailboxes open
        in Outlook on the web with the signed-in account’s permissions.
      </p>
      {entries.map((entry, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 break-words">
            {entry?.name} ({entry?.address})
          </span>
          <button
            type="button"
            className="sor-btn sor-btn-secondary"
            disabled={draft !== null}
            aria-label={`Edit mailbox ${index + 1}`}
            onClick={() =>
              setDraft({
                name: entry?.name ?? "",
                address: entry?.address ?? "",
                index,
              })
            }
          >
            Edit
          </button>
          <button
            type="button"
            className="sor-btn sor-btn-secondary"
            disabled={draft !== null}
            aria-label={`Remove mailbox ${index + 1}`}
            onClick={() =>
              update({
                exchangeEcpMailboxes: entries.filter((_, i) => i !== index),
              })
            }
          >
            Remove
          </button>
        </div>
      ))}
      {draft ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-36 flex-1 text-xs">
            Friendly name
            <input
              className="sor-form-input"
              maxLength={MAX_ECP_MAILBOX_NAME}
              value={draft.name}
              onChange={(event) =>
                setDraft({ ...draft, name: event.target.value })
              }
            />
          </label>
          <label className="min-w-44 flex-1 text-xs">
            Mailbox address
            <input
              className="sor-form-input"
              inputMode="email"
              autoComplete="off"
              maxLength={254}
              value={draft.address}
              onChange={(event) =>
                setDraft({ ...draft, address: event.target.value })
              }
            />
          </label>
          <button
            type="button"
            className="sor-btn sor-btn-primary"
            disabled={!next}
            onClick={() => {
              if (!next) return;
              update({ exchangeEcpMailboxes: next });
              setDraft(null);
            }}
          >
            Save mailbox
          </button>
          <button
            type="button"
            className="sor-btn sor-btn-secondary"
            onClick={() => setDraft(null)}
          >
            Cancel
          </button>
          {!next && (draft.address || draft.name) && (
            <p className="basis-full text-xs text-[var(--color-textMuted)]">
              Enter a friendly name and a unique mailbox email address.
            </p>
          )}
        </div>
      ) : (
        <button
          type="button"
          className="sor-btn sor-btn-secondary"
          disabled={entries.length >= MAX_ECP_MAILBOXES}
          onClick={() => setDraft({ name: "", address: "", index: -1 })}
        >
          Add mailbox
        </button>
      )}
    </fieldset>
  );
}
