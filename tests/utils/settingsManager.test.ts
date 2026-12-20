import { describe, it, expect, beforeEach, vi } from "vitest";
// @ts-expect-error - no type declarations for jsdom
import { JSDOM } from "jsdom";
import {
  SettingsManager,
  _resetInMemorySettingsStore,
} from "../../src/utils/settings/settingsManager";
import { _resetInvokeCache } from "../../src/utils/tauri/invoke";
import type { GlobalSettings } from "../../src/types/settings/settings";
import { normalizeWebsiteDarkModeSettings } from "../../src/utils/connection/websiteDarkMode";

let dom: JSDOM;

/**
 * The disk-backed `settings.json` blob that the fake Tauri backend serves.
 * `read_app_settings` returns it; `write_app_settings` shallow-merges its
 * `patch` into it — mirroring the real backend's partial-merge semantics.
 * Reset to `null` between cases (cold start = no stored settings).
 */
let fakeStoredSettings: Record<string, unknown> | null = null;

/**
 * Install a fake `window.__TAURI__.core.invoke` so `getInvoke()` resolves
 * the legacy global path (cheap, never cached). This replaces the removed
 * IndexedDB seeding: the desktop settings store is now `settings.json` via
 * the backend, and these tests exercise that authoritative path with an
 * in-memory stand-in for the disk file. `read_app_settings` returns only
 * the keys actually stored (preserving "absent key" semantics that the old
 * partial `IndexedDbService.setItem('mremote-settings', …)` seeds relied
 * on); `write_app_settings` shallow-merges the patch like the real backend.
 */
function installFakeTauri(): void {
  const invoke = async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "read_app_settings") {
      return fakeStoredSettings;
    }
    if (cmd === "write_app_settings") {
      const patch = (args?.patch ?? {}) as Record<string, unknown>;
      fakeStoredSettings = { ...(fakeStoredSettings ?? {}), ...patch };
      return null;
    }
    return null;
  };
  (globalThis as any).__TAURI__ = { core: { invoke } };
}

beforeEach(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>");
  (global as any).window = dom.window;
  (global as any).document = dom.window.document;
  SettingsManager.resetInstance();
  // Settings no longer persist via IndexedDB. Reset every per-suite settings
  // surface so a value stored in one test can't leak into the next, and make
  // sure no stale Tauri invoke is memoised from another suite.
  fakeStoredSettings = null;
  _resetInMemorySettingsStore();
  _resetInvokeCache();
  installFakeTauri();
});

/**
 * Seed persistence "as if from a prior run" by writing exactly the given
 * keys into the fake `settings.json` store — the modern replacement for the
 * removed `IndexedDbService.setItem('mremote-settings', seed)` calls. Only
 * the supplied keys are present (not a full default blob), preserving the
 * "this key was never stored" semantics the load/migration logic depends on.
 */
function seedStoredSettings(seed: Partial<GlobalSettings>): void {
  fakeStoredSettings = { ...(fakeStoredSettings ?? {}), ...seed };
}

describe("default connection preference", () => {
  it("defaults existing settings without a preference to HTTPS", async () => {
    seedStoredSettings({ language: "en-US" });
    expect(
      (await SettingsManager.getInstance().loadSettings())
        .defaultConnectionProtocol,
    ).toBe("https");
  });

  it.each(["rdp", "ssh", "vnc", "http", "https", "telnet"] as const)(
    "preserves the explicit %s preference through save and reload",
    async (protocol) => {
      const manager = SettingsManager.getInstance();
      await manager.loadSettings();
      await manager.saveSettings({ defaultConnectionProtocol: protocol });
      expect(fakeStoredSettings?.defaultConnectionProtocol).toBe(protocol);
      SettingsManager.resetInstance();
      expect(
        (await SettingsManager.getInstance().loadSettings())
          .defaultConnectionProtocol,
      ).toBe(protocol);
    },
  );

  it("normalizes an invalid stored preference to HTTPS", async () => {
    fakeStoredSettings = { defaultConnectionProtocol: "browser" };
    expect(
      (await SettingsManager.getInstance().loadSettings())
        .defaultConnectionProtocol,
    ).toBe("https");
  });
});

