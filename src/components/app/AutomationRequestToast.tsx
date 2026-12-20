import type { ReactNode } from "react";
import { createPortal } from "react-dom";

const STACK_ID = "automation-request-toasts";
const bottomRight =
  "fixed bottom-14 right-4 z-[9998] w-[min(24rem,calc(100vw-2rem))]";

export function AutomationRequestStack() {
  return (
    <div
      id={STACK_ID}
      className={`${bottomRight} pointer-events-none flex max-h-[calc(100dvh-5rem)] flex-col-reverse gap-2 overflow-y-auto`}
    />
  );
}

export function AutomationRequestToast({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const stack =
    typeof document === "undefined" ? null : document.getElementById(STACK_ID);
  const toast = (
    <section
      aria-label={label}
      data-native-browser-occlusion=""
      className={`pointer-events-auto grid shrink-0 gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-sm text-[var(--color-text)] shadow-xl ${stack ? "" : bottomRight}`}
    >
      {children}
    </section>
  );
  return stack ? createPortal(toast, stack) : toast;
}
