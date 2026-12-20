import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  originBrowserBounds,
  type OriginBrowserBounds,
} from "../../types/protocols/originBrowser";

/**
 * The one opt-in for shell UI that floats over a native browser region without
 * being a dialog, menu, listbox, tooltip or shared popover/modal surface: put
 * `{...nativeBrowserOcclusion()}` on its outermost box. The sampler then cuts
 * its rectangle out of every visible native view. `"blocking"` also fences
 * native input and focus, as a dialog does; use it for screens that take over
 * the window. Plain notices (toasts, banners) must stay non-blocking.
 */
export const NATIVE_BROWSER_OCCLUSION_ATTRIBUTE =
  "data-native-browser-occlusion";
export function nativeBrowserOcclusion(mode: "clip" | "blocking" = "clip"): {
  "data-native-browser-occlusion": string;
} {
  return {
    [NATIVE_BROWSER_OCCLUSION_ATTRIBUTE]: mode === "blocking" ? "blocking" : "",
  };
}

// A hand-rolled modal scrim: a full-window fixed layer tinted with bg-black/NN.
// It is a dialog whether or not its author remembered the dialog role, so it is
// caught here instead of painting underneath the native child. Transparent
// click-away catchers carry no bg-black and are deliberately not matched.
const modalScrim = '[class~="fixed"][class~="inset-0"][class*="bg-black"]';
const overlays = `[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [role="tooltip"], .sor-popover-surface, .sor-select-dropdown, .sor-modal-backdrop, [data-native-browser-occlusion], ${modalScrim}`;
// Inline failure screens clip retained native content without becoming a dialog.
// Blocking here would hide their viewport ancestor and oscillate their clipping.
const blockingOverlays = `[role="alertdialog"], [aria-modal="true"], .sor-modal-backdrop:not(.sor-modal-toast-backdrop), [data-native-browser-occlusion="blocking"], ${modalScrim}`;

function blocksNativeInput(node: HTMLElement): boolean {
  if (node.matches(blockingOverlays)) return true;
  // Older custom dialogs may have no aria-modal declaration. Keep those
  // protected, while anchored nonmodal panels only clip their own rectangle.
  return (
    node.matches('[role="dialog"]') &&
    node.getAttribute("aria-modal") !== "false" &&
    !node.closest(
      '.sor-popover-surface, .sor-modal-toast-backdrop, [data-native-browser-occlusion]:not([data-native-browser-occlusion="blocking"])',
    )
  );
}
interface OverlayState {
  blocked: boolean;
  rectangles: readonly OriginBrowserBounds[];
}
const inactiveState: OverlayState = { blocked: false, rectangles: [] };

/** Attributes and styles only; an empty layout box is the sampler's to read. */
function shown(node: HTMLElement) {
  if (node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
  const style = getComputedStyle(node);
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.visibility !== "collapse"
  );
}