describe("RDP close policy defaults", () => {
  it("disconnects by default when the close policy is absent", async () => {
    const settings = await SettingsManager.getInstance().loadSettings();
    expect(settings.rdpSessionClosePolicy).toBe("disconnect");
    expect(settings.rdpDefaults.sessionClosePolicy).toBe("disconnect");
  });

  it("keeps a saved detach policy", async () => {
    fakeStoredSettings = { rdpSessionClosePolicy: "detach" };
    const settings = await SettingsManager.getInstance().loadSettings();
    expect(settings.rdpSessionClosePolicy).toBe("detach");
  });
});

describe("tab opening preferences", () => {
  it("adds foreground editor/tool defaults while preserving legacy background choices", async () => {
    seedStoredSettings({
      openConnectionInBackground: true,
      openWinmgmtToolInBackground: true,
    });
    const settings = await SettingsManager.getInstance().loadSettings();
    expect(settings).toMatchObject({
      openConnectionInBackground: true,
      openWinmgmtToolInBackground: true,
      openConnectionEditorInBackground: false,
      openToolInBackground: false,
    });
  });

  it("persists both new settings through the known-settings allowlist and reload", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    await manager.saveSettings({
      openConnectionEditorInBackground: true,
      openToolInBackground: true,
    });
    SettingsManager.resetInstance();
    expect(await SettingsManager.getInstance().loadSettings()).toMatchObject({
      openConnectionEditorInBackground: true,
      openToolInBackground: true,
      openConnectionInBackground: false,
      openWinmgmtToolInBackground: false,
    });
  });
});

describe("folder icon appearance persistence", () => {
  it("persists website appearance and custom presets without granting connection consent", async () => {
    const manager = SettingsManager.getInstance();
    const initial = await manager.loadSettings();
    expect(initial.websiteDarkMode).toEqual(
      normalizeWebsiteDarkModeSettings(undefined),
    );
    const appearance = normalizeWebsiteDarkModeSettings(undefined);
    appearance.defaults.brightness = 85;
    appearance.presets = [
      {
        id: "local",
        name: "Local preset",
        theme: { ...appearance.defaults, mode: "filter" },
      },
    ];
    await manager.saveSettings({ websiteDarkMode: appearance });
    SettingsManager.resetInstance();
    expect(
      (await SettingsManager.getInstance().loadSettings()).websiteDarkMode,
    ).toEqual(appearance);
    expect(fakeStoredSettings).not.toHaveProperty("forceDark");
    expect(fakeStoredSettings).not.toHaveProperty("httpAutomation");
    const before = structuredClone(fakeStoredSettings);
    await expect(
      SettingsManager.getInstance().saveSettings({
        websiteDarkMode: {
          ...appearance,
          defaults: {
            ...appearance.defaults,
            customCss: "a{background:url(https://example.test)}",
          },
        },
      }),
    ).rejects.toThrow();
    expect(fakeStoredSettings).toEqual(before);
  });
  it("defaults Documents visibility on and preserves explicit false/true through native settings reload", async () => {
    const manager = SettingsManager.getInstance();
    expect((await manager.loadSettings()).showDocumentsIcon).toBe(true);
    await manager.saveSettings({ showDocumentsIcon: false });
    expect(fakeStoredSettings?.showDocumentsIcon).toBe(false);
    SettingsManager.resetInstance();
    const reloaded = SettingsManager.getInstance();
    expect((await reloaded.loadSettings()).showDocumentsIcon).toBe(false);
    await reloaded.saveSettings({ showDocumentsIcon: true });
    SettingsManager.resetInstance();
    expect(
      (await SettingsManager.getInstance().loadSettings()).showDocumentsIcon,
    ).toBe(true);
  });
  it("normalizes malformed loaded Documents visibility to its enabled default", async () => {
    fakeStoredSettings = { showDocumentsIcon: "false" };
    expect(
      (await SettingsManager.getInstance().loadSettings()).showDocumentsIcon,
    ).toBe(true);
  });
  it("normalizes malformed loaded and patched values", async () => {
    fakeStoredSettings = {
      folderIconColorMode: "unsafe",
      folderIconCustomColor: "url(invalid)",
    };
    const manager = SettingsManager.getInstance();
    expect(await manager.loadSettings()).toMatchObject({
      folderIconColorMode: "default",
      folderIconCustomColor: "#f59e0b",
    });
    await manager.saveSettings({
      folderIconColorMode: "invalid",
      folderIconCustomColor: "#abc;",
    } as any);
    expect(fakeStoredSettings).toMatchObject({
      folderIconColorMode: "default",
      folderIconCustomColor: "#f59e0b",
    });
  });

  it.each(["default", "accent", "custom"] as const)(
    "persists %s mode and a valid custom color without changing other settings",
    async (mode) => {
      const manager = SettingsManager.getInstance();
      await manager.loadSettings();
      await manager.saveSettings({
        folderIconColorMode: mode,
        folderIconCustomColor: "#AB12EF",
        colorScheme: "green",
      });
      SettingsManager.resetInstance();
      expect(await SettingsManager.getInstance().loadSettings()).toMatchObject({
        folderIconColorMode: mode,
        folderIconCustomColor: "#ab12ef",
        colorScheme: "green",
      });
    },
  );
});

