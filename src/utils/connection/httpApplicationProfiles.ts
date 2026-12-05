import { TPLINK_EAP_PROFILE } from "./tplinkEapProfile";
import type {
  HttpApplicationSettings,
  HttpAutoLoginSelectors,
} from "../../types/connection/connection";
import type { HttpLoginSteps } from "../../types/connection/httpLoginSteps";
import { PORTAINER_AUTO_LOGIN_SELECTORS } from "../../components/integrations/portainer/webUiLaunch";
import { NPM_AUTO_LOGIN_SELECTORS } from "../../components/integrations/nginxProxyMgr/webUiLaunch";
import { PROXMOX_AUTO_LOGIN_SELECTORS } from "../../components/integrations/proxmox/webUiLaunch";
import { PFSENSE_AUTO_LOGIN_SELECTORS } from "../../components/integrations/pfsense/webUiLaunch";
import { SELF_HOSTED_VAULT_PROFILES } from "./selfHostedVaultProfiles";
import {
  HOSTED_DASHBOARD_PROFILES,
  googleHosted,
} from "./hostedDashboardProfiles";
import { ANALYTICS_CMS_PROFILES } from "./analyticsCmsProfiles";
import { FREEPBX_ADMIN_PROFILE } from "./freepbxProfile";
import { PORKBUN_PROFILE } from "./porkbunProfile";
import { EXCHANGE_ECP_PROFILE } from "./exchangeEcpProfile";
import {
  exchangeMailboxFields,
  normalizeExchangeMailboxOrder,
  normalizeExchangeMailboxes,
} from "./exchangeMailboxPicker";
import { normalizeExchangeOwaMailbox } from "./exchangeOwaProfile";
import { ADOBE_ADMIN_CONSOLE_PROFILE } from "./adobeAdminConsoleProfile";
import { CANVA_PROFILE } from "./canvaProfile";
import { STANDARD_NOTES_PROFILES } from "./standardNotesProfiles";
import { ACTIVEPIECES_PROFILES } from "./activepiecesProfiles";
import { WINDMILL_PROFILES } from "./windmillProfiles";
import {
  AMAZON_SHOPPING_PROFILES,
  getAmazonShoppingMarket,
  getLegacyAmazonShoppingMarket,
} from "./amazonProfiles";
import { AWS_CONSOLE_PROFILES } from "./awsConsoleProfiles";
import { GOOGLE_SERVICE_PROFILES } from "./googleServiceProfiles";
import { PORTUGAL_PORTAL_PROFILES } from "./portugalPortalProfiles";
import { INTERNATIONAL_PORTAL_PROFILES } from "./internationalPortalProfiles";
import { RD_WEB_PROFILE } from "./rdWebProfile";
import { OPNSENSE_PROFILE } from "./opnsenseProfile";
import { VODAFONE_SMART_ROUTER_PROFILE } from "./vodafoneSmartRouterProfile";
import { DECLARATIVE_LOGIN_SUPPORTED } from "./declarativeLoginSupport";
import {
  GENERIC_FORM_DETECTION_NOTE,
  type HttpLoginStepsMode,
  acceptsHttpLoginSteps,
  getHttpLoginStepsEntryPage,
  getHttpLoginStepsMode,
  readHttpApplicationLoginSteps,
  withDeclarativeLogin,
} from "./httpApplicationLoginSteps";
import { normalizeHttpCustomLoginOptions } from "./httpCustomLogin";
import { DRONE_SCM_SPECS, normalizeDroneScmSettings } from "./droneScmBridge";

export {
  DECLARATIVE_LOGIN_SUPPORTED,
  acceptsHttpLoginSteps,
  getHttpLoginStepsEntryPage,
  getHttpLoginStepsMode,
};
export type { HttpLoginStepsMode };

export interface HttpApplicationProfile {
  id: string;
  label: string;
  category: HttpApplicationCategory;
  capability:
    | "known-form"
    | "generic-form"
    | "custom-form"
    | "http-auth"
    | "manual"
    | "none";
  description: string;
  usernameLabel?: string;
  /** Passwordless assistance: resolve only the selected username/email. */
  emailOnly?: boolean;
  selectors?: Readonly<HttpAutoLoginSelectors>;
  /** Native login may also run in these direct, same-origin named frames.
   * Profile metadata only; resource permissions never grant frame login. */
  sameOriginLoginFrames?: readonly string[];
  totpChallenges?: readonly HttpApplicationTotpChallenge[];
  /** Fixed public hosted login, never inferred from a page-supplied redirect. */
  hostedLoginUrl?: string;
  /** Application script defaults, bound to the exact hosted source origin.
   * These resource permissions do not authorize credential delivery. */
  scriptDefaults?: Readonly<{
    sourceOrigin: string;
    allowAllScripts: true;
  }>;
  /** Native website request defaults bound to the exact saved HTTPS origin.
   * Resource/navigation permissions do not authorize credential delivery. */
  requestDefaults?: Readonly<{
    sourceOrigin: string;
    allowAllRequests: true;
  }>;
  /** Safe source-reviewed path for an explicit external-browser handoff. */
  loginPath?: string;
  loginModes?: readonly HttpApplicationSettings["loginMode"][];
  /** HTTPS unless explicitly configured for HTTP at the saved origin and port.
   * Fixed hostedLoginUrl endpoints always retain their exact HTTPS origin. */
  requiresHttps?: boolean;
  loginFlow?:
    | "bitwarden"
    | "synology"
    | "google"
    | "yealink"
    | "cloudflare"
    | "adobe"
    | "chatgpt"
    | "claude";
  /**
   * The application's login steps file, present only while
   * `DECLARATIVE_LOGIN_SUPPORTED` is on: then `form` mode runs these steps.
   * `capability` keeps describing the single-form login the profile had.
   */
  declarativeLogin?: HttpLoginSteps;
  /**
   * Set together with `declarativeLogin`. `additive`: the profile already
   * signs in by generic form detection, which stays the fallback wherever the
   * steps find nothing to act on. `exclusive`: only the steps may type.
   */
  declarativeLoginMode?: HttpLoginStepsMode;
}