// A webview has one document. Mosaic tiles share its overlay geometry.
const subscribers = new Set<(value: OverlayState) => void>();
let sampler: ReturnType<typeof createSampler> | null = null;
function createSampler() {
  let snapshot: OverlayState | null = null;
  let frame: number | undefined;
  let disposed = false;
  const observed = new Set<HTMLElement>();
  const check = () => {
    frame = undefined;
    if (disposed) return;
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(overlays));
    const current = new Set(nodes);
    for (const node of observed)
      if (!current.has(node)) {
        resize.unobserve(node);
        observed.delete(node);
      }
    const rectangles: OriginBrowserBounds[] = [];
    let blocked = false;
    for (const node of nodes) {
      if (!observed.has(node)) {
        resize.observe(node);
        observed.add(node);
      }
      if (!shown(node)) continue;
      // Empty for display:none ancestors; visibility is inherited. Avoid
      // walking every ancestor's styles for every application mutation.
      const box = node.getBoundingClientRect();
      const x = Math.max(0, box.left - 2),
        y = Math.max(0, box.top - 2);
      if (box.width <= 0 || box.height <= 0) continue;
      const rect = originBrowserBounds({
        x,
        y,
        width: Math.min(innerWidth, box.right + 2) - x,
        height: Math.min(innerHeight, box.bottom + 2) - y,
      });
      if (!rect) continue;
      blocked ||= blocksNativeInput(node);
      if (
        !rectangles.some(
          (r) =>
            r.x <= rect.x &&
            r.y <= rect.y &&
            r.x + r.width >= rect.x + rect.width &&
            r.y + r.height >= rect.y + rect.height,
        )
      )
        rectangles.push(rect);
    }
    // Bounded IPC; covering everything is safer than truncating overlays.
    const bounded =
      rectangles.length > 32
        ? [
            originBrowserBounds({
              x: 0,
              y: 0,
              width: innerWidth,
              height: innerHeight,
            }),
          ].filter((r): r is OriginBrowserBounds => !!r)
        : rectangles;
    if (
      snapshot?.blocked === blocked &&
      snapshot.rectangles.length === bounded.length &&
      bounded.every((rect, index) => {
        const previous = snapshot!.rectangles[index];
        return (
          rect.x === previous.x &&
          rect.y === previous.y &&
          rect.width === previous.width &&
          rect.height === previous.height
        );
      })
    )
      return;
    snapshot = { blocked, rectangles: bounded };
    for (const listener of subscribers) listener(snapshot);
  };
  const schedule = () => {
    if (frame === undefined && !disposed) frame = requestAnimationFrame(check);
  };
  const resize = new ResizeObserver(schedule);
  const mutation = new MutationObserver(schedule);
  mutation.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "class",
      "style",
      "hidden",
      "aria-hidden",
      "aria-modal",
      "inert",
      "role",
      "data-native-browser-occlusion",
    ],
  });
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  // Hover/focus reveals and enter animations move a box through transforms
  // that neither observer reports; sample again when they settle.
  document.addEventListener("transitionend", schedule, true);
  document.addEventListener("animationend", schedule, true);
  return {
    schedule,
    sample: () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      check();
      return snapshot!;
    },
    dispose: () => {
      disposed = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      mutation.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("transitionend", schedule, true);
      document.removeEventListener("animationend", schedule, true);
    },
  };
}

/** Cut out actual shell overlay rectangles instead of unmapping the browser. */
export function useOriginBrowserOverlays(active: boolean) {
  const [state, setState] = useState<OverlayState | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);
  useLayoutEffect(() => {
    if (!active) {
      setState(null);
      return;
    }
    const shared = (sampler ??= createSampler());
    subscribers.add(setState);
    refreshRef.current = shared.schedule;
    // Activation must account for new overlays before the next animation frame.
    setState(shared.sample());
    return () => {
      refreshRef.current = () => {};
      subscribers.delete(setState);
      if (!subscribers.size) {
        shared.dispose();
        sampler = null;
      }
    };
  }, [active]);
  // Activation must not present an unclipped native child before the layout
  // effect has sampled overlays that appeared while this tab was inactive.
  const pending = active && !state && typeof window !== "undefined";
  const pendingBounds = pending
    ? originBrowserBounds({
        x: 0,
        y: 0,
        width: window.innerWidth,
        height: window.innerHeight,
      })
    : null;
  // Blocking also takes native focus and closes DevTools, so that clip blocks
  // only while an interactive overlay may already be showing. A superset of
  // what the sample can block for the same document.
  const pendingBlocked =
    pending &&
    Array.from(document.querySelectorAll<HTMLElement>(overlays)).some(
      (node) => shown(node) && blocksNativeInput(node),
    );
  const presentation = active
    ? (state ?? {
        blocked: pendingBlocked,
        rectangles: pendingBounds ? [pendingBounds] : [],
      })
    : inactiveState;
  return { ...presentation, refresh };
}