describe("SSH external link global opt-in persistence", () => {
  it.each([undefined, null, false, "true", "false", 1, {}, []])(
    "normalizes a missing or malformed stored opt-in (%j) to disabled",
    async (value) => {
      fakeStoredSettings = { language: "en-US", allowSshExternalLinks: value };
      expect(
        (await SettingsManager.getInstance().loadSettings())
          .allowSshExternalLinks,
      ).toBe(false);
    },
  );

  it("persists explicit enabling and disabling across reloads", async () => {
    const manager = SettingsManager.getInstance();
    expect((await manager.loadSettings()).allowSshExternalLinks).toBe(false);
    await manager.saveSettings({ allowSshExternalLinks: true });
    expect(fakeStoredSettings?.allowSshExternalLinks).toBe(true);
    SettingsManager.resetInstance();
    const reloaded = SettingsManager.getInstance();
    expect((await reloaded.loadSettings()).allowSshExternalLinks).toBe(true);
    await reloaded.saveSettings({ allowSshExternalLinks: false });
    SettingsManager.resetInstance();
    expect(
      (await SettingsManager.getInstance().loadSettings())
        .allowSshExternalLinks,
    ).toBe(false);
  });
});

describe("recording deletion confirmation persistence", () => {
  it("defaults on for existing installations without the setting", async () => {
    seedStoredSettings({ language: "en-US" });
    expect(
      (await SettingsManager.getInstance().loadSettings())
        .confirmDeleteRecording,
    ).toBe(true);
  });

  it("persists disabling confirmation across a settings manager reload", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    await manager.saveSettings({ confirmDeleteRecording: false });
    expect(fakeStoredSettings?.confirmDeleteRecording).toBe(false);
    SettingsManager.resetInstance();
    expect(
      (await SettingsManager.getInstance().loadSettings())
        .confirmDeleteRecording,
    ).toBe(false);
  });
});

describe("dev console visibility preference", () => {
  it("defaults off when a legacy settings file has no visibility key", async () => {
    seedStoredSettings({ language: "en-US" });
    expect(
      (await SettingsManager.getInstance().loadSettings()).showDevtoolsIcon,
    ).toBe(false);
  });

  it("preserves an explicitly saved enabled preference", async () => {
    seedStoredSettings({ showDevtoolsIcon: true });
    expect(
      (await SettingsManager.getInstance().loadSettings()).showDevtoolsIcon,
    ).toBe(true);
  });

  it("persists disabling and re-enabling the existing preference across reloads", async () => {
    seedStoredSettings({ showDevtoolsIcon: true });
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    await manager.saveSettings({ showDevtoolsIcon: false });
    expect(fakeStoredSettings?.showDevtoolsIcon).toBe(false);
    SettingsManager.resetInstance();
    const reloaded = SettingsManager.getInstance();
    expect((await reloaded.loadSettings()).showDevtoolsIcon).toBe(false);
    await reloaded.saveSettings({ showDevtoolsIcon: true });
    SettingsManager.resetInstance();
    expect(
      (await SettingsManager.getInstance().loadSettings()).showDevtoolsIcon,
    ).toBe(true);
  });
});

describe("SettingsManager colorScheme", () => {
  it("defaults to blue", async () => {
    const manager = SettingsManager.getInstance();
    const settings = await manager.loadSettings();
    expect(settings.colorScheme).toBe("blue");
  });

  it("persists colorScheme changes", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    await manager.saveSettings({ colorScheme: "green" });

    SettingsManager.resetInstance();
    const again = SettingsManager.getInstance();
    const loaded = await again.loadSettings();
    expect(loaded.colorScheme).toBe("green");
  });

  it("accepts grey colorScheme", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    await manager.saveSettings({ colorScheme: "grey" });

    SettingsManager.resetInstance();
    const again = SettingsManager.getInstance();
    const loaded = await again.loadSettings();
    expect(loaded.colorScheme).toBe("grey");
  });
});

