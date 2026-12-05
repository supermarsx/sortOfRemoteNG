import { describe, expect, it } from "vitest";
import type {
  Connection,
  HttpApplicationSettings,
} from "../../src/types/connection/connection";
import {
  HTTP_APPLICATION_PROFILES,
  getHttpApplicationLoginModes,
  normalizeHttpApplicationSettings,
} from "../../src/utils/connection/httpApplicationProfiles";
import {
  normalizeHttpApplicationSelectors,
  resolveHttpApplicationLogin,
  YEALINK_SERVLET_UPSTREAM_SUPPORTED,
} from "../../src/utils/auth/httpApplicationLogin";
import { normalizeAdvancedProtocolConnection } from "../../src/utils/connection/normalizeAdvancedProtocolConnection";
import {
  NATIVE_BROWSER_AUTHORITY_EXCLUSIONS,
  nativeBrowserAuthoritySignature,
} from "../../src/utils/connection/nativeBrowserAuthoritySignature";
import {
  normalizeImportedAdvancedProtocolConnection,
  prepareConnectionForClone,
  prepareConnectionForExport,
  serializeConnectionsToNativeXml,
  serializeDatasetsToNativeCsv,
  parseNativeAdvancedProtocolSettings,
  serializeNativeAdvancedProtocolSettings,
  hasAdvancedProtocolSettings,
} from "../../src/components/ImportExport/advancedProtocolPortability";
import {
  importFromCSV,
  importFromJSON,
  importFromXML,
} from "../../src/components/ImportExport/utils";

const base = (patch: Partial<Connection> = {}): Connection => ({
  id: "application-audit",
  name: "Fixture website",
  protocol: "https",
  hostname: "application.example.test",
  port: 443,
  isGroup: false,
  username: "generic-user",
  password: "fixture-generic-secret",
  basicAuthUsername: "website-user",
  basicAuthPassword: "fixture-website-secret",
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
  httpApplication: { version: 1, id: "portainer", loginMode: "form" },
  ...patch,
});
const importedProfile = (value: unknown) =>
  base({ httpApplication: value as HttpApplicationSettings });
/** One closed upstream mode per reviewed staged flow, asserted independently.
 * `yealink` stays on the pre-profile `"none"` until the backend gate opens, so
 * a mode the shipped Rust enum cannot deserialize is never emitted. */
const STAGED_UPSTREAM_MODES = {
  chatgpt: "chatgpt-form",
  claude: "claude-form",
  adobe: "adobe-form",
  bitwarden: "bitwarden-form",
  synology: "synology-form",
  google: "google-form",
  cloudflare: "cloudflare-form",
  yealink: YEALINK_SERVLET_UPSTREAM_SUPPORTED ? "yealink-servlet" : "none",
} as const;

