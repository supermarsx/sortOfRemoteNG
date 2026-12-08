import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ToastContext } from "../../contexts/ToastContext";
import {
  copySecretToClipboard,
  type CredentialClipboardKind,
} from "../../utils/security/credentialClipboard";
import {
  CredentialFailure,
  failedOutcome,
  type CredentialOutcome,
} from "../../utils/security/credentialFailure";
import { totpRemainingFailure } from "../../utils/security/totpCode";

/** How long the tick stays after a successful copy. */
const TICK_MS = 1500;

/**
 * The copy buttons of one panel. One copy at a time: a request made while a
 * write is pending is ignored, so the tick and the message always belong to
 * the write that was made.
 *
 * `copied` is the `key` of the button whose write succeeded, for 1.5 s.
 * `error` is the cause of the last failure, until the next outcome. Where the
 * app's toasts are mounted, the outcome is reported as one toast instead and
 * `error` stays null; a failure is reported that way even after unmount.
 * `copy` resolves to that outcome, or to null for an ignored request; it
 * still resolves after unmount. The value itself goes to the clipboard only:
 * it is never kept or logged here.
 *
 * Pass `expires` (Unix milliseconds) only for a one-time code. The code is
 * refused while too little of its time step is left to use it, and otherwise
 * leaves the clipboard with that step.
 */
export function useSecretCopy() {
  const toast = useContext(ToastContext)?.toast;
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const work = useRef<{
    pending: boolean;
    closed: boolean;
    tick?: ReturnType<typeof setTimeout>;
  }>({ pending: false, closed: false });

  useEffect(() => {
    const state = work.current;
    state.closed = false;
    return () => {
      state.closed = true;
      clearTimeout(state.tick);
    };
  }, []);

  const copy = useCallback(
    async (
      key: string,
      value: string,
      kind: CredentialClipboardKind,
      expires?: number,
    ): Promise<CredentialOutcome | null> => {
      const state = work.current;
      if (state.pending) return null;
      state.pending = true;
      const closing =
        expires === undefined
          ? null
          : totpRemainingFailure(expires, Date.now());
      const outcome = closing
        ? failedOutcome(new CredentialFailure(closing))
        : await copySecretToClipboard(value, kind, { expires });
      state.pending = false;
      if (state.closed) {
        // The toast outlives the panel, so a failure is still reported when
        // the panel was closed while the write was pending.
        if (!outcome.ok) toast?.error(outcome.message, 6000);
        return outcome;
      }
      clearTimeout(state.tick);
      setCopied(outcome.ok ? key : null);
      setError(outcome.ok || toast ? null : outcome.message);
      if (toast) {
        if (outcome.ok)
          toast.success(
            kind === "totpCode"
              ? "One-time code copied."
              : kind === "username"
                ? "Username copied."
                : kind === "password"
                  ? "Password copied."
                  : "Copied to secure clipboard.",
            2500,
          );
        else toast.error(outcome.message, 6000);
      }
      if (outcome.ok) state.tick = setTimeout(() => setCopied(null), TICK_MS);
      return outcome;
    },
    [toast],
  );

  return { copied, error, copy };
}