describe("SettingsManager save-before-load race", () => {
  it("does not clobber stored settings when a partial save races the initial load", async () => {
    // Seed storage with a non-default user config, as if from a prior run.
    seedStoredSettings({
      colorScheme: "green",
      theme: "light",
      autoSaveEnabled: true,
    });

    const manager = SettingsManager.getInstance();

    // Simulate a startup saver (e.g. window-geometry persistence) firing a
    // partial save WITHOUT first awaiting loadSettings(). The save must wait
    // for the load internally so it merges onto the stored config, not the
    // in-memory defaults.
    await manager.saveSettings({
      windowSize: { width: 800, height: 600 },
    } as any);

    SettingsManager.resetInstance();
    const reloaded = await SettingsManager.getInstance().loadSettings();

    // The pre-existing custom values must survive.
    expect(reloaded.colorScheme).toBe("green");
    expect(reloaded.theme).toBe("light");
    expect(reloaded.autoSaveEnabled).toBe(true);
    // And the new partial value must be persisted too.
    expect(reloaded.windowSize).toEqual({ width: 800, height: 600 });
  });
});

describe("SettingsManager loadSettings", () => {
  it("backfills REST API rate-limit defaults in partial legacy snapshots", async () => {
    seedStoredSettings({
      restApi: {
        enabled: true,
      } as GlobalSettings["restApi"],
    });

    const settings = await SettingsManager.getInstance().loadSettings();
    expect(settings.restApi.enabled).toBe(true);
    expect(settings.restApi.rateLimiting).toBe(true);
    expect(settings.restApi.maxRequestsPerMinute).toBe(60);
    expect(settings.restApi.port).toBeUndefined();
  });

  it("preserves explicit false and zero in partial legacy REST API snapshots", async () => {
    seedStoredSettings({
      restApi: {
        enabled: true,
        rateLimiting: false,
        maxRequestsPerMinute: 0,
      } as GlobalSettings["restApi"],
    });

    const settings = await SettingsManager.getInstance().loadSettings();
    expect(settings.restApi.enabled).toBe(true);
    expect(settings.restApi.rateLimiting).toBe(false);
    expect(settings.restApi.maxRequestsPerMinute).toBe(0);
    expect(settings.restApi.port).toBeUndefined();
  });

  it("round-trips an explicit local-debug rate-limit opt-out and zero", async () => {
    const manager = SettingsManager.getInstance();
    const defaults = await manager.loadSettings();

    await manager.saveSettings({
      restApi: {
        ...defaults.restApi,
        rateLimiting: false,
        maxRequestsPerMinute: 0,
      },
    });
    SettingsManager.resetInstance();

    const restored = await SettingsManager.getInstance().loadSettings();
    expect(restored.restApi.rateLimiting).toBe(false);
    expect(restored.restApi.maxRequestsPerMinute).toBe(0);
  });

  it("defaults to bounded SSH recovery and preserves explicit persisted choices", async () => {
    const defaults = await SettingsManager.getInstance().loadSettings();

    expect(defaults.autoReconnectOnDisconnect).toBe(true);
    expect(defaults.autoReconnectMaxAttempts).toBe(20);
    expect(defaults.autoReconnectDelaySecs).toBe(2);
    expect(defaults.autoReconnectBackoff).toBe("exponential");
    expect(defaults.autoReconnectMaxDelaySecs).toBe(30);
    expect(defaults.sshTerminal.tcpOptions).toMatchObject({
      tcpKeepAlive: true,
      soKeepAlive: true,
      keepAliveInterval: 30,
      keepAliveProbes: 3,
    });

    await SettingsManager.getInstance().saveSettings({
      autoReconnectOnDisconnect: false,
      autoReconnectMaxAttempts: 4,
      autoReconnectDelaySecs: 9,
      autoReconnectBackoff: "fixed",
      autoReconnectMaxDelaySecs: 50,
    });
    SettingsManager.resetInstance();

    const restored = await SettingsManager.getInstance().loadSettings();
    expect(restored.autoReconnectOnDisconnect).toBe(false);
    expect(restored.autoReconnectMaxAttempts).toBe(4);
    expect(restored.autoReconnectDelaySecs).toBe(9);
    expect(restored.autoReconnectBackoff).toBe("fixed");
    expect(restored.autoReconnectMaxDelaySecs).toBe(50);
  });

  it("deep-merges SSH settings from older persisted snapshots", async () => {
    seedStoredSettings({
      sshTerminal: {
        tcpOptions: {
          keepAliveInterval: 45,
        },
      },
      sshConnection: {
        keepAliveInterval: 75,
      },
    } as any);

    const settings = await SettingsManager.getInstance().loadSettings();
    expect(settings.sshTerminal.tcpOptions.keepAliveInterval).toBe(45);
    expect(settings.sshTerminal.tcpOptions.tcpKeepAlive).toBe(true);
    expect(settings.sshTerminal.tcpOptions.keepAliveProbes).toBe(3);
    expect(settings.sshConnection.keepAliveInterval).toBe(75);
    expect(settings.sshConnection.preferredAuthMethods).toEqual([
      "publickey",
      "keyboard-interactive",
      "password",
    ]);
  });

  it("applies default network discovery TTLs when missing", async () => {
    seedStoredSettings({
      networkDiscovery: { cacheTTL: 12345 },
    } as any);
    const manager = SettingsManager.getInstance();
    const settings = await manager.loadSettings();

    expect(settings.networkDiscovery.cacheTTL).toBe(12345);
    expect(settings.networkDiscovery.hostnameTtl).toBe(300000);
    expect(settings.networkDiscovery.macTtl).toBe(300000);
  });

  it("normalizes persisted VNC discovery to native RFB without losing custom scan settings", async () => {
    seedStoredSettings({
      networkDiscovery: {
        timeout: 4321,
        customPorts: { vnc: [5999] },
        probeStrategies: {
          http: ["http"],
          vnc: ["websocket", "rfb"],
        },
      },
    } as any);

    const manager = SettingsManager.getInstance();
    const settings = await manager.loadSettings();

    expect(settings.networkDiscovery.timeout).toBe(4321);
    expect(settings.networkDiscovery.customPorts.vnc).toEqual([5999]);
    expect(settings.networkDiscovery.probeStrategies.http).toEqual(["http"]);
    expect(settings.networkDiscovery.probeStrategies.vnc).toEqual(["rfb"]);

    await manager.saveSettings({
      networkDiscovery: {
        ...settings.networkDiscovery,
        probeStrategies: {
          ...settings.networkDiscovery.probeStrategies,
          vnc: ["websocket"],
        },
      },
    });
    const persisted = fakeStoredSettings?.networkDiscovery as
      GlobalSettings["networkDiscovery"] | undefined;
    expect(persisted?.timeout).toBe(4321);
    expect(persisted?.customPorts.vnc).toEqual([5999]);
    expect(persisted?.probeStrategies.vnc).toEqual(["rfb"]);
  });

  it("defaults SSH trust policy to always-ask while preserving explicit stored values", async () => {
    seedStoredSettings({
      theme: "dark",
    });

    const manager = SettingsManager.getInstance();
    const settings = await manager.loadSettings();
    expect(settings.sshTrustPolicy).toBe("always-ask");

    await manager.saveSettings({ sshTrustPolicy: "strict" });
    SettingsManager.resetInstance();

    const reloaded = await SettingsManager.getInstance().loadSettings();
    expect(reloaded.sshTrustPolicy).toBe("strict");
  });

  it("defaults trust policies to root tofu with inherited certificate categories", async () => {
    const manager = SettingsManager.getInstance();
    const settings = await manager.loadSettings();

    expect(settings.trustPolicy).toBe("tofu");
    expect(settings.httpsTrustPolicy).toBe("inherit");
    expect(settings.httpsCaTrustMode).toBe("system");
    expect(settings.certificateTrustPolicy).toBe("inherit");
    expect(settings.rdpTrustPolicy).toBe("inherit");
    expect(settings.sshTrustPolicy).toBe("always-ask");
    expect(settings.tlsTrustPolicy).toBe("tofu");
  });

  it("persists the HTTPS CA preference and conservatively loads malformed values", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    await manager.saveSettings({ httpsCaTrustMode: "review" });
    SettingsManager.resetInstance();
    expect(
      (await SettingsManager.getInstance().loadSettings()).httpsCaTrustMode,
    ).toBe("review");
    await expect(
      SettingsManager.getInstance().saveSettings({
        httpsCaTrustMode: "unsafe",
      } as unknown as Partial<GlobalSettings>),
    ).rejects.toThrow();
    SettingsManager.resetInstance();
    fakeStoredSettings = null;
    seedStoredSettings({
      httpsCaTrustMode: "unsafe",
    } as unknown as Partial<GlobalSettings>);
    expect(
      (await SettingsManager.getInstance().loadSettings()).httpsCaTrustMode,
    ).toBe("review");
  });

  it("backfills HTTPS trust policy from legacy TLS only when HTTPS is absent", async () => {
    seedStoredSettings({
      tlsTrustPolicy: "strict",
    });

    const legacyOnly = await SettingsManager.getInstance().loadSettings();
    expect(legacyOnly.httpsTrustPolicy).toBe("strict");
    expect(legacyOnly.certificateTrustPolicy).toBe("inherit");
    expect(legacyOnly.tlsTrustPolicy).toBe("strict");

    SettingsManager.resetInstance();
    // Fresh store with HTTPS explicitly set — the backfill must NOT override it.
    fakeStoredSettings = null;
    seedStoredSettings({
      httpsTrustPolicy: "always-trust",
      tlsTrustPolicy: "strict",
    });

    const explicitHttps = await SettingsManager.getInstance().loadSettings();
    expect(explicitHttps.httpsTrustPolicy).toBe("always-trust");
    expect(explicitHttps.certificateTrustPolicy).toBe("inherit");
    expect(explicitHttps.tlsTrustPolicy).toBe("strict");
  });
});