describe("independent HTTP application security audit", () => {
  it.each(HTTP_APPLICATION_PROFILES)(
    "enforces declared login capabilities for $id",
    (profile) => {
      const allowed = getHttpApplicationLoginModes(profile);
      for (const loginMode of ["manual", "form", "basic"] as const) {
        const connection = base({
          httpApplication: { version: 1, id: profile.id, loginMode },
          ...(profile.id === "custom"
            ? {
                httpAutoLoginSelectors: {
                  usernameSelector: "#custom-user",
                  passwordSelector: "#custom-pass",
                  submitSelector: "#custom-submit",
                },
              }
            : {}),
        });
        if (!allowed.includes(loginMode)) {
          expect(
            normalizeHttpApplicationSettings(connection.httpApplication)
              ?.invalid,
          ).toBe(true);
          expect(() => resolveHttpApplicationLogin(connection)).toThrow(
            /invalid|unavailable/,
          );
          continue;
        }
        if (profile.id === "drone-ci" && loginMode === "form") {
          // Bridged through the saved Git provider: the native engine binds
          // that origin; the proxy engine refuses instead of guessing a form.
          expect(() =>
            resolveHttpApplicationLogin({
              ...connection,
              httpApplication: {
                ...connection.httpApplication!,
                droneScmProvider: "gitea",
                droneScmOrigin: "https://git.example.test",
              },
            }),
          ).toThrow(/native browser engine/);
          continue;
        }
        if (
          loginMode === "form" &&
          profile.declarativeLogin &&
          profile.declarativeLoginMode === "exclusive"
        ) {
          // This resolver serves the legacy proxy engine. Native-only steps
          // must fail closed here rather than guessing a form or forwarding
          // credentials to an engine which cannot enforce the reviewed steps.
          expect(() => resolveHttpApplicationLogin(connection)).toThrow(
            /native browser engine/,
          );
          expect(profile.declarativeLogin.id).toBe(profile.id);
          expect(profile.declarativeLogin.version).toBe(1);
          expect(profile.declarativeLogin.loginSteps.length).toBeGreaterThan(0);
          continue;
        }
        const result = resolveHttpApplicationLogin(connection);
        if (loginMode === "manual")
          expect(result).toEqual({
            credentials: null,
            upstreamAuthMode: "none",
            autoLogin: false,
          });
        if (loginMode === "form")
          expect(result).toMatchObject({
            upstreamAuthMode: profile.loginFlow
              ? STAGED_UPSTREAM_MODES[profile.loginFlow]
              : "none",
            autoLogin: true,
          });
        if (loginMode === "basic")
          expect(result).toMatchObject({
            upstreamAuthMode: "basic",
            autoLogin: false,
          });
      }
      if (profile.capability === "manual")
        expect(allowed).toEqual(
          profile.declarativeLogin ? ["manual", "form"] : ["manual"],
        );
      if (profile.capability === "none") expect(allowed).toEqual([]);
    },
  );

  const hostile: [string, unknown][] = [
    ["null", null],
    ["array", []],
    ["string", "portainer"],
    ["number", 1],
    ["boolean", true],
    ["empty object", {}],
    ["unknown id", { version: 1, id: "unrecognized", loginMode: "form" }],
    ["wrong version", { version: 2, id: "portainer", loginMode: "form" }],
    ["string version", { version: "1", id: "portainer", loginMode: "form" }],
    ["unknown mode", { version: 1, id: "portainer", loginMode: "oauth" }],
    ["null mode", { version: 1, id: "portainer", loginMode: null }],
    ["overlong id", { version: 1, id: "x".repeat(81), loginMode: "form" }],
    ["control id", { version: 1, id: "portainer\u0000", loginMode: "form" }],
    [
      "invalid marker",
      { version: 1, id: "portainer", loginMode: "form", invalid: true },
    ],
    [
      "malformed realm",
      { version: 1, id: "proxmox", loginMode: "form", realm: "pam@other" },
    ],
    [
      "overlong realm",
      { version: 1, id: "proxmox", loginMode: "form", realm: "x".repeat(129) },
    ],
  ];
  it.each(hostile)(
    "keeps malformed-present %s invalid and never falls back to legacy Basic",
    (_label, value) => {
      const normalized = normalizeHttpApplicationSettings(value);
      expect(normalized?.invalid).toBe(true);
      expect(normalizeHttpApplicationSettings(normalized)).toEqual(normalized);
      expect(() => resolveHttpApplicationLogin(importedProfile(value))).toThrow(
        /invalid|unavailable/,
      );
    },
  );

  it("defaults a selected profile to manual and keeps genuine legacy mode unchanged", () => {
    expect(
      normalizeHttpApplicationSettings({ version: 1, id: "portainer" }),
    ).toEqual({ version: 1, id: "portainer", loginMode: "manual" });
    const legacy = resolveHttpApplicationLogin(
      base({ httpApplication: undefined, httpAutoLogin: true }),
    );
    expect(legacy).toMatchObject({
      credentials: {
        username: "website-user",
        password: "fixture-website-secret",
      },
      autoLogin: true,
    });
    expect(legacy).not.toHaveProperty("upstreamAuthMode");
  });

  it("drops injected credential, endpoint and arbitrary properties from profile metadata", () => {
    const raw = {
      version: 1,
      id: "proxmox",
      loginMode: "form",
      realm: "pve",
      password: "profile-secret",
      apiKey: "profile-token",
      selectors: { passwordSelector: "#evil" },
      hostname: "elsewhere.example.test",
    };
    expect(normalizeHttpApplicationSettings(raw)).toEqual({
      version: 1,
      id: "proxmox",
      loginMode: "form",
      realm: "pve",
    });
    expect(raw.password).toBe("profile-secret");
    const normalized = normalizeAdvancedProtocolConnection(
      importedProfile(raw),
    );
    expect(normalized.hostname).toBe("application.example.test");
    expect(normalized.httpApplication).toEqual({
      version: 1,
      id: "proxmox",
      loginMode: "form",
      realm: "pve",
    });
  });

  it("uses one credential pair without combining a dedicated username and unrelated generic password", () => {
    expect(() =>
      resolveHttpApplicationLogin(base({ basicAuthPassword: undefined })),
    ).toThrow(/both/);
    const result = resolveHttpApplicationLogin(
      base({ basicAuthUsername: "", basicAuthPassword: "" }),
    );
    expect(result.credentials).toEqual({
      username: "generic-user",
      password: "fixture-generic-secret",
    });
    const basic = resolveHttpApplicationLogin(
      base({
        basicAuthPassword: undefined,
        httpApplication: { version: 1, id: "portainer", loginMode: "basic" },
      }),
    );
    expect(basic.credentials).toEqual({
      username: "website-user",
      password: "",
    });
  });

  it("manual mode ignores all retained passwords, legacy auto-login and unsafe selectors", () => {
    const result = resolveHttpApplicationLogin(
      base({
        httpApplication: { version: 1, id: "portainer", loginMode: "manual" },
        httpAutoLogin: true,
        httpAutoLoginSelectors: { passwordSelector: "<invalid>" },
      }),
    );
    expect(result).toEqual({
      credentials: null,
      upstreamAuthMode: "none",
      autoLogin: false,
    });
  });

  it("adds Proxmox realm only to the volatile username and retains explicit selector overrides", () => {
    const connection = base({
      httpApplication: {
        version: 1,
        id: "proxmox",
        loginMode: "form",
        realm: "pve",
      },
      httpAutoLoginSelectors: { submitSelector: "#reviewed-login" },
    });
    const snapshot = JSON.stringify(connection);
    Object.freeze(connection.httpApplication);
    Object.freeze(connection.httpAutoLoginSelectors);
    Object.freeze(connection);
    const result = resolveHttpApplicationLogin(connection);
    expect(result.credentials?.username).toBe("website-user@pve");
    expect(result.selectors).toMatchObject({
      usernameSelector: 'input[name="username"]',
      passwordSelector: 'input[name="password"]',
      submitSelector: "#reviewed-login",
    });
    expect(JSON.stringify(connection)).toBe(snapshot);
    expect(
      resolveHttpApplicationLogin(
        base({
          basicAuthUsername: "user@ldap",
          httpApplication: {
            version: 1,
            id: "proxmox",
            loginMode: "form",
            realm: "pve",
          },
        }),
      ).credentials?.username,
    ).toBe("user@ldap");
  });

  it.each(["[", "<input>", "x".repeat(513), "#pass\u0000"])(
    "rejects unsafe selector override without exposing it: %j",
    (selector) => {
      const connection = base({
        httpAutoLoginSelectors: { passwordSelector: selector },
      });
      expect(() => resolveHttpApplicationLogin(connection)).toThrow(
        /Invalid application login selector/,
      );
    },
  );

  it("selector normalizer drops arbitrary properties without changing reviewed fields", () => {
    expect(
      normalizeHttpApplicationSelectors({
        usernameSelector: "#user",
        passwordSelector: "",
        submitSelector: "#submit",
        password: "secret",
        url: "https://elsewhere.example.test",
      }),
    ).toEqual({ usernameSelector: "#user", submitSelector: "#submit" });
  });

  it("round-trips profile metadata through credential-free JSON export/import and independent clone", async () => {
    const connection = base({
      httpApplication: {
        version: 1,
        id: "proxmox",
        loginMode: "form",
        realm: "pve",
      },
      httpAutoLoginSelectors: { passwordSelector: "#pass" },
      httpHeaders: {
        Authorization: "Bearer fixture-header-secret",
        "X-Trace": "trace",
      },
    });
    const snapshot = JSON.stringify(connection);
    const exported = prepareConnectionForExport(connection, false);
    expect(JSON.stringify(exported)).not.toMatch(
      /fixture-(?:website|generic|header)-secret/,
    );
    const [imported] = await importFromJSON(
      JSON.stringify({ connections: [exported] }),
    );
    expect(imported.httpApplication).toEqual(connection.httpApplication);
    expect(imported.httpAutoLoginSelectors).toEqual(
      connection.httpAutoLoginSelectors,
    );
    const clone = prepareConnectionForClone(connection, false);
    expect(clone.httpApplication).toEqual(connection.httpApplication);
    expect(clone.httpApplication).not.toBe(connection.httpApplication);
    expect(clone.password).toBeUndefined();
    expect(clone.basicAuthPassword).toBeUndefined();
    expect(JSON.stringify(connection)).toBe(snapshot);
  });

  it.each(["form", "basic"] as const)(
    "never transmits the reserved export sentinel after %s profile import",
    async (loginMode) => {
      const exported = prepareConnectionForExport(
        base({ httpApplication: { version: 1, id: "portainer", loginMode } }),
        false,
      );
      expect(exported.password).toBe("***ENCRYPTED***");
      expect(exported.basicAuthPassword).toBe("***ENCRYPTED***");
      const [imported] = await importFromJSON(JSON.stringify([exported]));
      expect(imported.password).toBeUndefined();
      expect(imported.basicAuthPassword).toBeUndefined();
      if (loginMode === "form")
        expect(() => resolveHttpApplicationLogin(imported)).toThrow(
          /both|credentials/,
        );
      else
        expect(
          resolveHttpApplicationLogin(imported).credentials?.password,
        ).toBe("");
      expect(
        normalizeImportedAdvancedProtocolConnection(
          base({
            password: "ordinary-password",
            basicAuthPassword: "ordinary-website-password",
          }),
        ).basicAuthPassword,
      ).toBe("ordinary-website-password");
    },
  );

  it.each(["xml", "csv"] as const)(
    "round-trips non-secret profile and selectors in native %s",
    async (format) => {
      const source = prepareConnectionForExport(
        base({
          httpApplication: {
            version: 1,
            id: "proxmox",
            loginMode: "form",
            realm: "pam",
          },
          httpAutoLoginSelectors: {
            usernameSelector: 'input[name="user"], #fallback',
            passwordSelector: "#pass",
            submitSelector: "button[type=submit]",
          },
        }),
        false,
      );
      const text =
        format === "xml"
          ? serializeConnectionsToNativeXml([source])
          : serializeDatasetsToNativeCsv([
              {
                databaseId: "fixture-db",
                databaseName: "Fixture",
                connections: [source],
              },
            ]);
      expect(text).not.toMatch(/fixture-(?:website|generic)-secret/);
      const imported = await (format === "xml"
        ? importFromXML(text)
        : importFromCSV(text));
      expect(imported).toHaveLength(1);
      expect(imported[0].httpApplication).toEqual(source.httpApplication);
      expect(imported[0].httpAutoLoginSelectors).toEqual(
        source.httpAutoLoginSelectors,
      );
      expect(imported[0].username).toBe("website-user");
      expect(imported[0].password).toBeUndefined();
      expect(imported[0].basicAuthPassword).toBeUndefined();
    },
  );

  it.each(["json", "xml", "csv"] as const)(
    "round-trips the Custom application's frame, password-only and pre-step options in %s without a secret",
    async (format) => {
      const httpApplication: HttpApplicationSettings = {
        version: 1,
        id: "custom",
        loginMode: "form",
        customLogin: {
          frame: "appFrame",
          passwordOnly: true,
          preStepSelector: 'a[href="#login"], #tab2',
          submission: "spa",
        },
      };
      const source = prepareConnectionForExport(
        base({
          httpApplication,
          httpAutoLoginSelectors: {
            passwordSelector: "#pin",
            submitSelector: "#go",
          },
        }),
        false,
      );
      expect(source.httpApplication).toEqual(httpApplication);
      const text =
        format === "json"
          ? JSON.stringify({ connections: [source] })
          : format === "xml"
            ? serializeConnectionsToNativeXml([source])
            : serializeDatasetsToNativeCsv([
                {
                  databaseId: "fixture-db",
                  databaseName: "Fixture",
                  connections: [source],
                },
              ]);
      expect(text).not.toMatch(/fixture-(?:website|generic)-secret/);
      const [imported] = await (format === "json"
        ? importFromJSON(text)
        : format === "xml"
          ? importFromXML(text)
          : importFromCSV(text));
      expect(imported.httpApplication).toEqual(httpApplication);
      expect(imported.httpAutoLoginSelectors).toEqual({
        passwordSelector: "#pin",
        submitSelector: "#go",
      });
    },
  );

  it("keeps custom login options to the Custom profile and to their four non-secret fields", () => {
    const customLogin = { frame: "appFrame", preStepSelector: "#tab2" };
    // Another profile cannot borrow them, and an import that tries is blocked.
    for (const id of ["portainer", "generic-form", "zulip", "synology-dsm"]) {
      const imported = normalizeHttpApplicationSettings({
        version: 1,
        id,
        loginMode: "manual",
        customLogin,
      });
      expect(imported).toEqual({
        version: 1,
        id,
        loginMode: "manual",
        invalid: true,
      });
    }
    const columns = serializeNativeAdvancedProtocolSettings(
      importedProfile({
        version: 1,
        id: "custom",
        loginMode: "form",
        customLogin,
        password: "profile-secret",
        authToken: "profile-token",
      }),
    );
    expect(JSON.parse(columns.HttpApplication!)).toEqual({
      version: 1,
      id: "custom",
      loginMode: "form",
      customLogin,
    });
    expect(JSON.stringify(columns)).not.toMatch(/profile-secret|profile-token/);
    // A secret inside the options is not dropped quietly: the whole profile
    // fails closed and the secret is not exported.
    const hostile = serializeNativeAdvancedProtocolSettings(
      importedProfile({
        version: 1,
        id: "custom",
        loginMode: "form",
        customLogin: { ...customLogin, value: "typed-secret" },
      }),
    );
    expect(JSON.parse(hostile.HttpApplication!)).toEqual({
      version: 1,
      id: "custom",
      loginMode: "form",
      invalid: true,
    });
    expect(JSON.stringify(hostile)).not.toContain("typed-secret");
  });

  it("leaves every existing saved profile byte-for-byte: the custom login field is absent unless set", () => {
    // Each right-hand side was produced by the sources before the field
    // existed. Key order is part of the saved bytes.
    const pinned: [unknown, string][] = [
      [
        { version: 1, id: "portainer", loginMode: "form" },
        '{"version":1,"id":"portainer","loginMode":"form"}',
      ],
      [
        { version: 1, id: "custom", loginMode: "form" },
        '{"version":1,"id":"custom","loginMode":"form"}',
      ],
      [
        { version: 1, id: "custom" },
        '{"version":1,"id":"custom","loginMode":"manual"}',
      ],
      [
        { version: 1, id: "proxmox", loginMode: "form", realm: "pve" },
        '{"version":1,"id":"proxmox","loginMode":"form","realm":"pve"}',
      ],
      [
        {
          version: 1,
          id: "joomla",
          loginMode: "form",
          loginPath: "/administrator/",
          joomlaVersion: "5",
        },
        '{"version":1,"id":"joomla","loginMode":"form","loginPath":"/administrator/","joomlaVersion":"5"}',
      ],
      [
        {
          version: 1,
          id: "tacticalrmm",
          loginMode: "form",
          apiOrigin: "https://api.example.com",
          meshOrigin: "https://mesh.example.com:8443",
        },
        '{"version":1,"id":"tacticalrmm","loginMode":"form","apiOrigin":"https://api.example.com","meshOrigin":"https://mesh.example.com:8443"}',
      ],
      [
        {
          version: 1,
          id: "exchange-owa",
          loginMode: "form",
          exchangeOwaMailbox: "shared@example.com",
        },
        '{"version":1,"id":"exchange-owa","loginMode":"form","exchangeOwaMailbox":"shared@example.com"}',
      ],
      [
        { version: 1, id: "amazon-shopping", amazonMarketplace: "DE" },
        '{"version":1,"id":"amazon-shopping","loginMode":"manual","amazonMarketplace":"DE"}',
      ],
      [
        { version: 1, id: "zulip" },
        '{"version":1,"id":"zulip","loginMode":"manual"}',
      ],
      [
        { version: 1, id: "ilo", loginMode: "form" },
        '{"version":1,"id":"ilo","loginMode":"form"}',
      ],
      [
        { version: 1, id: "unknown" },
        '{"version":1,"id":"unknown","loginMode":"manual","invalid":true}',
      ],
    ];
    for (const [saved, bytes] of pinned)
      expect(JSON.stringify(normalizeHttpApplicationSettings(saved))).toBe(
        bytes,
      );
    const custom: Connection = {
      id: "c",
      name: "C",
      protocol: "https",
      hostname: "custom.example.com",
      port: 443,
      isGroup: false,
      createdAt: "2026-09-09T00:00:00.000Z",
      updatedAt: "2026-09-09T00:00:00.000Z",
      httpApplication: { version: 1, id: "custom", loginMode: "form" },
      httpAutoLoginSelectors: {
        usernameSelector: "#u",
        passwordSelector: "#p",
        submitSelector: "#s",
      },
    };
    const row =
      '{"id":"c","name":"C","protocol":"https","hostname":"custom.example.com","port":443,"isGroup":false,"createdAt":"2026-09-09T00:00:00.000Z","updatedAt":"2026-09-09T00:00:00.000Z","httpApplication":{"version":1,"id":"custom","loginMode":"form"},"httpAutoLoginSelectors":{"usernameSelector":"#u","passwordSelector":"#p","submitSelector":"#s"}}';
    expect(JSON.stringify(prepareConnectionForExport(custom, false))).toBe(row);
    expect(
      JSON.stringify(normalizeImportedAdvancedProtocolConnection(custom)),
    ).toBe(row);
    expect(
      serializeNativeAdvancedProtocolSettings(custom).HttpApplication,
    ).toBe('{"version":1,"id":"custom","loginMode":"form"}');
    // No profile and no mode ever gains the key by itself.
    for (const profile of HTTP_APPLICATION_PROFILES)
      for (const loginMode of ["manual", "form", "basic", "digest"] as const)
        expect(
          normalizeHttpApplicationSettings({
            version: 1,
            id: profile.id,
            loginMode,
          }),
        ).not.toHaveProperty("customLogin");
  });

  it("counts custom login options as tab authority: every edit changes the signature and no exclusion covers them", () => {
    const signature = (customLogin?: HttpApplicationSettings["customLogin"]) =>
      nativeBrowserAuthoritySignature(
        base({
          httpApplication: {
            version: 1,
            id: "custom",
            loginMode: "form",
            ...(customLogin ? { customLogin } : {}),
          },
          httpAutoLoginSelectors: {
            usernameSelector: "#u",
            passwordSelector: "#p",
            submitSelector: "#s",
          },
        }),
      );
    const signatures = [
      signature(),
      signature({ frame: "appFrame" }),
      signature({ frame: "otherFrame" }),
      signature({ passwordOnly: true }),
      signature({ preStepSelector: "#tab2" }),
      signature({ preStepSelector: "#tab3" }),
      signature({ submission: "enter" }),
      signature({ submission: "spa" }),
    ];
    expect(signatures.every((value) => typeof value === "string")).toBe(true);
    expect(new Set(signatures).size).toBe(signatures.length);
    // Where a credential is typed is authority, never presentation: the list
    // of fields that leave an open tab alone must not reach these.
    for (const path of NATIVE_BROWSER_AUTHORITY_EXCLUSIONS) {
      if (path[0] === "httpApplication") {
        expect(path).toHaveLength(2);
        expect([
          "exchangeEcpAskMailbox",
          "exchangeEcpMailboxes",
          "exchangeOwaAskMailbox",
          "exchangeOwaMailboxes",
          "exchangeRememberMailbox",
          "exchangeMailboxOrder",
        ]).toContain(path[1]);
      }
      expect(path[0]).not.toBe("httpAutoLoginSelectors");
      expect(path).not.toContain("customLogin");
    }
  });

  it("keeps old native records absent but malformed present profile/selector columns fail-closed", () => {
    expect(
      parseNativeAdvancedProtocolSettings({ Name: "old" }),
    ).not.toHaveProperty("httpApplication");
    for (const record of [
      { HttpApplication: "{" },
      { HttpApplication: "null" },
      {
        HttpApplication: JSON.stringify({
          version: 1,
          id: "portainer",
          loginMode: "form",
        }),
        HttpAutoLoginSelectors: '{"passwordSelector":"["}',
      },
    ]) {
      const parsed = parseNativeAdvancedProtocolSettings(record);
      expect(parsed.httpApplication?.invalid).toBe(true);
      expect(() => resolveHttpApplicationLogin(base(parsed))).toThrow(
        /invalid|unavailable/,
      );
    }
  });

  it("exports only allowlisted profile and selector fields in native columns", () => {
    const source = importedProfile({
      version: 1,
      id: "proxmox",
      loginMode: "form",
      realm: "pve",
      password: "profile-secret",
      authToken: "profile-token",
    });
    source.httpAutoLoginSelectors = {
      passwordSelector: "#password",
      password: "selector-secret",
    } as Connection["httpAutoLoginSelectors"];
    const columns = serializeNativeAdvancedProtocolSettings(source);
    expect(JSON.parse(columns.HttpApplication!)).toEqual({
      version: 1,
      id: "proxmox",
      loginMode: "form",
      realm: "pve",
    });
    expect(JSON.parse(columns.HttpAutoLoginSelectors!)).toEqual({
      passwordSelector: "#password",
    });
    expect(JSON.stringify(columns)).not.toMatch(
      /profile-secret|profile-token|selector-secret|fixture-website-secret/,
    );
  });

  it.each([
    [],
    { passwordSelector: "[" },
    { passwordSelector: "x".repeat(513) },
  ])(
    "refuses malformed native-export selectors instead of losing the override",
    (value) => {
      const source = base({
        httpAutoLoginSelectors: value as Connection["httpAutoLoginSelectors"],
      });
      expect(() => serializeConnectionsToNativeXml([source])).toThrow(
        /Invalid application login selector/,
      );
      expect(() =>
        serializeDatasetsToNativeCsv([
          {
            databaseId: "fixture",
            databaseName: "Fixture",
            connections: [source],
          },
        ]),
      ).toThrow(/Invalid application login selector/);
    },
  );

  it("normalizes case-insensitive native columns and blocks unsupported profile versions", () => {
    const parsed = parseNativeAdvancedProtocolSettings({
      httpapplication:
        '{"version":1,"id":"proxmox","loginMode":"manual","realm":"pve"}',
      httpautologinselectors: '{"passwordSelector":"#pass"}',
    });
    expect(parsed.httpApplication).toEqual({
      version: 1,
      id: "proxmox",
      loginMode: "manual",
      realm: "pve",
    });
    expect(parsed.httpAutoLoginSelectors).toEqual({
      passwordSelector: "#pass",
    });
    const future = parseNativeAdvancedProtocolSettings({
      HttpApplication: '{"version":2,"id":"proxmox","loginMode":"form"}',
    });
    expect(future.httpApplication?.invalid).toBe(true);
  });

  it("includes profiles and selector overrides in foreign-format loss warnings", () => {
    expect(hasAdvancedProtocolSettings(base())).toBe(true);
    expect(
      hasAdvancedProtocolSettings(
        base({
          httpApplication: undefined,
          httpAutoLoginSelectors: { passwordSelector: "#pass" },
        }),
      ),
    ).toBe(true);
    expect(
      hasAdvancedProtocolSettings(base({ httpApplication: undefined })),
    ).toBe(false);
  });

  it("preserves real passwords only when export or clone explicitly includes credentials", () => {
    const source = base();
    for (const result of [
      prepareConnectionForExport(source, true),
      prepareConnectionForClone(source, true),
    ]) {
      expect(result.password).toBe("fixture-generic-secret");
      expect(result.basicAuthPassword).toBe("fixture-website-secret");
      expect(result.httpApplication).toEqual(source.httpApplication);
      expect(result.httpApplication).not.toBe(source.httpApplication);
    }
    expect(
      normalizeImportedAdvancedProtocolConnection(
        base({ password: "", basicAuthPassword: "" }),
      ),
    ).toMatchObject({ password: "", basicAuthPassword: "" });
  });

  it.each(["xml", "csv"] as const)(
    "keeps generic/other-protocol usernames unchanged in native %s",
    async (format) => {
      const sources = [
        base({ id: "generic", httpApplication: undefined }),
        base({ id: "other", protocol: "ssh" }),
      ];
      const text =
        format === "xml"
          ? serializeConnectionsToNativeXml(sources)
          : serializeDatasetsToNativeCsv([
              {
                databaseId: "fixture",
                databaseName: "Fixture",
                connections: sources,
              },
            ]);
      const imported = await (format === "xml"
        ? importFromXML(text)
        : importFromCSV(text));
      expect(imported.map((connection) => connection.username)).toEqual([
        "generic-user",
        "generic-user",
      ]);
      expect(text).not.toMatch(/fixture-website-secret|fixture-generic-secret/);
    },
  );

  it.each(["json", "xml", "csv", "clone"] as const)(
    "preserves a custom profile and its exact reviewed selectors through credential-free %s",
    async (format) => {
      const source = base({
        httpApplication: { version: 1, id: "custom", loginMode: "form" },
        httpAutoLoginSelectors: {
          usernameSelector: 'form[data-login="custom"] input[name="user"]',
          passwordSelector: 'form[data-login="custom"] input[name="pass"]',
          submitSelector: 'form[data-login="custom"] button[type="submit"]',
        },
      });
      const snapshot = JSON.stringify(source);
      const exported = prepareConnectionForExport(source, false);
      let imported: Connection;
      if (format === "clone")
        imported = prepareConnectionForClone(source, false);
      else if (format === "json")
        [imported] = await importFromJSON(JSON.stringify([exported]));
      else if (format === "xml")
        [imported] = await importFromXML(
          serializeConnectionsToNativeXml([exported]),
        );
      else
        [imported] = await importFromCSV(
          serializeDatasetsToNativeCsv([
            {
              databaseId: "fixture",
              databaseName: "Fixture",
              connections: [exported],
            },
          ]),
        );
      expect(imported.httpApplication).toEqual(source.httpApplication);
      expect(imported.httpAutoLoginSelectors).toEqual(
        source.httpAutoLoginSelectors,
      );
      expect(imported.password).toBeUndefined();
      expect(imported.basicAuthPassword).toBeUndefined();
      expect(() => resolveHttpApplicationLogin(imported)).toThrow(
        /both|credentials/,
      );
      expect(
        resolveHttpApplicationLogin({
          ...imported,
          basicAuthUsername: "reviewed-user",
          basicAuthPassword: "fresh-fixture-password",
        }),
      ).toMatchObject({
        upstreamAuthMode: "none",
        autoLogin: true,
        selectors: source.httpAutoLoginSelectors,
      });
      expect(JSON.stringify(source)).toBe(snapshot);
    },
  );

  it.each([
    "{",
    "null",
    '{"passwordSelector":"["}',
    '{"passwordSelector":"' + "x".repeat(513) + '"}',
  ])(
    "does not downgrade a custom profile with malformed imported selectors",
    (selectors) => {
      const imported = parseNativeAdvancedProtocolSettings({
        HttpApplication: '{"version":1,"id":"custom","loginMode":"form"}',
        HttpAutoLoginSelectors: selectors,
      });
      expect(imported.httpApplication?.invalid).toBe(true);
      expect(() => resolveHttpApplicationLogin(base(imported))).toThrow(
        /invalid|unavailable/,
      );
    },
  );
});
