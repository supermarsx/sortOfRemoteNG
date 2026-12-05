import { describe, expect, it } from "vitest";
import { HOSTED_DASHBOARD_PROFILES } from "../../src/utils/connection/hostedDashboardProfiles";
import {
  HTTP_APPLICATION_PROFILES,
  FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS,
  getFirstPartyGoogleHostedApplicationUrl,
  getHttpApplicationLoginModes,
  getHttpApplicationProfile,
  normalizeHttpApplicationSettings,
} from "../../src/utils/connection/httpApplicationProfiles";
import {
  resolveHttpApplicationLogin,
  validateHttpApplicationTarget,
} from "../../src/utils/auth/httpApplicationLogin";
import { getHttpApplicationIconSuggestion } from "../../src/utils/icons/httpApplicationIconSuggestions";
import { HOSTED_DASHBOARD_ICON_SUGGESTIONS } from "../../src/utils/icons/hostedDashboardIconSuggestions";
import type { Connection } from "../../src/types/connection/connection";

const ids = [
  "namecheap",
  "network-solutions",
  "time4vps",
  "contabo",
  "chatgpt",
  "claude",
  "openrouter",
  "gitlab-com",
  "gitlab-self-hosted",
  "google-account",
  "google-cloud-console",
  "google-analytics",
  "google-tag-manager",
  "google-business-profile",
  "google-search-console",
  "google-ads",
  "facebook",
  "instagram",
  "linkedin",
  "hpe-greenlake",
  "adobe",
  "youtube",
  "zoom",
  "icloud",
  "ovhcloud",
  "ptisp",
  "marcaria",
  "freedns",
  "registro-br",
  "sqlpad",
  "eaton-ups",
  "gmail",
  "outlook-online",
  "exchange-online-admin",
  "exchange-owa",
  "ddwrt",
  "freshtomato",
];
const connection = (
  id: string,
  loginMode: "manual" | "form" | "basic" | "digest" = "manual",
): Partial<Connection> => ({
  protocol: "https",
  hostname: "fixture.test",
  port: 443,
  authType: "basic",
  username: "fixture-account",
  password: "fixture-password",
  httpAutoLogin: true,
  httpHeaders: { Authorization: "Bearer fixture-not-for-website" },
  httpApplication: { version: 1, id, loginMode },
});

