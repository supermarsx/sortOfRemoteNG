import { Mail } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Checkbox, Select } from "../../ui/forms";
import { PopoverSurface } from "../../ui/overlays/PopoverSurface";
import { OriginToolbarPopover } from "./OriginCredentialControls";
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
  canOpen: boolean;
  page: string;
  mailboxes: ExchangeMailbox[];
  onRemember?: (mailbox: ExchangeMailbox) => Promise<void>;
  onOpen: (address: string) => void;
  assertOwner: () => void;
  onOverlayChange: (open: boolean) => void;
}

export default function OriginExchangeMailbox({
  ask,
  rememberByDefault,
  stayLabel,
  ready,
  canOpen,
  page,
  mailboxes,
  onRemember,
  onOpen,
  assertOwner,
  onOverlayChange,
}: Props) {
  const [selected, setSelected] = useState("");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [rememberOverride, setRememberOverride] = useState<boolean>();
  const remember = !!onRemember && (rememberOverride ?? rememberByDefault);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState("");
  const [portalContainer, setPortalContainer] =
    useState<HTMLFormElement | null>(null);
  const activePage = useRef<string | null>(null);
  const generation = useRef(0);

  useLayoutEffect(() => {
    activePage.current = ready ? page : null;
    return () => {
      activePage.current = null;
    };
  }, [ready, page]);
  const onOpenChange = useCallback((open: boolean) => {
    if (open) return;
    generation.current += 1;
    setAddress("");
    setName("");
    setRememberOverride(undefined);
    setSelected("");
    setError("");
  }, []);

  const submit = async (dismiss: () => void) => {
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
    const submitted = generation.current;
    try {
      if (!selected && remember && onRemember) {
        await onRemember({ address: mailbox, name: name.trim() });
      }
      if (activePage.current !== page || generation.current !== submitted)
        return;
      onOpen(mailbox);
      dismiss();
    } catch {
      if (activePage.current === page && generation.current === submitted) {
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
    <div className={ready ? "contents" : "hidden"}>
      <OriginToolbarPopover
        label="Choose mailbox"
        icon={<Mail size={16} aria-hidden="true" />}
        eligible={ready}
        canOpen={canOpen}
        scope={page}
        autoOpen={ask}
        assertOwner={assertOwner}
        onOverlayChange={onOverlayChange}
        onOpenChange={onOpenChange}
      >
        {({ anchorRef, panelRef, onClose }) => (
          <PopoverSurface
            isOpen
            anchorRef={anchorRef}
            onClose={onClose}
            offset={4}
            closeOnEscape={false}
          >
            <section
              ref={panelRef}
              role="dialog"
              aria-label="Switch mailbox"
              aria-modal={false}
              className="sor-popover-panel sor-popover-panel-strong w-72 max-w-[calc(100vw-1rem)] text-[var(--color-text)]"
            >
              <h2 className="px-3 pt-2.5 text-sm font-semibold">
                Switch mailbox
              </h2>
              <form
                ref={setPortalContainer}
                aria-label="Choose Exchange mailbox"
                aria-busy={busy}
                className="grid max-h-[calc(100dvh-3.5rem)] gap-2 overflow-y-auto p-3 text-xs"
                onSubmit={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void submit(onClose);
                }}
              >
                {mailboxes.length > 0 && (
                  <label className="grid min-w-0 gap-1">
                    Saved mailbox
                    <Select
                      label="Saved mailbox"
                      variant="form-sm"
                      value={selected}
                      disabled={busy}
                      onChange={(value) => {
                        setSelected(value);
                        setError("");
                      }}
                      options={[
                        { value: "", label: "Enter another address" },
                        ...mailboxes.map(({ name, address }) => ({
                          value: address,
                          label: `${name} (${address})`,
                        })),
                      ]}
                      searchable
                      searchPlaceholder="Search saved mailboxes"
                      portalContainer={portalContainer}
                    />
                  </label>
                )}
                {!selected && (
                  <>
                    <label className="grid gap-1">
                      Mailbox address
                      <input
                        className="sor-form-input-sm w-full"
                        type="email"
                        placeholder="name@example.com"
                        data-popover-initial-focus
                        autoComplete="off"
                        maxLength={254}
                        value={address}
                        disabled={busy}
                        onChange={(event) => {
                          setAddress(event.target.value);
                          setError("");
                        }}
                      />
                    </label>
                    {onRemember && (
                      <label className="flex items-center gap-2 text-[var(--color-textSecondary)]">
                        <Checkbox
                          checked={remember}
                          disabled={busy}
                          onChange={setRememberOverride}
                        />
                        Remember this mailbox
                      </label>
                    )}
                    {onRemember && remember && (
                      <label className="grid gap-1">
                        Friendly name
                        <input
                          className="sor-form-input-sm w-full"
                          maxLength={MAX_EXCHANGE_MAILBOX_NAME}
                          value={name}
                          disabled={busy}
                          onChange={(event) => {
                            setName(event.target.value);
                            setError("");
                          }}
                        />
                      </label>
                    )}
                  </>
                )}
                {error && (
                  <span role="alert" className="text-error">
                    {error}
                  </span>
                )}
                <div className="flex flex-wrap justify-end gap-2 pt-1">
                  <button
                    type="button"
                    className="sor-btn sor-btn-secondary sor-btn-sm"
                    onClick={onClose}
                  >
                    {stayLabel}
                  </button>
                  <button
                    type="submit"
                    className="sor-btn sor-btn-primary sor-btn-sm"
                    disabled={busy}
                  >
                    {busy ? "Saving…" : "Open mailbox"}
                  </button>
                </div>
              </form>
            </section>
          </PopoverSurface>
        )}
      </OriginToolbarPopover>
    </div>
  );
}