/** Reviewed challenge DOM only. This metadata contains no authenticator secret. */
export interface HttpApplicationTotpChallenge {
  id: string;
  label: string;
  codeSelector: string;
  submitSelector: string;
  paths: readonly string[];
  submission: "post" | "spa" | "synology" | "google" | "cloudflare" | "porkbun";
  /** Additional reviewed identity-provider origins for this challenge. */
  origins?: readonly string[];
}

export const HTTP_APPLICATION_CATEGORIES = {
  containers: "Containers",
  virtualization: "Virtualization",
  management: "Server management / BMC",
  networking: "Networking / proxies",
  monitoring: "Monitoring",
  business: "Business applications",
  mailStorage: "Mail / storage",
  custom: "Custom websites",
  native: "Native integration only",
} as const;
export type HttpApplicationCategory = keyof typeof HTTP_APPLICATION_CATEGORIES;
export const CLOUDFLARE_DASHBOARD_URL = "https://dash.cloudflare.com/";
export const FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS = [
  "google-account",
  "google-cloud-console",
  "google-analytics",
  "google-tag-manager",
  "google-business-profile",
  "google-search-console",
  "google-ads",
  "google-ad-manager",
  "google-adsense",
  "google-forms",
  "google-gemini",
  "google-workspace-admin",
  "google-play-store",
  "google-developers",
  "google-play-console",
  "youtube",
  "youtube-studio",
  "gmail",
  "gdrive",
] as const;

export const JOOMLA_VERSION_OPTIONS = [
  { value: "auto", label: "Auto-detect reviewed Joomla 3–6 forms" },
  { value: "3", label: "Joomla 3 — legacy administrator" },
  { value: "4", label: "Joomla 4 — administrator" },
  { value: "5", label: "Joomla 5 — administrator" },
  { value: "6", label: "Joomla 6 — administrator" },
] as const;

const JOOMLA_LEGACY_SUBMIT =
  'form#form-login button.login-button:not([type]), form#form-login button.login-button[type="submit"]';
const JOOMLA_MODERN_SUBMIT =
  'form#form-login button#btn-login-submit[type="submit"]';

/** Template selection only; custom overrides still take precedence at resolution. */
export function getJoomlaLoginSelectors(
  version: HttpApplicationSettings["joomlaVersion"] = "auto",
): Readonly<HttpAutoLoginSelectors> {
  return {
    usernameSelector:
      'form#form-login input#mod-login-username[name="username"]',
    passwordSelector:
      'form#form-login input#mod-login-password[name="passwd"][type="password"]',
    submitSelector:
      version === "3"
        ? JOOMLA_LEGACY_SUBMIT
        : version === "auto"
          ? `${JOOMLA_MODERN_SUBMIT}, ${JOOMLA_LEGACY_SUBMIT}`
          : JOOMLA_MODERN_SUBMIT,
  };
}

const generic = (
  id: string,
  label: string,
  category: HttpApplicationCategory,
  description = GENERIC_FORM_DETECTION_NOTE,
): HttpApplicationProfile => ({
  id,
  label,
  category,
  capability: "generic-form",
  description,
});
const unavailable = (
  id: string,
  label: string,
  description: string,
): HttpApplicationProfile => ({
  id,
  label,
  category: "native",
  capability: "none",
  description,
});