describe("source-reviewed dashboard presets", () => {
  it("owns canonical HTTPS destinations for every first-party Google web profile", () => {
    expect(FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS).toEqual([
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
    ]);
    for (const id of FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS) {
      const destination = getFirstPartyGoogleHostedApplicationUrl(id);
      expect(destination).toBe(getHttpApplicationProfile(id)?.hostedLoginUrl);
      expect(new URL(destination!).protocol).toBe("https:");
    }
    expect(
      getFirstPartyGoogleHostedApplicationUrl("cloudflare"),
    ).toBeUndefined();
    expect(getHttpApplicationProfile("gdrive")?.hostedLoginUrl).toBe(
      "https://drive.google.com/drive/",
    );
  });

  it("registers exactly the requested distinct providers without duplicating Gitea", () => {
    expect(HOSTED_DASHBOARD_PROFILES.map((p) => p.id)).toEqual(ids);
    expect(
      HTTP_APPLICATION_PROFILES.filter((p) => p.id === "gitea"),
    ).toHaveLength(1);
    expect(new Set(HTTP_APPLICATION_PROFILES.map((p) => p.id)).size).toBe(
      HTTP_APPLICATION_PROFILES.length,
    );
    expect(Object.keys(HOSTED_DASHBOARD_ICON_SUGGESTIONS)).toEqual(ids);
    for (const p of HOSTED_DASHBOARD_PROFILES) {
      const effective = getHttpApplicationProfile(p.id)!;
      if (effective.declarativeLogin) {
        expect(effective).toMatchObject({
          id: p.id,
          label: p.label,
          category: p.category,
          capability: p.capability,
          hostedLoginUrl: p.hostedLoginUrl,
        });
        expect(effective.declarativeLogin.loginSteps.length).toBeGreaterThan(0);
        expect(getHttpApplicationLoginModes(effective)).toContain("form");
      } else expect(effective).toBe(p);
      expect(normalizeHttpApplicationSettings({ id: p.id })).toMatchObject({
        id: p.id,
        loginMode: "manual",
      });
      expect(getHttpApplicationIconSuggestion(connection(p.id))?.icon.key).toBe(
        HOSTED_DASHBOARD_ICON_SUGGESTIONS[
          p.id as keyof typeof HOSTED_DASHBOARD_ICON_SUGGESTIONS
        ],
      );
    }
  });

  it.each(
    HOSTED_DASHBOARD_PROFILES.filter(
      (p) =>
        p.hostedLoginUrl &&
        p.id !== "ptisp" &&
        // Reviewed single forms: tests/utils/reviewedPortalForms.test.ts.
        p.id !== "freedns" &&
        p.id !== "registro-br" &&
        p.id !== "instagram" &&
        p.id !== "linkedin" &&
        p.id !== "chatgpt" &&
        p.id !== "claude" &&
        !FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS.includes(
          p.id as (typeof FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS)[number],
        ),
    ),
  )(
    "$id pins its HTTPS host, keeps credentials inert and does not invent MFA selectors",
    (p) => {
      const url = new URL(p.hostedLoginUrl!);
      expect(url.protocol).toBe("https:");
      expect(url.username + url.password + url.search + url.hash).toBe("");
      expect(p.capability).toBe("manual");
      expect(p.requiresHttps).toBe(true);
      expect(p.selectors).toBeUndefined();
      expect(p.totpChallenges).toBeUndefined();
      expect(getHttpApplicationLoginModes(p)).toEqual(["manual"]);
      expect(resolveHttpApplicationLogin(connection(p.id))).toEqual({
        credentials: null,
        upstreamAuthMode: "none",
        autoLogin: false,
      });
      expect(() =>
        resolveHttpApplicationLogin(connection(p.id, "form")),
      ).toThrow(
        getHttpApplicationProfile(p.id)?.declarativeLogin
          ? /native browser engine/
          : /invalid|unavailable/,
      );
      expect(() =>
        validateHttpApplicationTarget(connection(p.id), url.href),
      ).not.toThrow();
      for (const unsafe of [
        url.href.replace("https:", "http:"),
        `https://wrong.test${url.pathname}`,
        `https://${url.hostname}.attacker.test${url.pathname}`,
        `https://${url.hostname}:8443${url.pathname}`,
        `https://user:secret@${url.hostname}${url.pathname}`,
      ]) {
        expect(() =>
          validateHttpApplicationTarget(connection(p.id), unsafe),
        ).toThrow(/requires HTTPS/);
      }
      expect(p.description).toMatch(/system browser/);
    },
  );

  it.each(FIRST_PARTY_GOOGLE_HTTP_APPLICATION_IDS)(
    "%s uses the exact staged Google sign-in and TOTP contract",
    (id) => {
      const p = getHttpApplicationProfile(id)!;
      expect(p.capability).toBe("known-form");
      expect(p.loginFlow).toBe("google");
      expect(getHttpApplicationLoginModes(p)).toEqual(["manual", "form"]);
      expect(p.selectors).toBeUndefined();
      expect(p.totpChallenges).toEqual([
        expect.objectContaining({
          submission: "google",
          origins: ["https://accounts.google.com"],
        }),
      ]);
      expect(resolveHttpApplicationLogin(connection(id, "form"))).toMatchObject(
        {
          upstreamAuthMode: "google-form",
          autoLogin: true,
        },
      );
    },
  );

  it("offers the reviewed Time4VPS form only in the native engine and keeps manual consent as the default", () => {
    const profile = getHttpApplicationProfile("time4vps")!;
    expect(profile.hostedLoginUrl).toBe(
      "https://billing.time4vps.com/clientarea/",
    );
    expect(profile.capability).toBe("manual");
    expect(profile.selectors).toBeUndefined();
    expect(profile.declarativeLoginMode).toBe("exclusive");
    expect(profile.declarativeLogin?.credentialOrigins).toEqual([
      "https://billing.time4vps.com",
    ]);
    expect(profile.declarativeLogin?.loginSteps[0]).toMatchObject({
      kind: "form",
      origin: "https://billing.time4vps.com",
      paths: ["/clientarea/"],
    });
    expect(getHttpApplicationLoginModes(profile)).toEqual(["manual", "form"]);
    expect(profile.totpChallenges).toBeUndefined();
    expect(resolveHttpApplicationLogin(connection("time4vps"))).toMatchObject({
      credentials: null,
      autoLogin: false,
    });
    expect(() =>
      resolveHttpApplicationLogin(connection("time4vps", "form")),
    ).toThrow(/native browser engine/);
  });

  it("keeps mail, local GitLab and device targets separate from public account hosts", () => {
    for (const id of [
      "gitlab-self-hosted",
      "sqlpad",
      "eaton-ups",
      "exchange-owa",
    ]) {
      const p = getHttpApplicationProfile(id)!;
      expect(p.hostedLoginUrl).toBeUndefined();
      expect(() =>
        validateHttpApplicationTarget(
          connection(id),
          "https://internal.test:9443/",
        ),
      ).not.toThrow();
      expect(() =>
        validateHttpApplicationTarget(connection(id), "http://internal.test/"),
      ).toThrow(/HTTPS/);
    }
    expect(getHttpApplicationProfile("exchange-owa")?.loginPath).toBe("/owa/");
    expect(getHttpApplicationProfile("outlook-online")?.hostedLoginUrl).toBe(
      "https://outlook.office.com/mail/",
    );
    expect(getHttpApplicationProfile("gitlab-com")?.capability).toBe("manual");
  });

  it("offers opt-in native Microsoft Entra sign-in for Exchange Online administration", () => {
    const profile = getHttpApplicationProfile("exchange-online-admin")!;
    expect(profile).toMatchObject({
      label: "Exchange Online Admin Center",
      hostedLoginUrl: "https://admin.exchange.microsoft.com/",
      declarativeLoginMode: "exclusive",
      declarativeLogin: {
        credentialOrigins: ["https://login.microsoftonline.com"],
      },
    });
    expect(getHttpApplicationLoginModes(profile)).toEqual(["manual", "form"]);
    expect(
      profile.declarativeLogin?.loginSteps.map(({ kind }) => kind),
    ).toEqual(["identifier", "submit", "password", "submit"]);
  });

  it.each(["ddwrt", "freshtomato"])(
    "%s offers only explicit Basic or manual, never form/Digest inference",
    (id) => {
      expect(
        getHttpApplicationLoginModes(getHttpApplicationProfile(id)!),
      ).toEqual(["manual", "basic"]);
      expect(resolveHttpApplicationLogin(connection(id))).toMatchObject({
        autoLogin: false,
        credentials: null,
      });
      expect(resolveHttpApplicationLogin(connection(id, "basic"))).toEqual({
        credentials: {
          username: "fixture-account",
          password: "fixture-password",
        },
        autoLogin: false,
        upstreamAuthMode: "basic",
      });
      expect(() =>
        resolveHttpApplicationLogin(connection(id, "digest")),
      ).toThrow();
      expect(() =>
        resolveHttpApplicationLogin(connection(id, "form")),
      ).toThrow();
    },
  );

  it.each(["gitlab-self-hosted", "sqlpad"])(
    "%s resolves exact reviewed form controls with no HTTP Authorization",
    (id) => {
      expect(
        getHttpApplicationLoginModes(getHttpApplicationProfile(id)!),
      ).toEqual(["manual", "form"]);
      expect(resolveHttpApplicationLogin(connection(id, "form"))).toMatchObject(
        {
          autoLogin: true,
          upstreamAuthMode: "none",
          selectors: getHttpApplicationProfile(id)!.selectors,
        },
      );
    },
  );
});