describe("SettingsManager.benchmarkKeyDerivation", () => {
  it("returns a positive iteration count and logs completion", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();

    // Use a short target time (10ms) and short max time (100ms) to ensure test completes quickly
    const iterations = await manager.benchmarkKeyDerivation(0.01, 0.1);

    expect(iterations).toBeGreaterThan(0);
    const [last] = manager.getActionLog();
    expect(last.action).toBe("Key derivation benchmark completed");
  });

  it("throws when required Web APIs are missing", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();

    const originalPerformance = globalThis.performance;
    // Remove performance API to simulate unsupported environment
    // @ts-expect-error: simulate unsupported environment
    globalThis.performance = undefined;

    await expect(manager.benchmarkKeyDerivation(0.01)).rejects.toThrow();

    globalThis.performance = originalPerformance;
  });

  it("stops when exceeding max time and returns last iteration count", async () => {
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    // Mock performance.now to simulate time passing quickly
    let time = 0;
    const nowSpy = vi
      .spyOn(globalThis.performance, "now")
      .mockImplementation(() => {
        time += 100; // increase by 100ms each call
        return time;
      });

    const iterations = await manager.benchmarkKeyDerivation(5, 0.03); // 30ms max

    expect(iterations).toBe(10000);

    nowSpy.mockRestore();
  });
});