/** Browser capabilities, not a claim that every native API credential logs into a website. */
const BASE_HTTP_APPLICATION_PROFILES: readonly HttpApplicationProfile[] = [
  ...AMAZON_SHOPPING_PROFILES,
  ...AWS_CONSOLE_PROFILES,
  ...GOOGLE_SERVICE_PROFILES,
  ...PORTUGAL_PORTAL_PROFILES,
  ...INTERNATIONAL_PORTAL_PROFILES,
  OPNSENSE_PROFILE,
  VODAFONE_SMART_ROUTER_PROFILE,
  ...SELF_HOSTED_VAULT_PROFILES,
  ...STANDARD_NOTES_PROFILES,
  ...ACTIVEPIECES_PROFILES,
  ...WINDMILL_PROFILES,
  ...HOSTED_DASHBOARD_PROFILES,
  ADOBE_ADMIN_CONSOLE_PROFILE,
  CANVA_PROFILE,
  ...ANALYTICS_CMS_PROFILES,
  FREEPBX_ADMIN_PROFILE,
  PORKBUN_PROFILE,
  {
    id: "generic-form",
    label: "Generic login form",
    category: "custom",
    capability: "generic-form",
    loginModes: ["manual", "form"],
    description:
      "Explicitly opt into conservative form detection, or supply exact selectors. Advanced form options provide bounded timing, fill-only mode and explicitly configured fields. No HTTP Authorization header is added; identity-provider redirects and unsupported MFA remain interactive.",
  },
  {
    id: "http-basic",
    label: "HTTP Basic authentication",
    category: "custom",
    capability: "http-auth",
    loginModes: ["manual", "basic"],
    description:
      "Explicit HTTP Basic transport authentication to the saved origin. This is not website form login. Use HTTPS: Basic credentials are encoded, not encrypted by the authentication scheme. Credentials never follow an unrelated origin.",
  },
  {
    id: "http-digest",
    label: "HTTP Digest authentication",
    category: "custom",
    capability: "http-auth",
    loginModes: ["manual", "digest"],
    description:
      "Explicit server-challenge Digest transport authentication, not form login. Unsupported challenges fail without falling back to Basic. The saved credential remains bound to this upstream origin; HTTPS is still recommended.",
  },
  {
    id: "synology-dsm",
    label: "Synology DSM",
    category: "mailStorage",
    capability: "known-form",
    loginModes: ["manual", "form"],
    loginFlow: "synology",
    requiresHttps: true,
    totpChallenges: [
      {
        id: "synology-dsm-otp",
        label: "DSM 7 verification code",
        codeSelector:
          '#dsm-otp-fieldset input[name="one-time-code"][autocomplete="one-time-code"]',
        submitSelector: 'div[role="button"][syno-id="otp-panel-next-btn"]',
        paths: ["/", "/webman/index.cgi"],
        submission: "synology",
      },
    ],
    description:
      "Optional reviewed DSM 7 desktop username-then-password website login over HTTPS. Verification codes remain manual unless Automatic 2FA is explicitly enabled. CAPTCHA, approval, security keys, password changes and other layouts stay interactive. Website sign-in does not authorize the separate native File Station API.",
  },
  {
    id: "custom",
    label: "Custom application",
    category: "custom",
    capability: "custom-form",
    description:
      "Use your website's username, password, and submit CSS selectors. Form login requires all three selectors; it never falls back to heuristic detection.",
  },
  {
    id: "portainer",
    category: "containers",
    label: "Portainer",
    capability: "known-form",
    selectors: PORTAINER_AUTO_LOGIN_SELECTORS,
    description:
      "Reviewed username/password form selectors. Portainer API keys cannot sign into the web form.",
  },
  {
    id: "nginxProxyMgr",
    category: "networking",
    label: "Nginx Proxy Manager",
    capability: "known-form",
    usernameLabel: "Email",
    selectors: NPM_AUTO_LOGIN_SELECTORS,
    description:
      "Reviewed current and legacy email/password forms. API bearer tokens are not browser passwords.",
  },
  {
    id: "proxmox",
    category: "virtualization",
    label: "Proxmox VE",
    capability: "known-form",
    selectors: PROXMOX_AUTO_LOGIN_SELECTORS,
    description:
      "Reviewed web login selectors; the account realm is appended at runtime. API tokens do not sign into this form.",
  },
  {
    id: "pfsense",
    category: "networking",
    label: "pfSense",
    capability: "known-form",
    selectors: PFSENSE_AUTO_LOGIN_SELECTORS,
    description:
      "Reviewed WebGUI selectors. Use the WebGUI account, not the separate REST API client credentials.",
  },
  {
    id: "cloudflare",
    label: "Cloudflare Dashboard",
    category: "networking",
    capability: "known-form",
    loginModes: ["manual", "form"],
    loginFlow: "cloudflare",
    usernameLabel: "Email",
    requiresHttps: true,
    hostedLoginUrl: CLOUDFLARE_DASHBOARD_URL,
    loginPath: "/login",
    totpChallenges: [
      {
        id: "cloudflare-totp",
        label: "Cloudflare authenticator app",
        codeSelector: 'form input[autocomplete="one-time-code"]',
        submitSelector:
          'form:has(input[autocomplete="one-time-code"]) button[type="submit"]',
        paths: ["/login", "/login/"],
        // The specialized runtime also requires explicit authenticator context;
        // matching a generic or email-code input alone never authorizes typing.
        submission: "cloudflare",
      },
    ],
    description:
      "Optional staged email/password login adapter at https://dash.cloudflare.com/login; current live form compatibility is not verified. Automation waits while you complete CAPTCHA or other interactive challenges. Verification codes remain interactive unless Automatic 2FA is explicitly enabled for a supported authenticator challenge. Security keys and SSO remain interactive. API keys and tokens are not website passwords.",
  },
  {
    id: "tacticalrmm",
    label: "Tactical RMM",
    category: "management",
    capability: "known-form",
    loginPath: "/login",
    // amidaware/tacticalrmm-web v0.101.64: LoginView.vue + routes.js.
    // Quasar forwards autocomplete to its native inputs. Scope submit to the
    // primary form; the separate OTP dialog must never receive the password.
    selectors: {
      usernameSelector: 'form input[autocomplete="username"]',
      passwordSelector:
        'form input[autocomplete="current-password"][type="password"]',
      submitSelector:
        'form:has(input[autocomplete="username"]):has(input[autocomplete="current-password"]) button[type="submit"]',
    },
    totpChallenges: [
      {
        id: "tacticalrmm-totp",
        label: "Tactical RMM authenticator token",
        codeSelector:
          '.q-dialog form input[autocomplete="one-time-code"][inputmode="numeric"]',
        submitSelector:
          '.q-dialog form:has(input[autocomplete="one-time-code"][inputmode="numeric"]) button[type="submit"]',
        paths: ["/login"],
        submission: "spa",
      },
    ],
    description:
      "HTTPS dashboard account login at /login, followed by the website's separate authenticator-token prompt. Set the exact API origin below when this deployment needs a specific backend address. API keys and MeshCentral credentials are not dashboard passwords; SSO and security keys stay interactive.",
  },
  {
    id: "meshcentral",
    label: "MeshCentral",
    category: "management",
    capability: "known-form",
    // Ylianst/MeshCentral views/login.handlebars: never reset/create-account forms.
    selectors: {
      usernameSelector: '#loginpanel form input#username[name="username"]',
      passwordSelector:
        '#loginpanel form input#password[name="password"][type="password"]',
      submitSelector: '#loginpanel form input#loginButton[type="submit"]',
    },
    description:
      "Reviewed MeshCentral web account login. Authenticator, email and SMS codes share a challenge field, so second-factor selection and submission remain manual. Security keys, Duo, SSO and device enrollment are not automated; this is not an agent or API-token login.",
  },
  {
    id: "guacamole",
    label: "Apache Guacamole",
    category: "management",
    capability: "known-form",
    // Apache guacamole-client 1.6.0 login/form templates + CredentialsInfo.java.
    selectors: {
      usernameSelector: 'form.login-form input[name="username"]',
      passwordSelector:
        'form.login-form input[name="password"][type="password"]',
      submitSelector:
        'form.login-form input.login[type="submit"][name="login"]',
    },
    totpChallenges: [
      {
        id: "guacamole-totp",
        label: "Apache Guacamole TOTP extension — enrolled authenticator",
        // Angular hides enrollment only when the server sends no enrollment QR.
        codeSelector:
          'form.login-form .totp-code-field:has(> .totp-enroll.ng-hide) .totp-code input[name="guac-totp"]',
        submitSelector:
          'form.login-form input.continue-login[type="submit"][name="login"]',
        paths: ["/guacamole/", "/"],
        submission: "spa",
      },
    ],
    description:
      "Reviewed Guacamole 1.6 username/password login, normally at /guacamole/. Optional automatic codes target only the installed TOTP extension's already-enrolled challenge. Enrollment, Duo, SAML, OpenID Connect and custom authentication extensions remain interactive; remote desktop credentials are not Guacamole website credentials.",
  },
  {
    id: "github",
    label: "GitHub",
    category: "management",
    capability: "known-form",
    hostedLoginUrl: "https://github.com/login",
    // Public unauthenticated github.com/login HTML reviewed September 2026.
    selectors: {
      usernameSelector:
        'form[action="/session"] input#login_field[name="login"]',
      passwordSelector:
        'form[action="/session"] input#password[name="password"][type="password"]',
      submitSelector:
        'form[action="/session"] input[name="commit"][type="submit"]',
    },
    description:
      "Reviewed GitHub.com username/email and password form. This hosted preset requires https://github.com on port 443; choose a separate custom profile for GitHub Enterprise. Authenticator, SMS, GitHub Mobile, SSO, passkey and YubiKey challenges remain interactive. Personal access tokens and SSH keys are not website passwords.",
  },
  {
    id: "gitea",
    label: "Gitea",
    category: "management",
    capability: "known-form",
    loginPath: "/user/login",
    // go-gitea/gitea v1.27.3 signin_inner.tmpl and twofa.tmpl.
    selectors: {
      usernameSelector:
        'form[action$="/user/login"] input#user_name[name="user_name"]',
      passwordSelector:
        'form[action$="/user/login"] input#password[name="password"][type="password"]',
      submitSelector: 'form[action$="/user/login"] button.ui.primary',
    },
    totpChallenges: [
      {
        id: "gitea-totp",
        label: "Gitea local-account authenticator",
        codeSelector:
          'form[action$="/user/two_factor"] input#passcode[name="passcode"][autocomplete="one-time-code"]',
        submitSelector: 'form[action$="/user/two_factor"] button.ui.primary',
        paths: ["/user/two_factor"],
        submission: "post",
      },
    ],
    description:
      "Reviewed Gitea 1.27.3 local password form and separate TOTP challenge. OAuth/OIDC providers, passkeys, SSO, CAPTCHA and custom subpath challenges remain interactive. API access tokens and Git/SSH credentials do not create a website session.",
  },
  {
    id: "drone-ci",
    label: "Drone CI",
    category: "management",
    // No form of its own: the reviewed sign-in form is the saved Git
    // provider's (droneScmBridge.ts); native chooses it per provider.
    capability: "known-form",
    loginModes: ["manual", "form"],
    totpChallenges: [
      {
        ...DRONE_SCM_SPECS.gitea.totp!,
        paths: [...DRONE_SCM_SPECS.gitea.totp!.paths],
      },
    ],
    description:
      "Drone has no local accounts. Automatic sign-in follows Drone to the Git provider saved in Application settings and types this connection's saved username and password only on that provider's reviewed sign-in page: Gitea (plus its authenticator code), the Gogs form Drone shows itself, github.com, or a self-hosted GitLab. It never types on Drone for an OAuth provider or on any other redirect target. The provider's Authorize page, Bitbucket, gitlab.com and GitHub Enterprise sign-in, passkeys, security keys, SSO and CAPTCHA remain interactive. Runner RPC secrets and API tokens are not browser credentials. Native browser engine only.",
  },
  EXCHANGE_ECP_PROFILE,
  {
    id: "brevo",
    label: "Brevo",
    category: "business",
    capability: "known-form",
    hostedLoginUrl: "https://login.brevo.com/",
    usernameLabel: "Email",
    // Public login.brevo.com HTML reviewed September 2026; avoid hashed CSS.
    selectors: {
      usernameSelector: 'form input#email[name="email"]',
      passwordSelector: 'form input#password[name="password"][type="password"]',
      submitSelector:
        'form:has(input#email):has(input#password) button[data-testid="submit-button"][type="button"]',
    },
    description:
      "Reviewed hosted email/password controls at https://login.brevo.com. Authenticator/SMS codes and Google, Apple or SAML sign-in remain interactive; API/SMTP keys are not website passwords. App redirects and separate service origins may require the system browser. This preset does not claim automatic Brevo MFA.",
  },
  RD_WEB_PROFILE,
  {
    id: "wordpress",
    label: "WordPress",
    category: "business",
    capability: "known-form",
    usernameLabel: "Username or email",
    // WordPress core wp-login.php; excludes reset/registration/application tokens.
    selectors: {
      usernameSelector: 'form#loginform input#user_login[name="log"]',
      passwordSelector:
        'form#loginform input#user_pass[name="pwd"][type="password"]',
      submitSelector: 'form#loginform input#wp-submit[type="submit"]',
    },
    totpChallenges: [
      {
        id: "wordpress-two-factor-totp",
        label: "WordPress Two-Factor plugin — authenticator app",
        codeSelector:
          'form[name="validate_2fa_form"]:has(input[name="provider"][value="Two_Factor_Totp"]) input#authcode[autocomplete="one-time-code"]',
        submitSelector:
          'form[name="validate_2fa_form"]:has(input[name="provider"][value="Two_Factor_Totp"]) input#submit[type="submit"]',
        paths: ["/wp-login.php"],
        submission: "post",
      },
    ],
    description:
      "Reviewed WordPress core username/email and password form at /wp-login.php. Automatic TOTP supports only the separately selected Two-Factor plugin authenticator challenge, not every MFA plugin. Custom login themes, Wordfence, email codes, passkeys, CAPTCHA and SSO may require manual interaction.",
  },
  {
    id: "joomla",
    label: "Joomla Administrator",
    category: "business",
    capability: "known-form",
    loginPath: "/administrator/",
    // Reviewed Joomla 3.10, 4.1/4.2, 5.4 and 6.1 administrator mod_login forms.
    selectors: getJoomlaLoginSelectors(),
    description:
      "Reviewed Joomla 3–6 administrator forms at /administrator/. Choose auto-detection or a version-specific form and an existing custom administrator path. This does not rename Joomla's directory or bypass security extensions. Legacy same-form codes and modern captive MFA remain explicit manual steps; custom templates, security keys and SSO may need manual sign-in.",
  },
  {
    id: "drupal",
    label: "Drupal",
    category: "business",
    capability: "known-form",
    // Drupal core/modules/user/src/Form/UserLoginForm.php (Drupal 11).
    selectors: {
      usernameSelector:
        'form[data-drupal-selector="user-login-form"] input[name="name"]',
      passwordSelector:
        'form[data-drupal-selector="user-login-form"] input[name="pass"][type="password"]',
      submitSelector:
        'form[data-drupal-selector="user-login-form"] input[type="submit"]',
    },
    description:
      "Reviewed Drupal core username/password form at /user/login. Two-factor authentication is provided by contributed modules and their plugins, not one universal core challenge. Modified forms, passkeys, approval prompts and SSO remain interactive.",
  },
  {
    id: "payload-cms",
    label: "Payload CMS",
    category: "business",
    capability: "known-form",
    usernameLabel: "Email or username",
    // payloadcms/payload packages/ui/src/views/Login/LoginForm + LoginField.
    selectors: {
      usernameSelector:
        'form.login__form input[name="email"], form.login__form input[name="username"]',
      passwordSelector:
        'form.login__form input[name="password"][type="password"]',
      submitSelector: 'form.login__form button[type="submit"]',
    },
    description:
      "Reviewed Payload admin email/username and password form, normally /admin/login. Admin routes, authentication strategies and MFA are project-configurable; this preset does not invent a universal Payload two-factor form. Custom MFA, passkeys and external identity providers remain interactive.",
  },
  {
    ...generic(
      "ilo",
      "HP / HPE iLO",
      "management",
      "Use the iLO web account. Native login detects the main page or its same-origin appFrame iframe. Form detection is firmware-dependent; Redfish/RIBCL session tokens do not sign into the browser. MFA remains manual.",
    ),
    sameOriginLoginFrames: ["appFrame"],
  },
  {
    id: "webmin",
    label: "Webmin",
    category: "management",
    capability: "known-form",
    // Reviewed Webmin and Authentic Theme session_login.cgi sources. Target only
    // the login submit, never the separate OTP/forgot-password controls.
    selectors: {
      usernameSelector: 'form[action$="/session_login.cgi"] input[name="user"]',
      passwordSelector:
        'form[action$="/session_login.cgi"] input[name="pass"][type="password"]',
      submitSelector:
        'form[action$="/session_login.cgi"] button[data-submit="login"], form[action$="/session_login.cgi"] input[type="submit"]',
    },
    description:
      "Reviewed classic and Authentic Theme username/password forms. Webmin commonly uses HTTPS port 10000; your configured HTTP/HTTPS port is kept unchanged. Login banners, two-factor codes, and password resets remain manual; use explicit Basic only when the server requires HTTP authentication.",
  },
  generic("idrac", "Dell iDRAC", "management"),
  generic("lenovo", "Lenovo XClarity", "management"),
  generic("supermicro", "Supermicro BMC", "management"),
  {
    id: "voip-phone",
    label: "VoIP phone (Yealink)",
    category: "networking",
    capability: "known-form",
    // The set the placeholder profile accepted, unchanged: a saved connection
    // must keep resolving after this profile gained a reviewed contract.
    loginModes: ["manual", "form", "basic", "digest"],
    loginFlow: "yealink",
    // Mirrors `servlet::SEL_*` in
    // `src-tauri/crates/sorng-voip-phone/src/endpoints.rs` — keep them equal.
    // Both attested T2x markups are listed: the confirm control is an `<a>`
    // that calls the page's own script, so a submit-button search finds
    // nothing and only this override reaches it.
    selectors: {
      usernameSelector: '#idUsername, input[name="username"]',
      passwordSelector: '#idPassword, input[name="pwd"][type="password"]',
      submitSelector: '#idConfirm, input[type="submit"][name="login"]',
    },
    description:
      "Reviewed Yealink T2x desk-phone web login. RSA-capable servlet pages sign in natively with their per-session key. The recognized SIP-T20P and SIP-T21P forms use their own OnConfirm page handler: automatic login fills the named username and pwd fields and clicks Confirm once, only when that handler is ready. The T21P is identified by its exact form table header. The SIP-T21P_E2 login has no form: automatic login fills its username and password inputs and clicks Login once, so the page's own CheckLogin script encrypts and sends the password; a shown error or a locked sign-in state stops it. Page scripts must be allowed; unsupported forms require manual login. Choose Basic only for the older /cgi-bin/ConfigManApp.com firmware generation; the servlet web UI does not accept HTTP Basic. The phone permits one web session at a time, so signing in from here can end a session you have open on the phone in another browser. A rejected or locked-out sign-in stops and is never retried, because repeated failures lock the account for several minutes. Newer T4x/T5x JSON-API firmware is not covered.",
  },
  generic("netbox", "NetBox", "networking"),
  generic("vmware", "VMware vSphere", "virtualization"),
  {
    id: "cpanel",
    label: "cPanel / WHM",
    category: "management",
    capability: "known-form",
    selectors: {
      usernameSelector: 'form#login_form input#user[name="user"]',
      passwordSelector:
        'form#login_form input#pass[name="pass"][type="password"]',
      submitSelector:
        'form#login_form button#login_submit[name="login"][type="submit"]',
    },
    description:
      "Reviewed cPanel, WHM and Webmail login form. Automatic sign-in waits for the complete page and a stable enabled login form before submitting. Use the website account and the saved connection's cPanel/WHM port; API tokens are not browser credentials.",
  },
  TPLINK_EAP_PROFILE,
  generic("draytek", "DrayTek", "networking"),
  generic(
    "tplink-switch",
    "TP-Link managed switch",
    "networking",
    `Web administration of a TP-Link managed switch at its own address. ${GENERIC_FORM_DETECTION_NOTE}`,
  ),
  generic("grafana", "Grafana", "monitoring"),
  generic("budibase", "Budibase", "business"),
  generic("jira", "Jira", "business"),
  generic("osticket", "osTicket", "business"),
  generic("mailcow", "Mailcow", "mailStorage"),
  ...[
    ["haproxy", "HAProxy stats"],
    ["traefik", "Traefik dashboard"],
    ["prometheus", "Prometheus"],
  ].map(([id, label]): HttpApplicationProfile => ({
    id,
    label,
    category: id === "prometheus" ? "monitoring" : "networking",
    capability: "http-auth",
    description:
      "Manual browsing or explicitly configured HTTP Basic. Native API credentials are not converted into browser sessions.",
  })),
  {
    id: "lxd",
    category: "containers",
    label: "LXD / Incus",
    capability: "manual",
    description:
      "Manual web UI only if installed. Native mutual-TLS/OIDC credentials are not transferred into the browser.",
  },
  {
    id: "exchange",
    category: "mailStorage",
    label: "Microsoft Exchange",
    capability: "manual",
    description:
      "Manual web login; native Exchange/Graph credentials are not an Outlook Web Access browser session. External identity-provider redirects may require an external browser.",
  },
  googleHosted(
    "gdrive",
    "Google Drive",
    "https://drive.google.com/drive/",
    "mailStorage",
    "Google Drive website through the reviewed Google Account identifier, password and optional authenticator challenge. Native OAuth tokens are never transferred to the website.",
  ),
  unavailable(
    "vmwareDesktop",
    "VMware Workstation / Fusion",
    "The existing integration manages the desktop REST API; it has no built-in browser login UI.",
  ),
  unavailable(
    "ansible",
    "Ansible",
    "The existing integration runs the Ansible CLI, not an AWX website.",
  ),
  unavailable(
    "nginx",
    "Nginx configuration",
    "The existing integration manages server configuration over SSH, not a built-in admin website.",
  ),
  unavailable(
    "caddy",
    "Caddy admin API",
    "The existing integration uses an admin API; no built-in browser login UI is provided.",
  ),
  unavailable(
    "php",
    "PHP runtime",
    "The existing integration manages PHP over SSH, not a browser login UI.",
  ),
  unavailable(
    "mssql",
    "Microsoft SQL Server",
    "The existing integration uses the SQL protocol, not a browser login UI.",
  ),
  unavailable(
    "mail",
    "Mail Server",
    "The existing integration is a mail administration hub. Use a generic website for a separately installed webmail UI.",
  ),
  unavailable(
    "keepass",
    "KeePass",
    "The existing integration opens a vault file, not a website.",
  ),
];

