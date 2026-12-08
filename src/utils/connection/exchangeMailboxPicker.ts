import type {
  ExchangeMailbox,
  ExchangeMailboxOrder,
} from "../../types/connection/connection";
import { normalizeExchangeOwaMailbox } from "./exchangeOwaProfile";

export const MAX_EXCHANGE_MAILBOXES = 50;
export const MAX_EXCHANGE_MAILBOX_NAME = 100;

export function normalizeExchangeMailboxOrder(
  order: unknown,
): ExchangeMailboxOrder | undefined {
  if (order === "saved" || order === "name" || order === "address")
    return order;
}

export function orderExchangeMailboxes<T extends ExchangeMailbox>(
  entries: T[],
  order: ExchangeMailboxOrder = "saved",
): T[] {
  if (order === "saved") return entries;
  return [...entries].sort((a, b) =>
    String(a[order] ?? "").localeCompare(String(b[order] ?? ""), undefined, {
      sensitivity: "base",
      numeric: true,
    }),
  );
}

export function exchangeMailboxFields(id?: string) {
  if (id === "exchange-ecp")
    return {
      ask: "exchangeEcpAskMailbox",
      list: "exchangeEcpMailboxes",
    } as const;
  if (id === "exchange-owa")
    return {
      ask: "exchangeOwaAskMailbox",
      list: "exchangeOwaMailboxes",
    } as const;
}

export function isExchangeMailboxPage(
  id: string,
  entry: string,
  page: string,
): boolean {
  try {
    const saved = new URL(entry);
    const current = new URL(page);
    if (
      saved.protocol !== "https:" ||
      current.origin !== saved.origin ||
      current.username ||
      current.password
    )
      return false;
    if (id === "exchange-ecp") {
      return /^\/ecp(?:\/(?:default\.aspx)?)?$/i.test(current.pathname);
    }
    if (id !== "exchange-owa") return false;
    const match = /^\/owa(?:\/([^/]+))?\/?$/i.exec(current.pathname);
    return (
      !!match &&
      (!match[1] ||
        match[1].toLowerCase() === "default.aspx" ||
        !!normalizeExchangeOwaMailbox(match[1]))
    );
  } catch {
    return false;
  }
}

export function normalizeExchangeMailboxes(
  value: unknown,
): ExchangeMailbox[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_EXCHANGE_MAILBOXES)
    return undefined;
  const entries: ExchangeMailbox[] = [];
  const addresses = new Set<string>();
  for (const entry of value) {
    if (
      typeof entry?.name !== "string" ||
      // eslint-disable-next-line no-control-regex -- Mailbox names must not contain control characters.
      /[\u0000-\u001f\u007f]/.test(entry.name)
    )
      return undefined;
    const name = entry.name.trim();
    const address = normalizeExchangeOwaMailbox(entry.address);
    if (
      !name ||
      name.length > MAX_EXCHANGE_MAILBOX_NAME ||
      !address ||
      addresses.has(address.toLowerCase())
    )
      return undefined;
    addresses.add(address.toLowerCase());
    entries.push({ name, address });
  }
  return entries;
}
