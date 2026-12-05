import type { HttpApplicationProfile } from "./httpApplicationProfiles";
import type { ExchangeEcpMailbox } from "../../types/connection/connection";
import { normalizeExchangeOwaMailbox } from "./exchangeOwaProfile";

export const MAX_ECP_MAILBOXES = 50;
export const MAX_ECP_MAILBOX_NAME = 100;

export function isExchangeEcpPage(entry: string, page: string): boolean {
  try {
    const saved = new URL(entry);
    const current = new URL(page);
    return (
      saved.protocol === "https:" &&
      current.origin === saved.origin &&
      !current.username &&
      !current.password &&
      /^\/ecp(?:\/(?:default\.aspx)?)?$/i.test(current.pathname)
    );
  } catch {
    return false;
  }
}

export function normalizeExchangeEcpMailboxes(
  value: unknown,
): ExchangeEcpMailbox[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ECP_MAILBOXES)
    return undefined;
  const entries: ExchangeEcpMailbox[] = [];
  const addresses = new Set<string>();
  for (const entry of value) {
    if (
      typeof entry?.name !== "string" ||
      /[\u0000-\u001f\u007f]/.test(entry.name)
    )
      return undefined;
    const name = entry.name.trim();
    const address = normalizeExchangeOwaMailbox(entry.address);
    if (
      !name ||
      name.length > MAX_ECP_MAILBOX_NAME ||
      !address ||
      addresses.has(address.toLowerCase())
    )
      return undefined;
    addresses.add(address.toLowerCase());
    entries.push({ name, address });
  }
  return entries;
}

/** ECP uses Exchange's OWA forms-authentication page, not Exchange Online. */
export const EXCHANGE_ECP_LOGIN_SELECTORS = {
  usernameSelector: 'form[name="logonForm"] input#username[name="username"]',
  passwordSelector:
    'form[name="logonForm"] input#password[name="password"][type="password"]',
  submitSelector: 'form[name="logonForm"] .signinbutton[role="button"]',
} as const;

export const EXCHANGE_ECP_PROFILE: HttpApplicationProfile = {
  id: "exchange-ecp",
  label: "Exchange Admin Center / ECP",
  category: "mailStorage",
  capability: "known-form",
  requiresHttps: true,
  loginModes: ["manual", "form"],
  loginPath: "/ecp/",
  usernameLabel: "Domain\\username, UPN, or username",
  selectors: EXCHANGE_ECP_LOGIN_SELECTORS,
  description:
    "Optional on-premises Exchange ECP forms-based login. Opens /ecp/, waits for the OWA sign-in form, and uses its own Sign in handler once. Enter the exact account format required by your server: DOMAIN\\username, user@example.com, or username. Saved or vault credentials are supported; the ECP return destination and session cookies stay on the configured proxy path. Windows-integrated authentication, ADFS, MFA, password changes and customized forms remain interactive. This is not the Exchange Online admin portal.",
};