const LOGIN_STEPS = readHttpApplicationLoginSteps(
  BASE_HTTP_APPLICATION_PROFILES,
);

/** Every usable login steps file the generated registry lists, by application
 * id. The registry is empty until the catalog generator emits the steps files
 * at switch-on, so this is too. */
export const HTTP_APPLICATION_LOGIN_STEPS = LOGIN_STEPS.steps;

/** Steps files the catalog refuses to use. Empty in a healthy tree; the
 * catalog generator and the tests fail on any entry. */
export const HTTP_APPLICATION_LOGIN_STEPS_PROBLEMS = LOGIN_STEPS.problems;

/**
 * The application catalog. While `DECLARATIVE_LOGIN_SUPPORTED` is off this is
 * the list above, object for object: a steps file changes nothing. Once it is
 * on, a profile with a steps file gains the `form` mode and says so.
 */
export const HTTP_APPLICATION_PROFILES: readonly HttpApplicationProfile[] =
  DECLARATIVE_LOGIN_SUPPORTED
    ? BASE_HTTP_APPLICATION_PROFILES.map((profile) => {
        const steps = LOGIN_STEPS.steps.get(profile.id);
        return steps ? withDeclarativeLogin(profile, steps) : profile;
      })
    : BASE_HTTP_APPLICATION_PROFILES;

