import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Checkbox, Select } from "../../ui/forms";
import type { ExchangeMailbox } from "../../../types/connection/connection";
import { MAX_EXCHANGE_MAILBOX_NAME } from "../../../utils/connection/exchangeMailboxPicker";
import {
  EXCHANGE_OWA_MAILBOX_ERROR,
  normalizeExchangeOwaMailbox,
} from "../../../utils/connection/exchangeOwaProfile";

interface Props {
  ask: boolean;
  rememberByDefault: boolean;
  stayLabel: string;
  ready: boolean;
  page: string;
  mailboxes: ExchangeMailbox[];
  onRemember?: (mailbox: ExchangeMailbox) => Promise<void>;
  onOpen: (address: string) => void;
}

export default function OriginExchangeMailbox({
  ask,
  rememberByDefault,
  stayLabel,
  ready,
  page,
  mailboxes,
  onRemember,
  onOpen,
}: Props) {
  const prompted = useRef(false);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [rememberOverride, setRememberOverride] = useState<boolean>();
  const remember = !!onRemember && (rememberOverride ?? rememberByDefault);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState("");
  const activePage = useRef<string | null>(null);

  useLayoutEffect(() => {
    activePage.current = ready ? page : null;
    return () => {
      activePage.current = null;
    };
  }, [ready, page]);
  useEffect(() => {
    if (ask && ready && !prompted.current) {
      prompted.current = true;
      setOpen(true);
    }
  }, [ask, ready]);

  const dismiss = () => {
    setOpen(false);
    setAddress("");
    setName("");
    setRememberOverride(undefined);
    setSelected("");
    setError("");
  };

  if (!ready) return null;
  if (!open) {
    return (
      <button
        type="button"
        className="sor-btn sor-btn-secondary"
        onClick={() => setOpen(true)}
      >
        Choose mailbox
      </button>
    );
  }

  const submit = async () => {
    if (saving.current) return;
    const saved = mailboxes.find((entry) => entry.address === selected);
    const mailbox = saved?.address ?? normalizeExchangeOwaMailbox(address);
    if (!mailbox || (selected && !saved)) {
      setError(EXCHANGE_OWA_MAILBOX_ERROR);
      return;
    }
    if (!selected && remember && !name.trim()) {
      setError("Enter a friendly name to remember this mailbox.");
      return;
    }
    setError("");
    saving.current = true;
    setBusy(true);
    try {
      if (!selected && remember && onRemember) {
        await onRemember({ address: mailbox, name: name.trim() });
      }
      if (activePage.current !== page) return;
      onOpen(mailbox);
      dismiss();
    } catch {
      if (activePage.current === page) {
        setError(
          "Could not save or open the mailbox. Check the connection and try again.",
        );
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  return (
    <form
      aria-label="Choose Exchange mailbox"
      className="flex shrink-0 flex-wrap items-end gap-2 border-b border-[var(--color-border)] p-2 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {mailboxes.length > 0 && (
        <label className="block min-w-48 max-w-full">
          Saved mailbox
          <Select
            label="Saved mailbox"
            variant="form"
            value={selected}
            disabled={busy}
            onChange={setSelected}
            options={[
              { value: "", label: "Enter another address" },
              ...mailboxes.map(({ name, address }) => ({
                value: address,
                label: `${name} (${address})`,
              })),
            ]}
            searchable
            searchPlaceholder="Search saved mailboxes"
          />
        </label>
      )}
      {!selected && (
        <>
          <label>
            Mailbox address
            <input
              className="sor-form-input block"
              type="email"
              autoComplete="off"
              maxLength={254}
              value={address}
              disabled={busy}
              onChange={(event) => setAddress(event.target.value)}
            />
          </label>
          {onRemember && (
            <label className="flex items-center gap-1">
              <Checkbox
                checked={remember}
                disabled={busy}
                onChange={setRememberOverride}
              />
              Remember this mailbox
            </label>
          )}
          {onRemember && remember && (
            <label>
              Friendly name
              <input
                className="sor-form-input block"
                maxLength={MAX_EXCHANGE_MAILBOX_NAME}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
          )}
        </>
      )}
      <button type="submit" className="sor-btn sor-btn-primary" disabled={busy}>
        {busy ? "Saving…" : "Open mailbox"}
      </button>
      <button
        type="button"
        className="sor-btn sor-btn-secondary"
        disabled={busy}
        onClick={dismiss}
      >
        {stayLabel}
      </button>
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
    </form>
  );
}