describe("runtime window label metadata", () => {
  it.each([
    { label: "detached-session-7", expected: "detached-session-7" },
    { label: undefined, expected: "main" },
    { label: "", expected: "main" },
    { label: 42, expected: "main" },
  ])(
    "retains the actual injected label or uses the normal-browser fallback ($label)",
    async ({ label, expected }) => {
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        value: { metadata: { currentWindow: { label } } },
      });
      vi.resetModules();
      const { SettingsManager: FreshManager } =
        await import("../../src/utils/settings/settingsManager");
      expect(await FreshManager.getInstance().getWindowLabel()).toBe(expected);
    },
  );
});

describe("startup read sharing", () => {
  it("shares concurrent reads only until settlement or a change of lock state", async () => {
    const manager = SettingsManager.getInstance();
    const invoke = vi.spyOn((globalThis as any).__TAURI__.core, "invoke");
    await Promise.all([
      manager.initialize(),
      manager.loadSettings(),
      manager.loadSettings(),
    ]);
    const reads = () =>
      invoke.mock.calls.filter(([cmd]) => cmd === "read_app_settings");
    expect(reads()).toHaveLength(1);
    await manager.loadSettings();
    expect(reads()).toHaveLength(2);
    const stale = manager.loadSettings();
    manager.invalidateLoadedSettings(true);
    manager.invalidateLoadedSettings(false);
    const fresh = manager.loadSettings();
    expect(fresh).not.toBe(stale);
    await expect(stale).rejects.toThrow(/lock state/);
    await fresh;
    expect(reads()).toHaveLength(4);
  });
});