export function getHttpApplicationProfile(
  id: string,
): HttpApplicationProfile | undefined {
  const canonicalId = getLegacyAmazonShoppingMarket(id)
    ? "amazon-shopping"
    : id;
  return HTTP_APPLICATION_PROFILES.find(
    (profile) => profile.id === canonicalId,
  );
}

const FIRST_PARTY_GOOGLE_HTTP_APPLICATION_ID_SET = new Set<string>(
  FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS,
);

/** Canonical reviewed web entry point for first-party Google applications. */
export function getFirstPartyGoogleHostedApplicationUrl(
  id: unknown,
): string | undefined {
  if (
    typeof id !== "string" ||
    !FIRST_PARTY_GOOGLE_HTTP_APPLICATION_ID_SET.has(id)
  )
    return undefined;
  return getHttpApplicationProfile(id)?.hostedLoginUrl;
}

export function getHttpApplicationLoginModes(
  profile: HttpApplicationProfile,
): HttpApplicationSettings["loginMode"][] {
  if (profile.capability === "none") return [];
  if (profile.capability === "manual")
    return profile.declarativeLogin ? ["manual", "form"] : ["manual"];
  if (profile.loginModes) return [...profile.loginModes];
  return profile.capability === "http-auth"
    ? ["manual", "basic", "digest"]
    : ["manual", "form", "basic", "digest"];
}

