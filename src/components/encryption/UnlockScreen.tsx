/**
 * Fully blocking unlock overlay shown at app start when the master
 * encryption key exists on disk but the in-memory state is locked.
 *
 * Mounted by `App.tsx` (Phase 5b). Self-dismisses when
 * `status.unlocked` becomes true — either because the user typed the
 * right password, the vault delivered the key silently, or another
 * window broadcast its unlock event.
 *
 * Locale-aware: the screen renders before encrypted settings have
 * been loaded, so it cannot rely on the i18n catalogue (it lives in
 * settings.enc). It uses native browser locale APIs for date/number
 * formatting and ships its labels in English with a hook for the
 * caller to override per language.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  ShieldCheck,
  Timer,
  Unlock,
} from "lucide-react";
import { useEncryption } from "../../hooks/settings/useEncryption";
import type { UnlockResult } from "../../types/encryption/encryption";
import { describeStorage } from "../../types/encryption/encryption";
import { shouldShowUnlockScreen } from "./unlockScreenVisibility";
import { useUnlockIsolation } from "./useUnlockIsolation";
import { MasterKeyRecoveryPanel } from "./MasterKeyRecoveryPanel";

interface UnlockScreenProps {
  /** Called once the state is unlocked. Optional — the overlay
   *  hides itself based on `shouldShowUnlockScreen(status)` so the
   *  caller doesn't actually need to render-gate anything. Use this
   *  hook when the caller wants to run a side-effect (toast, audit
   *  log, focus restore) on unlock. */
  onUnlocked?: () => void;
  /** Optional label override, e.g. translated strings supplied by the
   *  caller. Falls back to English defaults. */
  labels?: Partial<Labels>;
}

interface Labels {
  title: string;
  vaultUnlocking: string;
  vaultUnlockButton: string;
  vaultUnlockNotice: string;
  passwordPrompt: string;
  passwordPlaceholder: string;
  unlockButton: string;
  showPassword: string;
  hidePassword: string;
  wrongPassword: string;
  cooldownNotice: string;
  cooldownSeconds: string;
  needsSetup: string;
  vaultUnavailable: string;
  storageLabel: string;
  vaultBackendLabel: string;
}

const DEFAULT_LABELS: Labels = {
  title: "Encrypted storage is locked",
  vaultUnlocking: "Unlocking from your OS vault…",
  vaultUnlockButton: "Unlock from OS vault",
  vaultUnlockNotice:
    "Uses your current OS session's vault access. This is not a separate master-password challenge.",
  passwordPrompt:
    "Enter your master password to decrypt application data on disk.",
  passwordPlaceholder: "Master password",
  unlockButton: "Unlock",
  showPassword: "Show password",
  hidePassword: "Hide password",
  wrongPassword: "Wrong password. Try again.",
  cooldownNotice: "Too many failed attempts. Try again in {seconds}.",
  cooldownSeconds: "{seconds}s",
  needsSetup:
    "No master key found. Set up encryption from Settings → Security.",
  vaultUnavailable:
    "Your OS doesn't expose a usable vault and no password wrap was found.",
  storageLabel: "Key storage",
  vaultBackendLabel: "Vault backend",
};

function formatCooldown(
  template: string,
  secondsTemplate: string,
  ms: number,
): string {
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const display =
    minutes > 0
      ? `${minutes}m ${seconds.toString().padStart(2, "0")}s`
      : secondsTemplate.replace("{seconds}", seconds.toString());
  return template.replace("{seconds}", display);
}

