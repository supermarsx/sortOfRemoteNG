import { useState } from "react";
import { Checkbox } from "../../ui/forms";
import {
  MAX_EXCHANGE_MAILBOXES,
  MAX_EXCHANGE_MAILBOX_NAME,
  exchangeMailboxFields,
  normalizeExchangeMailboxOrder,
  normalizeExchangeMailboxes,
  orderExchangeMailboxes,
} from "../../../utils/connection/exchangeMailboxPicker";
import type {
  ExchangeMailbox,
  HttpApplicationSettings,
} from "../../../types/connection/connection";
import type { Mgr } from "./types";

export default function ExchangeMailboxPickerFields({ mgr }: { mgr: Mgr }) {
  const application = mgr.formData.httpApplication;
  const fields = exchangeMailboxFields(application?.id);
  const [draft, setDraft] = useState<
    (ExchangeMailbox & { index: number }) | null
  >(null);
  if (!application || !fields) return null;
  const stored = application[fields.list];
  const entries = Array.isArray(stored) ? stored : [];
  const order =
    normalizeExchangeMailboxOrder(application.exchangeMailboxOrder) ?? "saved";
  const update = (patch: Partial<HttpApplicationSettings>) =>
    mgr.setFormData((previous) =>
      previous.httpApplication?.id === application.id
        ? {
            ...previous,
            httpApplication: { ...previous.httpApplication, ...patch },
          }
        : previous,
    );
  const moveMailbox = (from: number, to: number) => {
    const reordered = [...entries];
    [reordered[from], reordered[to]] = [reordered[to], reordered[from]];
    update({ [fields.list]: reordered });
  };
  const next = draft
    ? normalizeExchangeMailboxes(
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
          checked={application[fields.ask] === true}
          onChange={(checked) => update({ [fields.ask]: checked || undefined })}
        />
        Ask which mailbox to open
      </label>
      <p className="text-xs text-[var(--color-textMuted)]">
        Choose a mailbox after signing in through the native browser. The
        signed-in account needs permission to open the selected mailbox.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={application.exchangeRememberMailbox === true}
          onChange={(checked) =>
            update({ exchangeRememberMailbox: checked || undefined })
          }
        />
        Remember new mailboxes by default
      </label>
      <label className="block max-w-56 text-sm">
        Order by
        <select
          className="sor-form-input"
          value={order}
          onChange={(event) =>
            update({
              exchangeMailboxOrder: normalizeExchangeMailboxOrder(
                event.target.value,
              ),
            })
          }
        >
          <option value="saved">Saved order</option>
          <option value="name">Friendly name</option>
          <option value="address">Email address</option>
        </select>
      </label>
      {orderExchangeMailboxes(
        entries.map((entry, index) => ({ ...entry, index })),
        order,
      ).map(({ name, address, index }) => (
        <div key={index} className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 break-words">
            {name} ({address})
          </span>
          {order === "saved" && entries.length > 1 && (
            <>
              <button
                type="button"
                className="sor-btn sor-btn-secondary"
                disabled={draft !== null || index === 0}
                aria-label={`Move mailbox ${index + 1} up`}
                onClick={() => moveMailbox(index, index - 1)}
              >
                Move up
              </button>
              <button
                type="button"
                className="sor-btn sor-btn-secondary"
                disabled={draft !== null || index === entries.length - 1}
                aria-label={`Move mailbox ${index + 1} down`}
                onClick={() => moveMailbox(index, index + 1)}
              >
                Move down
              </button>
            </>
          )}
          <button
            type="button"
            className="sor-btn sor-btn-secondary"
            disabled={draft !== null}
            aria-label={`Edit mailbox ${index + 1}`}
            onClick={() =>
              setDraft({
                name: name ?? "",
                address: address ?? "",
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
                [fields.list]: entries.filter((_, i) => i !== index),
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
              maxLength={MAX_EXCHANGE_MAILBOX_NAME}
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
              update({ [fields.list]: next });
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
          disabled={entries.length >= MAX_EXCHANGE_MAILBOXES}
          onClick={() => setDraft({ name: "", address: "", index: -1 })}
        >
          Add mailbox
        </button>
      )}
    </fieldset>
  );
}
