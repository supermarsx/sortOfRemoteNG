import type { ConnectionSession } from "../../types/connection/connection";
import { sanitizeBehaviorText } from "../behavior/template";

export const DEFAULT_RDP_SESSION_CLOSE_POLICY = "disconnect";

export function formatSessionCloseLabel(
  session: Pick<ConnectionSession, "name" | "hostname" | "protocol">,
): string {
  const name = sanitizeBehaviorText(session.name).replace(/\s+/g, " ").trim();
  const address = (session.hostname || "").trim();
  let host = address.split(/[/?#@]/, 1)[0];
  if (address.includes("://")) {
    try {
      host = new URL(address).host;
    } catch {
      host = "";
    }
  } else if (address.includes("@")) {
    host = "";
  }
  const endpoint = sanitizeBehaviorText(host).replace(/\s+/g, " ").trim();
  const protocol = session.protocol.toUpperCase();
  const details = [protocol, endpoint !== name ? endpoint : ""]
    .filter(Boolean)
    .join(" · ");
  if (!name) return [endpoint, protocol].filter(Boolean).join(" · ");
  return details ? `“${name}” (${details})` : `“${name}”`;
}

export const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 15_000;
export const RDP_SESSION_FORCE_CLOSE_TIMEOUT_MS = 60_000;

export type SessionClosePhase = "closing" | "unresponsive";

/**
 * Transient renderer state for a single tab-close attempt. This is deliberately
 * kept outside ConnectionSession so a renderer-only timeout is never persisted
 * as proof that the native transport was closed.
 */
export interface SessionCloseState {
  readonly sessionId: string;
  readonly attemptId: number;
  readonly phase: SessionClosePhase;
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly cleanupPending: boolean;
  /** Full RDP disconnect only; never starts while confirmation is pending. */
  readonly autoForceCloseAt?: number;
  readonly message: string;
}

export type SessionCloseStateById = Readonly<
  Record<string, SessionCloseState | undefined>
>;