export const UnlockScreen: React.FC<UnlockScreenProps> = ({
  onUnlocked,
  labels: labelOverrides,
}) => {
  const enc = useEncryption("unlock");
  const labels: Labels = useMemo(
    () => ({ ...DEFAULT_LABELS, ...(labelOverrides ?? {}) }),
    [labelOverrides],
  );
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<UnlockResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Same-profile recovery is separate from the destructive replacement importer.
  const [importExpanded, setImportExpanded] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const operationBusy = useRef(false);
  const wasUnlocked = useRef(false);
  const onUnlockedRef = useRef(onUnlocked);
  const busy = submitting || importBusy || enc.loading;

  const status = enc.status;
  const isolationRef = useRef<HTMLDivElement | null>(null);
  const isolateKeyboard = useUnlockIsolation(
    isolationRef,
    shouldShowUnlockScreen(status),
  );
  const lockout = enc.lockout;
  const remainingMs = lockout?.remainingCooldownMs ?? 0;
  const cooldownActive = remainingMs > 0;

  const passwordMode = !!status?.passwordWrapPresent;

  // Startup vault loading belongs to the native startup path. Never
  // automatically undo a manual/idle lock when this overlay appears.
  useEffect(() => {
    onUnlockedRef.current = onUnlocked;
  }, [onUnlocked]);

  // Auto-dismiss the instant the state flips to unlocked, regardless of
  // which window or method triggered it.
  useEffect(() => {
    if (!status) return;
    if (status.unlocked && !status.criticalKeyFailure && !wasUnlocked.current) {
      wasUnlocked.current = true;
      setPassword("");
      setShowPassword(false);
      setLastResult(null);
      setError(null);
      onUnlockedRef.current?.();
    } else if (!status.unlocked || status.criticalKeyFailure) {
      wasUnlocked.current = false;
    }
  }, [status]);

  const handleSubmit = async () => {
    if (
      operationBusy.current ||
      busy ||
      cooldownActive ||
      (passwordMode && password.length === 0)
    )
      return;
    operationBusy.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = passwordMode
        ? await enc.unlock(password)
        : await enc.unlock();
      setLastResult(result);
      if (result === "vault-unavailable") setError(labels.vaultUnavailable);
      if (result === "needs-setup")
        setError(
          "The master key is unavailable. Recover the existing key before continuing.",
        );
      if (result === "password-required") setError(labels.passwordPrompt);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPassword("");
      setShowPassword(false);
      operationBusy.current = false;
      setSubmitting(false);
    }
  };

  // Suppress the overlay entirely when the criteria aren't met. This
  // covers (a) status still loading, (b) status null (non-Tauri),
  // (c) state already unlocked, (d) no master key on disk.
  if (!shouldShowUnlockScreen(status)) {
    return null;
  }

  return (
    <div
      ref={isolationRef}
      tabIndex={-1}
      onKeyDown={isolateKeyboard}
      onKeyUp={isolateKeyboard}
      onKeyPress={isolateKeyboard}
      role="dialog"
      aria-modal="true"
      aria-labelledby="unlock-screen-title"
      data-testid="encryption-unlock-screen"
      className="fixed inset-0 z-[2147483647] flex items-center justify-center bg-black/85 backdrop-blur-sm"
    >
      <div className="bg-[var(--color-surface)] rounded-xl p-6 max-w-md w-full mx-4 max-h-[calc(100dvh-2rem)] overflow-y-auto border border-[var(--color-border)] shadow-2xl">
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-lg bg-warning/15 text-warning">
            <Lock className="w-5 h-5" />
          </div>
          <h2
            id="unlock-screen-title"
            className="text-base font-semibold text-[var(--color-text)]"
          >
            {labels.title}
          </h2>
        </div>

        <div className="text-xs text-[var(--color-textSecondary)] mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <span>{labels.storageLabel}</span>
          <span className="text-[var(--color-text)]">
            {describeStorage(status?.masterKeyStorage ?? null)}
          </span>
          {status?.vaultAvailable && (
            <>
              <span>{labels.vaultBackendLabel}</span>
              <span className="text-[var(--color-text)] font-mono">
                {status.vaultBackend}
              </span>
            </>
          )}
        </div>

        {passwordMode ? (
          <>
            <p className="text-sm text-[var(--color-textMuted)] mb-3">
              {labels.passwordPrompt}
            </p>

            <div className="flex items-center gap-2 mb-3">
              <div className="flex-1 relative">
                <input
                  autoFocus
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSubmit();
                  }}
                  disabled={busy || cooldownActive}
                  placeholder={labels.passwordPlaceholder}
                  aria-label={labels.passwordPlaceholder}
                  className="w-full px-3 py-2 pr-9 bg-[var(--color-input)] border border-[var(--color-border)] rounded-md text-[var(--color-text)] focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50 disabled:cursor-not-allowed"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={
                    showPassword ? labels.hidePassword : labels.showPassword
                  }
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[var(--color-textSecondary)] hover:text-[var(--color-text)]"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
              <button
                type="button"
                onClick={handleSubmit}
                disabled={busy || cooldownActive || password.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-primary text-[var(--color-text)] hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-sm"
              >
                {submitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Unlock className="w-4 h-4" />
                )}
                {labels.unlockButton}
              </button>
            </div>

            {cooldownActive && (
              <div className="flex items-start gap-2 p-2 rounded bg-warning/10 border border-warning/30 text-warning text-xs">
                <Timer className="w-4 h-4 mt-0.5 flex-shrink-0" />
                <span data-testid="unlock-cooldown">
                  {formatCooldown(
                    labels.cooldownNotice,
                    labels.cooldownSeconds,
                    remainingMs,
                  )}
                </span>
              </div>
            )}

            {!cooldownActive && lastResult === "wrong-password" && (
              <div className="flex items-start gap-2 p-2 rounded bg-error/10 border border-error/30 text-error text-xs">
                <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                <span>{labels.wrongPassword}</span>
              </div>
            )}
          </>
        ) : status?.vaultAvailable && status.vaultHasMasterDek ? (
          <div className="space-y-3 text-sm text-[var(--color-textMuted)]">
            <p>{labels.vaultUnlockNotice}</p>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={busy || cooldownActive}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-md bg-primary text-[var(--color-text)] disabled:opacity-50"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {submitting ? labels.vaultUnlocking : labels.vaultUnlockButton}
            </button>
          </div>
        ) : (
          <div className="flex items-start gap-2 p-2 rounded bg-error/10 border border-error/30 text-error text-xs">
            <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <span>
              {status?.settingsEncryptedOnDisk || status?.recoveryRequired
                ? "Encrypted data exists, but its master key is missing. Recover the original vault or import its portable master key; a new key cannot decrypt it."
                : status?.vaultAvailable
                  ? labels.needsSetup
                  : labels.vaultUnavailable}
            </span>
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 p-2 rounded bg-error/10 border border-error/30 text-error text-xs mt-2"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {status?.criticalKeyFailure && (
          <div role="alert" className="mt-3 space-y-1 text-xs text-error">
            <p>
              Critical key-load or receipt failure. Existing data has not been
              reset.
            </p>
            {status.keyHealthIssues?.map((issue) => (
              <p key={issue}>{issue}</p>
            ))}
          </div>
        )}

        {/* Same-profile recovery authenticates a saved portable backup before
            replacing only the local password receipt. It never resets data. */}
        {(status?.vaultHasMasterDek ||
          status?.passwordWrapPresent ||
          !status?.vaultAvailable ||
          status?.settingsEncryptedOnDisk ||
          status?.recoveryRequired) && (
          <div className="mt-3 pt-3 border-t border-[var(--color-border)]/40">
            <button
              type="button"
              disabled={busy}
              onClick={() => setImportExpanded((v) => !v)}
              className="text-xs text-[var(--color-textSecondary)] hover:text-[var(--color-text)] flex items-center gap-1"
              data-testid="unlock-import-toggle"
            >
              <ShieldCheck className="w-3 h-3" />
              {importExpanded ? "Hide" : "Recover from portable .dek"}
            </button>
            {importExpanded && (
              <div className="mt-3">
                <MasterKeyRecoveryPanel
                  key={enc.lifecycleRevision}
                  onRestored={enc.refresh}
                  onBusyChange={setImportBusy}
                  disabled={submitting || enc.loading}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default UnlockScreen;
