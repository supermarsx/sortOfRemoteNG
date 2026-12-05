import type { HttpApplicationProfile } from "./httpApplicationProfiles";
import { PTISP_PROFILE } from "./ptispProfile";
import { INSTAGRAM_PROFILE } from "./instagramProfile";
import { LINKEDIN_PROFILE } from "./linkedinProfile";
import { CHATGPT_PROFILE } from "./chatgptProfile";
import { CLAUDE_PROFILE } from "./claudeProfile";
import { EXCHANGE_OWA_PROFILE } from "./exchangeOwaProfile";
import { TIME4VPS_PROFILE } from "./time4VpsProfile";

/** Replaced by the catalog while an application's login steps are active. */
export const HOSTED_DASHBOARD_INTERACTIVE_SIGN_IN =
  "Interactive sign-in only; saved credentials, API keys and automatic 2FA are not supplied. Use Open original sign-in for SSO, passkeys, security keys, CAPTCHA or unsupported embedded-browser sign-in. The system browser has separate cookies and uses the operating system network route.";
const hosted = (
  id: string,
  label: string,
  hostedLoginUrl: string,
  category: HttpApplicationProfile["category"],
  detail: string,
): HttpApplicationProfile => ({
  id,
  label,
  category,
  capability: "manual",
  requiresHttps: true,
  loginModes: ["manual"],
  hostedLoginUrl,
  description: `${detail} ${HOSTED_DASHBOARD_INTERACTIVE_SIGN_IN}`,
});

const GOOGLE_TOTP_CHALLENGE = {
  id: "google-account-totp",
  label: "Google Account authenticator code",
  codeSelector: 'input#totpPin[name="totpPin"][autocomplete="one-time-code"]',
  submitSelector:
    '#totpNext button[type="button"], button#totpNext[type="button"]',
  paths: [
    "/v3/signin/challenge/totp",
    "/signin/v2/challenge/totp",
    "/signin/challenge/totp",
  ],
  submission: "google" as const,
  origins: ["https://accounts.google.com"],
};

/** Exact first-party Google website profile. Unknown challenges fail closed. */
export const googleHosted = (
  id: string,
  label: string,
  hostedLoginUrl: string,
  category: HttpApplicationProfile["category"],
  detail: string,
): HttpApplicationProfile => ({
  id,
  label,
  category,
  capability: "known-form",
  requiresHttps: true,
  loginModes: ["manual", "form"],
  loginFlow: "google",
  hostedLoginUrl,
  usernameLabel: "Google Account email",
  totpChallenges: [GOOGLE_TOTP_CHALLENGE],
  description: `${detail} Automatic sign-in is limited to Google's exact identifier, password and enrolled TOTP pages. Account chooser, SSO, CAPTCHA, passkeys, recovery, SMS, device approval and every unknown challenge remain interactive. Google may reject embedded browsers.`,
});

/** Public entry points only, never credentials, redirect parameters or API endpoints.
 * Primary evidence and reviewed source revisions: docs/hosted-dashboard-profiles.md.
 * Profile selection never launches a browser or enables login. First-party Google
 * presets fill their reviewed address only when the connection is blank or
 * already uses the previous managed Google address; custom hosts are preserved. */