/** Allowlisted, bounded metadata only; invalid imports must not fall back to legacy Basic. */
/** Deliberately pathname-only: no URL, encoded separator, traversal or query secret. */
export function isSafeHttpApplicationLoginPath(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/** Canonical, non-secret Tactical API authority; never discard URL secrets or paths. */
export function normalizeTacticalRmmApiOrigin(
  value: unknown,
): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !/^https:\/\/[^/?#\\@%\s]+\/?$/i.test(value)
  )
    return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** Exact HTTPS MeshCentral authority, including internal hosts/IPs and custom ports. */
export function normalizeTacticalRmmMeshOrigin(
  value: unknown,
): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !/^https:\/\/[^/?#\\@%\s]+\/?$/i.test(value)
  )
    return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.hostname.endsWith(".") ||
      url.hostname.includes("*") ||
      url.port === "0" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function normalizeHttpApplicationSettings(
  value: unknown,
): HttpApplicationSettings | undefined {
  if (value === undefined) return undefined;
  const raw =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const safeString = (input: unknown, limit: number): input is string =>
    typeof input === "string" &&
    input.length > 0 &&
    input.length <= limit &&
    !Array.from(input).some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    );
  const sourceId = safeString(raw.id, 80) ? raw.id : "invalid-profile";
  const legacyAmazonMarket = getLegacyAmazonShoppingMarket(sourceId);
  const id = legacyAmazonMarket ? "amazon-shopping" : sourceId;
  const amazonMarketplace =
    raw.amazonMarketplace === undefined
      ? legacyAmazonMarket?.code
      : raw.amazonMarketplace;
  const amazonMarketplaceValid =
    amazonMarketplace === undefined ||
    (id === "amazon-shopping" &&
      (amazonMarketplace === "auto" ||
        !!getAmazonShoppingMarket(amazonMarketplace)) &&
      (!legacyAmazonMarket || amazonMarketplace === legacyAmazonMarket.code));
  const profile = getHttpApplicationProfile(id);
  const loginMode = raw.loginMode === undefined ? "manual" : raw.loginMode;
  const validMode =
    loginMode === "manual" ||
    loginMode === "basic" ||
    loginMode === "digest" ||
    loginMode === "form";
  const realmValid =
    raw.realm === undefined ||
    (safeString(raw.realm, 128) && /^[A-Za-z0-9._-]+$/.test(raw.realm));
  const loginPathValid =
    raw.loginPath === undefined ||
    (id === "joomla" && isSafeHttpApplicationLoginPath(raw.loginPath));
  const joomlaVersionValid =
    raw.joomlaVersion === undefined ||
    (id === "joomla" &&
      JOOMLA_VERSION_OPTIONS.some(({ value }) => value === raw.joomlaVersion));
  const apiOrigin =
    id === "tacticalrmm"
      ? normalizeTacticalRmmApiOrigin(raw.apiOrigin)
      : undefined;
  const apiOriginValid = raw.apiOrigin === undefined || apiOrigin !== undefined;
  const meshOrigin =
    id === "tacticalrmm"
      ? normalizeTacticalRmmMeshOrigin(raw.meshOrigin)
      : undefined;
  const meshOriginValid =
    raw.meshOrigin === undefined || meshOrigin !== undefined;
  const exchangeOwaMailbox =
    id === "exchange-owa"
      ? normalizeExchangeOwaMailbox(raw.exchangeOwaMailbox)
      : undefined;
  const exchangeOwaMailboxValid =
    raw.exchangeOwaMailbox === undefined || exchangeOwaMailbox !== undefined;
  const mailboxFields = exchangeMailboxFields(id);
  const mailboxList = mailboxFields
    ? normalizeExchangeMailboxes(raw[mailboxFields.list])
    : undefined;
  const mailboxOrder = mailboxFields
    ? normalizeExchangeMailboxOrder(raw.exchangeMailboxOrder)
    : undefined;
  const mailboxPickerValid =
    (raw.exchangeEcpMailboxes === undefined ||
      (id === "exchange-ecp" && mailboxList !== undefined)) &&
    (raw.exchangeOwaMailboxes === undefined ||
      (id === "exchange-owa" && mailboxList !== undefined)) &&
    (raw.exchangeEcpAskMailbox === undefined ||
      (id === "exchange-ecp" && typeof raw.exchangeEcpAskMailbox === "boolean")) &&
    (raw.exchangeOwaAskMailbox === undefined ||
      (id === "exchange-owa" && typeof raw.exchangeOwaAskMailbox === "boolean")) &&
    (raw.exchangeRememberMailbox === undefined ||
      (!!mailboxFields && typeof raw.exchangeRememberMailbox === "boolean")) &&
    (raw.exchangeMailboxOrder === undefined || mailboxOrder !== undefined);
  // Drone CI's Git provider: one fail-closed group, only on drone-ci, and
  // required before form login may run (there is nothing else to type into).
  const droneScmGiven =
    raw.droneScmProvider !== undefined ||
    raw.droneScmOrigin !== undefined ||
    raw.droneScmClientId !== undefined;
  const droneScm =
    id === "drone-ci" && droneScmGiven
      ? normalizeDroneScmSettings({
          provider: raw.droneScmProvider,
          ...(raw.droneScmOrigin !== undefined
            ? { origin: raw.droneScmOrigin }
            : {}),
          ...(raw.droneScmClientId !== undefined
            ? { clientId: raw.droneScmClientId }
            : {}),
        })
      : undefined;
  const droneScmValid =
    (!droneScmGiven || (droneScm !== undefined && droneScm.ok)) &&
    (id !== "drone-ci" || loginMode !== "form" || droneScmGiven);
  // Only the Custom application has selectors of its own to scope.
  const customLogin =
    id === "custom"
      ? normalizeHttpCustomLoginOptions(raw.customLogin)
      : raw.customLogin === undefined
        ? undefined
        : null;
  const valid =
    raw.version === 1 &&
    !!profile &&
    validMode &&
    getHttpApplicationLoginModes(profile).includes(loginMode) &&
    realmValid &&
    loginPathValid &&
    joomlaVersionValid &&
    apiOriginValid &&
    meshOriginValid &&
    exchangeOwaMailboxValid &&
    mailboxPickerValid &&
    droneScmValid &&
    customLogin !== null &&
    amazonMarketplaceValid &&
    raw.invalid !== true;
  return {
    version: 1,
    id,
    loginMode: validMode ? loginMode : "manual",
    ...(apiOrigin ? { apiOrigin } : {}),
    ...(meshOrigin ? { meshOrigin } : {}),
    ...(exchangeOwaMailbox ? { exchangeOwaMailbox } : {}),
    ...(mailboxFields && raw[mailboxFields.ask] === true
      ? { [mailboxFields.ask]: true }
      : {}),
    ...(mailboxFields && mailboxList?.length
      ? { [mailboxFields.list]: mailboxList }
      : {}),
    ...(mailboxFields && raw.exchangeRememberMailbox === true
      ? { exchangeRememberMailbox: true }
      : {}),
    ...(mailboxOrder ? { exchangeMailboxOrder: mailboxOrder } : {}),
    ...(droneScm?.ok
      ? {
          droneScmProvider: droneScm.value.provider,
          ...(droneScm.value.origin
            ? { droneScmOrigin: droneScm.value.origin }
            : {}),
          ...(droneScm.value.clientId
            ? { droneScmClientId: droneScm.value.clientId }
            : {}),
        }
      : {}),
    ...(customLogin ? { customLogin } : {}),
    ...(amazonMarketplaceValid && typeof amazonMarketplace === "string"
      ? { amazonMarketplace }
      : {}),
    ...(id === "proxmox" && realmValid && typeof raw.realm === "string"
      ? { realm: raw.realm }
      : {}),
    ...(loginPathValid && typeof raw.loginPath === "string"
      ? { loginPath: raw.loginPath }
      : {}),
    ...(joomlaVersionValid && raw.joomlaVersion !== undefined
      ? {
          joomlaVersion:
            raw.joomlaVersion as HttpApplicationSettings["joomlaVersion"],
        }
      : {}),
    ...(!valid ? { invalid: true as const } : {}),
  };
}