export const HOSTED_DASHBOARD_PROFILES: readonly HttpApplicationProfile[] = [
  hosted(
    "namecheap",
    "Namecheap",
    "https://www.namecheap.com/myaccount/login/",
    "networking",
    "Domain registrar account dashboard, not a hosted website's control-panel account.",
  ),
  hosted(
    "network-solutions",
    "Network Solutions",
    "https://www.networksolutions.com/my-account/login",
    "networking",
    "Account Manager for domains, hosting and billing. Verification and recovery challenges stay on the website.",
  ),
  TIME4VPS_PROFILE,
  hosted(
    "contabo",
    "Contabo customer panel",
    "https://my.contabo.com/account/login",
    "management",
    "Original Contabo Customer Panel. The separate new.contabo.com interface uses different credentials; this preset does not transfer or rebind them.",
  ),
  CHATGPT_PROFILE,
  CLAUDE_PROFILE,
  hosted(
    "openrouter",
    "OpenRouter",
    "https://openrouter.ai/sign-in",
    "business",
    "OpenRouter website account. Model API keys are not website passwords.",
  ),
  hosted(
    "gitlab-com",
    "GitLab.com",
    "https://gitlab.com/users/sign_in",
    "business",
    "Hosted GitLab sign-in can use staged account routing, SSO and challenges. Use the separate self-hosted preset for a reviewed local password form.",
  ),
  {
    id: "gitlab-self-hosted",
    label: "GitLab (self-hosted)",
    category: "business",
    capability: "known-form",
    requiresHttps: true,
    loginModes: ["manual", "form"],
    loginPath: "/users/sign_in",
    usernameLabel: "Username or primary email",
    selectors: {
      usernameSelector:
        'form#sign-in-form input[name="user[login]"][autocomplete="username"]',
      passwordSelector:
        'form#sign-in-form input[name="user[password]"][type="password"]',
      submitSelector:
        'form#sign-in-form button[data-testid="sign-in-button"][type="submit"]',
    },
    description:
      "Reviewed current GitLab local account form only when username and password are visible together in the same POST form. Two-step username routing, LDAP tabs, SSO, CAPTCHA and MFA remain interactive. Personal access tokens are not website passwords; use the original site for passkeys/security keys. Custom and older forms may need manual sign-in.",
  },
  googleHosted(
    "google-account",
    "Google Account",
    "https://myaccount.google.com/",
    "business",
    "Google account and security dashboard. Google can reject embedded browsers; use the system browser for sign-in.",
  ),
  googleHosted(
    "google-cloud-console",
    "Google Cloud Console",
    "https://console.cloud.google.com/",
    "management",
    "Google Cloud website console, not service-account or API-key authentication. Google sign-in redirects to its account origin.",
  ),
  googleHosted(
    "google-analytics",
    "Google Analytics",
    "https://analytics.google.com/analytics/web/",
    "monitoring",
    "Analytics website dashboard through Google Account sign-in; no Analytics API setup is performed.",
  ),
  googleHosted(
    "google-tag-manager",
    "Google Tag Manager",
    "https://tagmanager.google.com/",
    "monitoring",
    "Tag Manager website dashboard through Google Account sign-in; this does not install tracking tags, publish containers or allow Tag Manager scripts on other websites.",
  ),
  googleHosted(
    "google-business-profile",
    "Google Business Profile",
    "https://business.google.com/locations",
    "business",
    "Business Profile locations dashboard through Google Account sign-in.",
  ),
  googleHosted(
    "google-search-console",
    "Google Search Console",
    "https://search.google.com/search-console/",
    "monitoring",
    "Search Console website dashboard through Google Account sign-in; this does not verify a property or create API access.",
  ),
  googleHosted(
    "google-ads",
    "Google Ads",
    "https://ads.google.com/aw/overview",
    "business",
    "Advertising website dashboard through Google Account sign-in; no advertising API credentials are supplied.",
  ),
  hosted(
    "facebook",
    "Facebook",
    "https://www.facebook.com/login/",
    "business",
    "Facebook account sign-in; account verification and Meta security checkpoints remain interactive.",
  ),
  INSTAGRAM_PROFILE,
  LINKEDIN_PROFILE,
  hosted(
    "hpe-greenlake",
    "HPE GreenLake dashboard",
    "https://common.cloud.hpe.com/",
    "management",
    "HPE GreenLake cloud account dashboard. This is separate from an individual server's iLO account or Redfish credentials.",
  ),
  hosted(
    "adobe",
    "Adobe Account",
    "https://account.adobe.com/",
    "business",
    "Adobe account, subscriptions and identity-provider sign-in. This does not launch Creative Cloud desktop applications.",
  ),
  googleHosted(
    "youtube",
    "YouTube",
    "https://www.youtube.com/",
    "business",
    "YouTube website with Google Account sign-in; Google can reject embedded browsers.",
  ),
  {
    ...hosted(
      "zoom",
      "Zoom web portal",
      "https://zoom.us/signin",
      "business",
      "Zoom web account portal, not native meeting-client embedding. Organization SSO and verification stay interactive.",
    ),
    scriptDefaults: { sourceOrigin: "https://zoom.us", allowAllScripts: true },
    requestDefaults: {
      sourceOrigin: "https://zoom.us",
      allowAllRequests: true,
    },
  },
  hosted(
    "icloud",
    "iCloud",
    "https://www.icloud.com/",
    "mailStorage",
    "iCloud website with Apple Account sign-in and device verification. App-specific passwords are not iCloud website passwords.",
  ),
  hosted(
    "ovhcloud",
    "OVHcloud Control Panel (EU)",
    "https://manager.eu.ovhcloud.com/",
    "management",
    "European OVHcloud Control Panel. Other regional control-panel origins require their own connection; no silent regional credential forwarding.",
  ),
  PTISP_PROFILE,
  hosted(
    "marcaria",
    "Marcaria",
    "https://www.marcaria.com/register/user/login.asp",
    "networking",
    "Marcaria domain and trademark account. Website protection and verification challenges remain interactive.",
  ),
  // Evidence: tests/fixtures/logins/freedns (class B). The member sign-in form
  // is inferred from acme.sh 3.1.6's sign-in POST (dnsapi/dns_freedns.sh at
  // 807da649); its page is not loaded by any review because robots.txt
  // disallows it. The hidden action=auth field keeps every other form out.
  // No submit selector: no source shows the button, so the page client uses
  // the form's own submit control.
  {
    id: "freedns",
    label: "FreeDNS (afraid.org)",
    category: "networking",
    capability: "known-form",
    requiresHttps: true,
    loginModes: ["manual", "form"],
    hostedLoginUrl: "https://freedns.afraid.org/",
    selectors: {
      usernameSelector:
        'form[action*="zc.php"]:has(input[type="hidden"][name="action"][value="auth"]) input[name="username"]',
      passwordSelector:
        'form[action*="zc.php"]:has(input[type="hidden"][name="action"][value="auth"]) input[name="password"][type="password"]',
    },
    description:
      "FreeDNS member dashboard. Dynamic-DNS update URLs/tokens are not account login credentials. Optional automatic sign-in types the saved username and password into the member sign-in form once you open it from the site's own login link; the address this connection opens is the home page, which has no sign-in form. The form's layout is inferred from a third-party client's sign-in request and has not been live-verified; if it differs, nothing is typed.",
  },
  // Evidence: tests/fixtures/logins/registro-br (class B), from the site's
  // own published modules LoginForm and AppField (build muzzhtfb, read
  // 2026-10-13, nothing rendered). Continue checks with the site, which may
  // add a Turnstile check; the second factor appears in the same form.
  {
    id: "registro-br",
    label: "Registro.br",
    category: "networking",
    capability: "known-form",
    requiresHttps: true,
    loginModes: ["manual", "form"],
    hostedLoginUrl: "https://registro.br/login/",
    usernameLabel: "Account (code, CPF, CNPJ or domain)",
    selectors: {
      usernameSelector: 'form input[id="login.user"][name="login.user"]',
      passwordSelector:
        'form input[id="login.password"][name="login.password"][type="password"]',
      submitSelector: 'form:has(input[id="login.password"]) button.bt-next',
    },
    description:
      "Registro.br domain account dashboard. Optional automatic sign-in types the saved account (code, CPF, CNPJ or domain) and password into the site's sign-in form and presses Continue. The Cloudflare Turnstile check, two-factor authenticator codes, security keys and recovery codes remain interactive. The form was reviewed from the site's published script, not a rendered page, and has not been live-verified.",
  },
  {
    id: "sqlpad",
    label: "SQLPad",
    category: "business",
    capability: "known-form",
    requiresHttps: true,
    loginModes: ["manual", "form"],
    loginPath: "/signin",
    usernameLabel: "Email or LDAP username",
    selectors: {
      usernameSelector:
        'form:has(input[name="password"][type="password"]) input[name="email"][type="email"]',
      passwordSelector:
        'form:has(input[name="email"][type="email"]) input[name="password"][type="password"]',
      submitSelector:
        'form:has(input[name="email"][type="email"]):has(input[name="password"][type="password"]) button[type="submit"]',
    },
    description:
      "Reviewed SQLPad local/LDAP account form; Google, SAML, OIDC and upstream authentication remain interactive. Use the SQLPad website account, not a database connection password. The upstream SQLPad project is archived; custom deployments and subdirectory paths need review. No SQL query is executed by sign-in.",
  },
  {
    id: "eaton-ups",
    label: "Eaton UPS web administration",
    category: "management",
    capability: "manual",
    requiresHttps: true,
    loginModes: ["manual"],
    loginPath: "/",
    description:
      "Interactive Network-M2/M3 web administration at your UPS network-card address. Firmware and local/LDAP/RADIUS configurations differ; no universal login selectors or MFA support are assumed. Trust the correct device certificate; no default credentials or TLS bypass are supplied.",
  },
  googleHosted(
    "gmail",
    "Gmail",
    "https://mail.google.com/",
    "mailStorage",
    "Gmail website through Google Account sign-in. IMAP app passwords and mail API tokens are not website credentials.",
  ),
  hosted(
    "outlook-online",
    "Outlook Online (Microsoft 365)",
    "https://outlook.office.com/mail/",
    "mailStorage",
    "Microsoft 365 work/school web mail with Microsoft Entra sign-in, tenant policy and interactive MFA. This is not on-premises Exchange OWA.",
  ),
  hosted(
    "exchange-online-admin",
    "Exchange Online Admin Center",
    "https://admin.exchange.microsoft.com/",
    "management",
    "Microsoft 365 Exchange administration. Sign in with a work or school account that has Exchange admin permissions. Account selection and tenant authentication challenges are handled by Microsoft Entra.",
  ),
  EXCHANGE_OWA_PROFILE,
  ...(
    [
      ["ddwrt", "DD-WRT"],
      ["freshtomato", "FreshTomato"],
    ] as const
  ).map(([id, label]): HttpApplicationProfile => ({
    id,
    label,
    category: "networking",
    capability: "http-auth",
    loginModes: ["manual", "basic"],
    loginPath: "/",
    description: `${label} router web interface with source-reviewed HTTP Basic authentication, not a password form. Select Basic explicitly to use this connection's router credentials at its saved origin. Prefer HTTPS with a trusted device certificate; Basic over plain HTTP exposes credentials. No first-run password change, firmware modification or MFA bypass is automated.`,
  })),
];
