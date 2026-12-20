import { act, cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ILinkHandler } from "@xterm/xterm";
import { SettingsManager } from "../../utils/settings/settingsManager";
import type { ConnectionSession } from "../../types/connection/connection";
import type { MacroStep } from "../../types/recording/macroTypes";
import {
  hasSessionLifecycleActorAttempt,
  resetSessionLifecycleAllocatorForTests,
} from "../../utils/session/sessionLifecycle";
import { resolveRuntimeNetworkPath } from "../../utils/network/resolveRuntimeNetworkPath";
import type { SessionVpnType } from "../../utils/network/vpnProviderCatalog";
import * as macroService from "../../utils/recording/macroService";
import { defaultScripts } from "../../data/defaultScripts";
import { DEFAULT_MCP_CONFIG } from "../../types/mcp/mcpServer";
import {
  PromptHostUnavailableError,
  type PromptDecision,
  type PromptMemoryScope,
  type PromptOptions,
  type PromptRequest,
} from "../../utils/prompts/promptQueue";
import {
  sshMacroReplayPrompt,
  sshScriptRunPrompt,
  terminalPastePrompt,
} from "../../utils/prompts/runPromptRequests";

const mocks = vi.hoisted(() => {
  class MockTerminal {
    static instances: MockTerminal[] = [];

    readonly buffer = {
      active: {
        length: 0,
        getLine: () => undefined,
      },
    };
    /**
     * When true, `_core` (and thus the render service) is undefined until
     * `open()` runs — mirroring real xterm, which creates its render service
     * inside `open()`.
     */
    static lazyCore = false;

    readonly rawCore: {
      renderService: {
        dimensions: { css: { cell: { width: number } } } | undefined;
      };
    } = {
      renderService: {
        dimensions: { css: { cell: { width: 8 } } },
      },
    };
    private opened = false;
    readonly lazyCore = MockTerminal.lazyCore;
    get _core() {
      if (this.lazyCore && !this.opened) return undefined;
      return this.rawCore;
    }
    readonly options: Record<string, unknown> = {};
    element: HTMLElement | null = null;
    cols = 80;
    rows = 24;
    private inputHandler: ((data: string) => Promise<void> | void) | null =
      null;
    private writeParsedHandlers = new Set<() => void>();
    private renderHandlers = new Set<() => void>();
    writeParsedDisposeCount = 0;
    renderDisposeCount = 0;

    constructor(options: Record<string, unknown> = {}) {
      Object.assign(this.options, options);
      MockTerminal.instances.push(this);
    }

    loadAddon(addon: { activate?: (terminal: MockTerminal) => void }): void {
      addon.activate?.(this);
    }
    onBell(): void {}
    onData(handler: (data: string) => Promise<void> | void) {
      this.inputHandler = handler;
      return { dispose: vi.fn() };
    }
    onWriteParsed(handler: () => void) {
      this.writeParsedHandlers.add(handler);
      return {
        dispose: () => {
          if (this.writeParsedHandlers.delete(handler)) {
            this.writeParsedDisposeCount++;
          }
        },
      };
    }
    onRender(handler: () => void) {
      this.renderHandlers.add(handler);
      return {
        dispose: () => {
          if (this.renderHandlers.delete(handler)) this.renderDisposeCount++;
        },
      };
    }
    get writeParsedHandlerCount(): number {
      return this.writeParsedHandlers.size;
    }
    get renderHandlerCount(): number {
      return this.renderHandlers.size;
    }
    emitRender(): void {
      for (const handler of [...this.renderHandlers]) handler();
    }
    open(container: HTMLElement): void {
      this.element = container;
      this.opened = true;
    }
    focus(): void {}
    reset = vi.fn();
    clear = vi.fn();
    scrollToBottom = vi.fn();
    write = vi.fn((_text: string, callback?: () => void) => {
      for (const handler of [...this.writeParsedHandlers]) handler();
      callback?.();
    });
    writeln = vi.fn((_text: string) => {
      for (const handler of [...this.writeParsedHandlers]) handler();
    });
    dispose(): void {}
    getSelection(): string {
      return "";
    }
    async emitInput(data: string): Promise<void> {
      await this.inputHandler?.(data);
    }
  }

  const idleMacroRecorder = {
    isRecording: false,
    steps: [],
    currentCommand: "",
    startRecording: vi.fn(),
    recordInput: vi.fn(),
    stopRecording: vi.fn((): MacroStep[] => []),
  };
  const connection = {
    id: "connection-ssh-1",
    name: "SSH test",
    protocol: "ssh",
    hostname: "ssh.example.test",
    port: 22,
    username: "alice",
    password: "secret",
    authType: "password",
    isGroup: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const context = {
    state: { connections: [connection], sessions: [] },
    dispatch: vi.fn(),
  };
  const settingsContext = {
    settings: {} as Record<string, unknown>,
    settingsReady: true,
  };
  const createToast = () =>
    Object.assign(vi.fn(), {
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      warning: vi.fn(),
      loading: vi.fn(() => "ssh-deployment-toast"),
      update: vi.fn(),
      remove: vi.fn(),
    });
  const toast = createToast();
  const toastContext = { current: toast };
  const clipboard = {
    readText: vi.fn(async () => ""),
    writeText: vi.fn(async (_text: string) => undefined),
  };
  // The answer to the app's themed prompt (script run, macro replay, risky
  // paste): it backs the mocked `requestPrompt`, and `false` means Cancel.
  const confirmPaste = vi.fn((_request: PromptRequest) => true);
  const requestPrompt = vi.fn(
    async (
      request: PromptRequest,
      _options?: PromptOptions,
    ): Promise<PromptDecision> => ({
      confirmed: confirmPaste(request) === true,
      remember: false,
    }),
  );
  // The webview's own box. Only the OSC 8 link guard may still raise it.
  const nativeConfirm = vi.fn((_message?: string) => true);
  const memoryScopes: PromptMemoryScope[] = [];
  const listeners = new Map<string, (event: { payload: any }) => void>();
  const runtimePath = {
    protocol: "ssh" as const,
    transport: {
      vpnPreSteps: [] as Array<{
        vpnType: SessionVpnType;
        connectionId: string;
      }>,
      jump_hosts: [],
      proxy_config: null,
      proxy_chain: null,
      mixed_chain: null,
      openvpn_config: null,
    },
    rdpTunnel: null,
    snapshot: { version: 1 as const, transports: [], connectionIds: [] },
    redactionSecrets: [],
  };

  return {
    MockTerminal,
    fitDimensions: undefined as
      { cols: number; rows: number } | null | undefined,
    webLinksHandlers: [] as Array<(event: MouseEvent, uri: string) => void>,
    nativeLinks: false,
    connection,
    context,
    settingsContext,
    createToast,
    toast,
    toastContext,
    clipboard,
    confirmPaste,
    requestPrompt,
    nativeConfirm,
    memoryScopes,
    invoke: vi.fn(),
    addHistoryEntry: vi.fn(),
    listen: vi.fn(async (..._args: unknown[]) => vi.fn()),
    listeners,
    loadManagedScripts: vi.fn(async () => ({
      value: [],
      sanitized: false,
    })),
    macroRecorder: idleMacroRecorder,
    idleMacroRecorder,
    terminalConfig: {},
    connectionConfig: {},
    runtimePath,
    databaseId: "database-ssh-fixture",
    databaseAccessible: true,
    terminalLibraryError: null as string | null,
    saveAppMacro: vi.fn(async (_macro: unknown) => {}),
    reviewAppScript: vi.fn(async () => {}),
    reviewAppMacro: vi.fn(async () => {}),
  };
});

vi.mock("@xterm/xterm", () => ({ Terminal: mocks.MockTerminal }));
vi.mock("../../utils/security/credentialClipboard", async (original) => ({
  ...(await original<
    typeof import("../../utils/security/credentialClipboard")
  >()),
  copySecretToClipboard: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../utils/connection/databaseManager", () => ({
  DatabaseManager: {
    getInstance: () => ({
      getCurrentDatabase: () => ({ id: mocks.databaseId }),
      captureCurrentDatabaseDataTarget: () => ({
        databaseId: mocks.databaseId,
        assertAccessible: () => {
          if (!mocks.databaseAccessible)
            throw new Error("Locked fixture database");
        },
      }),
      onCurrentDatabaseChange: () => () => {},
      onDatabaseAccessChange: () => () => {},
    }),
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    terminal: InstanceType<typeof mocks.MockTerminal> | undefined;
    activate(terminal: InstanceType<typeof mocks.MockTerminal>): void {
      this.terminal = terminal;
    }
    proposeDimensions() {
      return mocks.fitDimensions === undefined
        ? { cols: this.terminal?.cols ?? 80, rows: this.terminal?.rows ?? 24 }
        : (mocks.fitDimensions ?? undefined);
    }
    fit(): void {
      const dimensions = this.proposeDimensions();
      if (this.terminal && dimensions) {
        this.terminal.cols = dimensions.cols;
        this.terminal.rows = dimensions.rows;
      }
    }
  },
}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(handler: (event: MouseEvent, uri: string) => void) {
      mocks.webLinksHandlers.push(handler);
    }
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
  isTauri: () => mocks.nativeLinks,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mocks.listen(...args),
  emit: vi.fn(async () => undefined),
}));
vi.mock("../../contexts/useConnections", () => ({
  useConnections: () => mocks.context,
}));
vi.mock("../../contexts/SettingsContext", () => ({
  useSettings: () => mocks.settingsContext,
}));
vi.mock("../../contexts/ToastContext", async (original) => ({
  ...(await original<typeof import("../../contexts/ToastContext")>()),
  useToastContext: () => ({ toast: mocks.toastContext.current }),
}));
vi.mock("../recording/useTerminalRecorder", () => ({
  useTerminalRecorder: () => ({ isRecording: false }),
}));
vi.mock("../recording/useMacroRecorder", () => ({
  useMacroRecorder: () => mocks.macroRecorder,
}));
// App storage, CAS and payload checks have dedicated adapter tests.
// These tests exercise SSH dispatch/session lifecycle after library review.
vi.mock("../recording/useTerminalAppLibrary", () => ({
  useTerminalAppLibrary: () => ({
    available: true,
    error: mocks.terminalLibraryError,
    scripts: [],
    macros: [],
    refresh: mocks.loadManagedScripts,
    captureMacroSave: () => mocks.saveAppMacro,
    reviewScript: () => mocks.reviewAppScript,
    reviewMacro: () => mocks.reviewAppMacro,
  }),
}));
vi.mock("../../utils/recording/macroService", () => ({
  loadMacros: vi.fn(async () => []),
  saveMacro: vi.fn(async () => undefined),
  saveRecording: vi.fn(async () => undefined),
  replayMacro: vi.fn(async () => undefined),
}));
vi.mock("../../utils/recording/managedScriptPersistence", () => ({
  nativeManagedScriptsStore: {
    key: "managed-scripts-test",
    load: () => mocks.loadManagedScripts(),
  },
  resolveManagedScripts: (
    _defaults: unknown[],
    persisted: unknown[] | undefined,
  ) => persisted ?? [],
}));
vi.mock("../../types/settings/settings", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../types/settings/settings")>();
  return {
    ...actual,
    mergeSSHTerminalConfig: () => mocks.terminalConfig,
    mergeSSHConnectionConfig: () => mocks.connectionConfig,
    defaultSSHConnectionConfig: mocks.connectionConfig,
  };
});
vi.mock("../../components/recording/ScriptManager", () => ({
  getDefaultScripts: () => [],
}));
vi.mock("../../utils/session/runtimeConnectionRegistry", () => ({
  resolveRuntimeConnection: () => mocks.connection,
}));
vi.mock("../../utils/auth/trustStore", () => ({
  resolveEffectiveTrustPolicy: () => "always-trust",
  verifyIdentity: vi.fn(),
  trustIdentity: vi.fn(),
}));
vi.mock("../../utils/network/resolveRuntimeNetworkPath", () => ({
  resolveRuntimeNetworkPath: vi.fn(async () => mocks.runtimePath),
  formatRuntimeNetworkPathError: (error: unknown) => error,
}));
vi.mock("../../utils/errors/redact", () => ({
  redactSecrets: (value: string) => value,
}));
vi.mock("./useSSHCommandHistory", () => ({
  useSSHCommandHistory: () => ({
    addEntry: mocks.addHistoryEntry,
  }),
}));
// The queue, the dialog and the host have their own tests; the flow through
// the real ones is in tests/ssh/WebTerminalRunPromptFlow.test.tsx.
vi.mock("../../utils/prompts/promptQueue", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../utils/prompts/promptQueue")>();
  return {
    ...actual,
    requestPrompt: (request: PromptRequest, options?: PromptOptions) =>
      mocks.requestPrompt(request, options),
    // The real "Don't ask again" memory, with every key it is given on record.
    createPromptMemory: () => {
      const memory = actual.createPromptMemory();
      return {
        ...memory,
        has: (scope: PromptMemoryScope) => {
          mocks.memoryScopes.push(scope);
          return memory.has(scope);
        },
        remember: (scope: PromptMemoryScope) => {
          mocks.memoryScopes.push(scope);
          memory.remember(scope);
        },
      };
    },
  };
});

import { SessionChannels } from "../window/useLiveMcpTab";
import { useWebTerminal, type WebTerminalMgr } from "./useWebTerminal";

const mockedResolveRuntimeNetworkPath = vi.mocked(resolveRuntimeNetworkPath);

const session: ConnectionSession = {
  ownerDatabaseId: "database-ssh-fixture",
  id: "frontend-ssh-1",
  connectionId: mocks.connection.id,
  name: mocks.connection.name,
  status: "connecting",
  startTime: new Date("2026-01-01T00:00:00Z"),
  protocol: "ssh",
  hostname: mocks.connection.hostname,
};
/** The session as the terminal names it to the prompt builders. */
const promptSession = { name: session.name, hostname: session.hostname };

const emitTauriEvent = (event: string, payload: unknown) => {
  const listener = mocks.listeners.get(event);
  if (!listener) throw new Error(`Missing ${event} listener`);
  listener({ payload });
};

beforeEach(() => {
  vi.mocked(macroService.replayMacro).mockReset().mockResolvedValue(undefined);
  mocks.databaseId = "database-ssh-fixture";
  mocks.databaseAccessible = true;
  mocks.terminalLibraryError = null;
  mocks.saveAppMacro.mockReset().mockResolvedValue(undefined);
  mocks.reviewAppScript.mockReset().mockResolvedValue(undefined);
  mocks.reviewAppMacro.mockReset().mockResolvedValue(undefined);
  mocks.idleMacroRecorder.startRecording.mockReset();
  mocks.idleMacroRecorder.stopRecording.mockReset().mockReturnValue([]);
  resetSessionLifecycleAllocatorForTests();
  mocks.MockTerminal.instances.length = 0;
  mocks.webLinksHandlers.length = 0;
  mocks.nativeLinks = false;
  mocks.MockTerminal.lazyCore = false;
  mocks.fitDimensions = undefined;
  mocks.context.dispatch.mockReset();
  mocks.invoke.mockReset();
  mocks.addHistoryEntry.mockReset();
  mocks.loadManagedScripts.mockClear();
  mocks.toast.mockClear();
  mocks.toast.error.mockClear();
  mocks.toast.info.mockClear();
  mocks.toast.success.mockClear();
  mocks.toast.warning.mockClear();
  mocks.toast.loading.mockClear();
  mocks.toast.update.mockClear();
  mocks.toast.remove.mockClear();
  mocks.toastContext.current = mocks.toast;
  mocks.clipboard.readText.mockReset();
  mocks.clipboard.readText.mockResolvedValue("");
  mocks.clipboard.writeText.mockReset();
  mocks.clipboard.writeText.mockResolvedValue(undefined);
  mocks.confirmPaste.mockReset();
  mocks.confirmPaste.mockReturnValue(true);
  mocks.requestPrompt.mockReset();
  mocks.requestPrompt.mockImplementation(async (request) => ({
    confirmed: mocks.confirmPaste(request) === true,
    remember: false,
  }));
  mocks.nativeConfirm.mockReset();
  mocks.nativeConfirm.mockReturnValue(true);
  mocks.memoryScopes.length = 0;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: mocks.clipboard,
  });
  Object.defineProperty(window, "confirm", {
    configurable: true,
    value: mocks.nativeConfirm,
  });
  mocks.listeners.clear();
  mocks.listen.mockReset();
  mocks.listen.mockImplementation(async (...args: unknown[]) => {
    const [event, callback] = args as [
      string,
      (event: { payload: any }) => void,
    ];
    mocks.listeners.set(event, callback);
    return vi.fn(() => {
      if (mocks.listeners.get(event) === callback) {
        mocks.listeners.delete(event);
      }
    });
  });
  mocks.settingsContext.settings = {};
  delete (
    mocks.connection as typeof mocks.connection & { retryAttempts?: number }
  ).retryAttempts;
  delete (mocks.connection as typeof mocks.connection & { retryDelay?: number })
    .retryDelay;
  mocks.terminalConfig = {};
  mocks.idleMacroRecorder.recordInput.mockReset();
  mocks.macroRecorder = mocks.idleMacroRecorder;
  mocks.runtimePath.transport.vpnPreSteps = [];
  mockedResolveRuntimeNetworkPath.mockReset();
  mockedResolveRuntimeNetworkPath.mockResolvedValue(mocks.runtimePath);
  mocks.invoke.mockImplementation((command: string, args?: unknown) => {
    const ownerId = String((args as { ownerId?: string } | undefined)?.ownerId);
    if (command === "acquire_vpn_leases") {
      return Promise.resolve({
        owner_id: ownerId,
        leases: [
          {
            vpn_type: "wireguard",
            connection_id: "wg-office",
            was_already_connected: false,
            already_owned: false,
            started_by_lifecycle: true,
            lease_count: 1,
          },
        ],
      });
    }
    if (command === "release_vpn_leases") {
      return Promise.resolve({
        owner_id: ownerId,
        released: [],
        errors: [],
      });
    }
    if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
    if (command === "start_shell") return Promise.resolve("shell-ssh-1");
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  vi.useRealTimers();
  // Unmount first: a failed check below must not leave this test's terminal
  // mounted for the next one.
  cleanup();
  // Terminal confirmations all use the window's themed prompt host.
  expect(mocks.nativeConfirm).not.toHaveBeenCalled();
});

describe("useWebTerminal SSH link security", () => {
  it("exposes app library read failure without populating bundled scripts", async () => {
    const catalog = await import("../../components/recording/ScriptManager");
    const templates = vi
      .spyOn(catalog, "getDefaultScripts")
      .mockReturnValue(defaultScripts);
    mocks.terminalLibraryError = "App library unavailable";
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);
    await waitFor(() =>
      expect(model!.terminalLibrary.error).toBe("App library unavailable"),
    );
    expect(model!.scriptsByCategory).toEqual({});
    templates.mockRestore();
  });
  it("checks reviewed persisted script after confirmation before sending SSH input", async () => {
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const guard = vi
      .fn()
      .mockRejectedValue(new Error("Reviewed library item changed"));
    await act(() =>
      model!.runScript(
        { ...defaultScripts[0], script: "printf fixture" },
        guard,
      ),
    );
    expect(guard).toHaveBeenCalledOnce();
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) =>
          command === "send_ssh_input" ||
          command === "execute_script" ||
          command === "execute_script_in_terminal",
      ),
    ).toEqual([]);
  });
  it.each(["script", "macro"])(
    "revalidates the app-wide %s after confirmation and refuses a changed payload",
    async (family) => {
      let model: WebTerminalMgr | null = null;
      function Harness() {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      }
      render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));
      mocks.confirmPaste.mockImplementation(() => {
        const review =
          family === "script" ? mocks.reviewAppScript : mocks.reviewAppMacro;
        review.mockRejectedValue(
          new Error("App entry changed during confirmation"),
        );
        return true;
      });
      await act(async () => {
        if (family === "script") await model!.runScript(defaultScripts[0]);
        else
          await model!.handleReplayMacro({
            id: "macro",
            name: "Fixture",
            createdAt: "2026-10-01",
            updatedAt: "2026-10-01",
            steps: [{ command: "pwd", delayMs: 0, sendNewline: true }],
          });
      });
      expect(mocks.confirmPaste).toHaveBeenCalledOnce();
      expect(
        family === "script" ? mocks.reviewAppScript : mocks.reviewAppMacro,
      ).toHaveBeenCalledOnce();
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(
        mocks.invoke.mock.calls.filter(
          ([command]) =>
            command === "send_ssh_input" ||
            command === "execute_script" ||
            command === "execute_script_in_terminal",
        ),
      ).toEqual([]);
    },
  );
  it.each(["locked", "different owner", "missing owner"])(
    "keeps app-wide execution and recording start blocked for a %s session",
    async (reason) => {
      let target = { ...session };
      let model: WebTerminalMgr | null = null;
      function Harness() {
        model = useWebTerminal(target);
        return <div ref={model.containerRef} />;
      }
      const view = render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));
      if (reason === "locked") mocks.databaseAccessible = false;
      else if (reason === "different owner") mocks.databaseId = "another-db";
      else {
        target = { ...target, ownerDatabaseId: undefined };
        view.rerender(<Harness />);
      }
      await act(async () => {
        model!.handleStartMacroRecording();
        await model!.runScript(defaultScripts[0]);
        await model!.handleReplayMacro({
          id: "macro",
          name: "Fixture",
          createdAt: "2026-10-01",
          updatedAt: "2026-10-01",
          steps: [{ command: "pwd", delayMs: 0, sendNewline: true }],
        });
      });
      expect(mocks.idleMacroRecorder.startRecording).not.toHaveBeenCalled();
      expect(mocks.saveAppMacro).not.toHaveBeenCalled();
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(
        mocks.invoke.mock.calls.filter(
          ([command]) =>
            command === "send_ssh_input" ||
            command === "execute_script" ||
            command === "execute_script_in_terminal",
        ),
      ).toEqual([]);
    },
  );
  it("saves recorded steps to app storage even after the session database closes", async () => {
    const steps = [{ command: "pwd", delayMs: 0, sendNewline: true }];
    mocks.idleMacroRecorder.stopRecording.mockReturnValue(steps);
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    act(() => model!.handleStartMacroRecording());
    expect(mocks.idleMacroRecorder.startRecording).toHaveBeenCalledOnce();
    mocks.databaseId = "";
    mocks.databaseAccessible = false;
    await act(() => model!.handleStopMacroRecording());
    expect(mocks.saveAppMacro).toHaveBeenCalledWith(
      expect.objectContaining({ steps }),
    );
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });
  it("honors an explicitly scoped favorite review without substituting the app entry", async () => {
    mocks.reviewAppScript.mockRejectedValue(new Error("Not in app library"));
    const reviewDatabaseFavorite = vi.fn(async () => {});
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await act(() =>
      model!.runScript(
        { ...defaultScripts[0], script: "pwd" },
        reviewDatabaseFavorite,
      ),
    );
    expect(reviewDatabaseFavorite).toHaveBeenCalledOnce();
    expect(mocks.reviewAppScript).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith(
      "send_ssh_input",
      expect.objectContaining({ data: "pwd\n" }),
    );
  });
  beforeEach(() => SettingsManager.resetInstance());
  afterEach(() => {
    SettingsManager.resetInstance();
    vi.unstubAllGlobals();
  });
  it("uses live global opt-in for both link routes without recreating the terminal", async () => {
    mocks.nativeLinks = true;
    // Even an imported per-connection option cannot grant this global policy.
    mocks.terminalConfig = { allowSshExternalLinks: true };
    mocks.settingsContext.settings = {
      sshTerminal: { allowSshExternalLinks: true },
    };
    const Harness = () => {
      const model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    await waitFor(() => expect(mocks.MockTerminal.instances).toHaveLength(1));
    const terminal = mocks.MockTerminal.instances[0];
    const osc8 = terminal.options.linkHandler as ILinkHandler;
    const detected = mocks.webLinksHandlers[0];
    expect(osc8.allowNonHttpProtocols).toBe(false);
    expect(detected).toBeTypeOf("function");
    const activate = () => {
      detected(new MouseEvent("click"), "https://example.test/");
      osc8.activate(
        new MouseEvent("click"),
        "https://actual-destination.test/",
        { start: { x: 1, y: 1 }, end: { x: 4, y: 1 } },
      );
    };
    await act(async () => activate());
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "open_url_external",
      expect.anything(),
    );
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();

    mocks.settingsContext.settings = { allowSshExternalLinks: true };
    SettingsManager.getInstance().applyInMemory({
      allowSshExternalLinks: true,
    });
    view.rerender(<Harness />);
    activate();
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("open_url_external", {
        url: "https://actual-destination.test/",
      }),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("open_url_external", {
      url: "https://example.test/",
    });
    expect(mocks.requestPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        preview: {
          label: "Destination",
          text: "https://actual-destination.test/",
        },
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();

    mocks.settingsContext.settings = { allowSshExternalLinks: false };
    view.rerender(<Harness />);
    mocks.invoke.mockClear();
    mocks.nativeConfirm.mockClear();
    activate();
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "open_url_external",
      expect.anything(),
    );
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();
    expect(mocks.MockTerminal.instances).toEqual([terminal]);
    view.unmount();
  });

  it.each(["unmount", "actor replacement"] as const)(
    "does not open an approved OSC8 link after %s and suppresses duplicate prompts",
    async (change) => {
      mocks.nativeLinks = true;
      mocks.settingsContext.settings = { allowSshExternalLinks: true };
      SettingsManager.getInstance().applyInMemory({
        allowSshExternalLinks: true,
      });
      let target = { ...session };
      const Harness = () => {
        const model = useWebTerminal(target);
        return <div ref={model.containerRef} />;
      };
      const view = render(<Harness />);
      let approve!: (decision: {
        confirmed: boolean;
        remember: boolean;
      }) => void;
      mocks.requestPrompt.mockImplementation(
        () =>
          new Promise((resolve) => {
            approve = resolve;
          }),
      );
      const osc8 = mocks.MockTerminal.instances[0].options
        .linkHandler as ILinkHandler;
      const activate = () =>
        osc8.activate(new MouseEvent("click"), "https://actual.test/", {
          start: { x: 1, y: 1 },
          end: { x: 4, y: 1 },
        });
      activate();
      activate();
      expect(mocks.requestPrompt).toHaveBeenCalledOnce();
      const signal = mocks.requestPrompt.mock.calls[0][1]!.signal!;
      if (change === "unmount") view.unmount();
      else {
        target = {
          ...target,
          lifecycleActorGeneration: (target.lifecycleActorGeneration ?? 0) + 1,
        };
        view.rerender(<Harness />);
      }
      await act(async () => approve({ confirmed: true, remember: false }));
      if (change === "unmount") expect(signal.aborted).toBe(true);
      expect(mocks.invoke).not.toHaveBeenCalledWith(
        "open_url_external",
        expect.anything(),
      );
      expect(mocks.nativeConfirm).not.toHaveBeenCalled();
      if (change !== "unmount") view.unmount();
    },
  );

  it("surfaces native link failures through the existing toast without leaking destinations", async () => {
    mocks.nativeLinks = true;
    mocks.settingsContext.settings = { allowSshExternalLinks: true };
    SettingsManager.getInstance().applyInMemory({
      allowSshExternalLinks: true,
    });
    const Harness = () => {
      const model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    const originalInvoke = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "open_url_external")
        return Promise.reject(new Error("sensitive-url-details"));
      return originalInvoke?.(command, args);
    });
    mocks.webLinksHandlers[0](
      new MouseEvent("click"),
      "https://example.test/?token=secret",
    );
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "Unable to open the terminal link in your browser.",
        3000,
      ),
    );
    expect(JSON.stringify(mocks.toast.error.mock.calls)).not.toContain(
      "secret",
    );
    view.unmount();
  });

  it("revokes both live link routes before context publication and retains revocation after a failed save", async () => {
    const writeSettings = vi.fn(async (command: string) => {
      if (command === "read_app_settings")
        return { allowSshExternalLinks: true };
      if (command === "write_app_settings")
        throw new Error("fixture write denied");
      return null;
    });
    vi.stubGlobal("__TAURI__", { core: { invoke: writeSettings } });
    const manager = SettingsManager.getInstance();
    await manager.loadSettings();
    mocks.nativeLinks = true;
    const contextSnapshot = { allowSshExternalLinks: true };
    mocks.settingsContext.settings = contextSnapshot;
    const Harness = () => {
      const model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    const terminal = mocks.MockTerminal.instances[0];
    const detected = mocks.webLinksHandlers[0];
    const osc8 = terminal.options.linkHandler as ILinkHandler;
    const activate = () => {
      detected(new MouseEvent("click"), "https://example.test/");
      osc8.activate(new MouseEvent("click"), "https://destination.test/", {
        start: { x: 1, y: 1 },
        end: { x: 4, y: 1 },
      });
    };
    activate();
    expect(mocks.invoke).toHaveBeenCalledWith("open_url_external", {
      url: "https://example.test/",
    });

    // Same API used by the dialog synchronously, before its 1500ms save timer.
    manager.applyInMemory({ allowSshExternalLinks: false });
    mocks.invoke.mockClear();
    mocks.nativeConfirm.mockClear();
    activate();
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "open_url_external",
      expect.anything(),
    );
    await expect(
      manager.saveSettings({ allowSshExternalLinks: false }, { silent: true }),
    ).rejects.toThrow("fixture write denied");
    expect(
      writeSettings.mock.calls.filter(
        ([command]) => command === "write_app_settings",
      ),
    ).toHaveLength(3);
    activate();
    expect(manager.getSettings().allowSshExternalLinks).toBe(false);
    expect(mocks.settingsContext.settings).toBe(contextSnapshot);
    expect(contextSnapshot.allowSshExternalLinks).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "open_url_external",
      expect.anything(),
    );
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();
    expect(mocks.MockTerminal.instances).toEqual([terminal]);
    view.unmount();
  });

  it("rechecks the live manager after OSC8 confirmation and at global lock", async () => {
    mocks.nativeLinks = true;
    mocks.settingsContext.settings = { allowSshExternalLinks: true };
    const manager = SettingsManager.getInstance();
    manager.applyInMemory({ allowSshExternalLinks: true });
    const Harness = () => {
      const model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    const osc8 = mocks.MockTerminal.instances[0].options
      .linkHandler as ILinkHandler;
    const activate = () =>
      osc8.activate(new MouseEvent("click"), "https://destination.test/", {
        start: { x: 1, y: 1 },
        end: { x: 4, y: 1 },
      });
    mocks.requestPrompt.mockImplementation(async () => {
      manager.applyInMemory({ allowSshExternalLinks: false });
      return { confirmed: true, remember: false };
    });
    activate();
    await waitFor(() => expect(mocks.requestPrompt).toHaveBeenCalledOnce());
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "open_url_external",
      expect.anything(),
    );
    manager.applyInMemory({ allowSshExternalLinks: true });
    manager.invalidateLoadedSettings(true);
    mocks.nativeConfirm.mockClear();
    activate();
    expect(mocks.nativeConfirm).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "open_url_external",
      expect.anything(),
    );
    view.unmount();
  });
});

describe("useWebTerminal input lifecycle", () => {
  it("classifies a restored Session(-5) handshake failure as key exchange", () => {
    const restoredFailure: ConnectionSession = {
      ...session,
      status: "error",
      errorMessage:
        "SSH handshake failed: [Session(-5)] Unable to exchange encryption keys",
    };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(restoredFailure);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);

    expect((model as WebTerminalMgr | null)?.status).toBe("error");
    expect((model as WebTerminalMgr | null)?.sshFailure).toEqual(
      expect.objectContaining({
        kind: "key_exchange",
        summary:
          "SSH handshake/key exchange failed - the cause is undetermined; review this attempt’s negotiation details and server SSH logs",
        technicalDetails:
          "SSH handshake failed: [Session(-5)] Unable to exchange encryption keys",
        recoverable: false,
        retryScheduled: false,
      }),
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "connect_ssh",
      expect.anything(),
    );

    view.unmount();
  });

  it.each(["completed", "unmounted"] as const)(
    "shows a persisted connected SSH session while validation is pending, then releases the %s reservation",
    async (outcome) => {
      const fallbackInvoke = mocks.invoke.getMockImplementation();
      // A distinct session avoids aliasing a prior fixture's late cleanup after
      // beforeEach resets the process-local allocator's reservation IDs.
      const persistedSession: ConnectionSession = {
        ...session,
        id: `persisted-validation-${outcome}`,
        status: "connected",
        backendSessionId: "backend-persisted-1",
        shellId: "shell-persisted-1",
      };
      let finishValidation!: (alive: boolean) => void;
      const pendingValidation = new Promise<boolean>((resolve) => {
        finishValidation = resolve;
      });
      let validationStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        validationStarted = resolve;
      });
      let reservedAtValidation = false;
      mocks.invoke.mockImplementation((command: string, args?: unknown) => {
        if (command === "is_session_alive") {
          reservedAtValidation = hasSessionLifecycleActorAttempt(
            persistedSession.id,
          );
          validationStarted();
          return pendingValidation;
        }
        if (command === "get_shell_info")
          return Promise.resolve("shell-persisted-1");
        return fallbackInvoke?.(command, args);
      });
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(persistedSession);
        return <div ref={model.containerRef} />;
      };

      const view = render(<Harness />);

      expect((model as WebTerminalMgr | null)?.status).toBe("connected");
      await act(async () => started);
      expect(mocks.invoke).toHaveBeenCalledWith("is_session_alive", {
        sessionId: "backend-persisted-1",
      });
      expect(reservedAtValidation).toBe(true);
      expect((model as WebTerminalMgr | null)?.status).toBe("connected");
      expect(hasSessionLifecycleActorAttempt(persistedSession.id)).toBe(true);

      if (outcome === "unmounted") view.unmount();
      await act(async () => finishValidation(true));
      await waitFor(() =>
        expect(hasSessionLifecycleActorAttempt(persistedSession.id)).toBe(
          false,
        ),
      );
      if (outcome === "completed") {
        expect((model as WebTerminalMgr | null)?.status).toBe("connected");
        expect(mocks.invoke).toHaveBeenCalledWith("get_shell_info", {
          sessionId: "backend-persisted-1",
        });
        view.unmount();
      } else {
        expect(mocks.invoke).not.toHaveBeenCalledWith(
          "get_shell_info",
          expect.anything(),
        );
      }
    },
  );

  it("unmounts a live persisted viewer without disconnecting its actor and remounts from replay", async () => {
    const backendActors = new Set(["backend-persisted-1"]);
    let retained = "";
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "is_session_alive") return Promise.resolve(true);
      if (command === "get_shell_info") {
        return Promise.resolve("shell-persisted-1");
      }
      if (command === "get_terminal_buffer_snapshot") {
        return Promise.resolve({
          session_id: "backend-persisted-1",
          data: retained,
          generation: 1,
          sequence_start: 0,
          sequence_end: new TextEncoder().encode(retained).byteLength,
          retained_start: 0,
          dropped_bytes: 0,
          gap: false,
          generation_changed: false,
        });
      }
      if (command === "disconnect_ssh") {
        backendActors.delete("backend-persisted-1");
      }
      return Promise.resolve(undefined);
    });
    let persistedSession: ConnectionSession = {
      ...session,
      status: "connected",
      backendSessionId: "backend-persisted-1",
      shellId: "shell-persisted-1",
    };
    mocks.context.dispatch.mockImplementation((action) => {
      if (
        action?.type === "UPDATE_SESSION" &&
        action.payload?.id === persistedSession.id
      ) {
        persistedSession = action.payload;
      }
    });
    const Harness = () => {
      const model = useWebTerminal(persistedSession, undefined, true);
      return <div ref={model.containerRef} />;
    };

    const firstView = render(<Harness />);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(
        "get_terminal_buffer_snapshot",
        { sessionId: "backend-persisted-1" },
      ),
    );
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    retained = "A";
    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-persisted-1",
        data: "A",
        generation: 1,
        sequence_start: 0,
        sequence_end: 1,
        retained_start: 0,
        dropped_bytes: 0,
      });
    });
    await waitFor(() =>
      expect(mocks.MockTerminal.instances[0].write).toHaveBeenCalledWith(
        "A",
        expect.any(Function),
      ),
    );

    firstView.unmount();
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(false));
    await waitFor(() =>
      expect(hasSessionLifecycleActorAttempt(persistedSession.id)).toBe(false),
    );
    expect(backendActors).toEqual(new Set(["backend-persisted-1"]));
    expect(mocks.invoke).not.toHaveBeenCalledWith("disconnect_ssh", {
      sessionId: "backend-persisted-1",
    });

    retained = "AB";
    const secondView = render(<Harness />);
    await waitFor(() => expect(mocks.MockTerminal.instances).toHaveLength(2));
    await waitFor(() =>
      expect(
        mocks.invoke.mock.calls.filter(
          ([command]) => command === "get_terminal_buffer_snapshot",
        ),
      ).toHaveLength(2),
    );
    await waitFor(() =>
      expect(mocks.MockTerminal.instances[1].write).toHaveBeenCalledWith(
        "AB",
        expect.any(Function),
      ),
    );
    expect(backendActors).toEqual(new Set(["backend-persisted-1"]));
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) =>
          command === "connect_ssh" ||
          command === "start_shell" ||
          command === "reattach_session" ||
          command === "disconnect_ssh",
      ),
    ).toEqual([]);

    secondView.unmount();
  });

  it("shows connecting from the first render until a deferred SSH attempt settles", async () => {
    let resolveConnect!: (sessionId: string) => void;
    const deferredConnect = new Promise<string>((resolve) => {
      resolveConnect = resolve;
    });
    const fallbackInvoke = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "connect_ssh") return deferredConnect;
      return fallbackInvoke?.(command, args);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(
        "connect_ssh",
        expect.anything(),
      ),
    );
    expect((model as WebTerminalMgr | null)?.status).toBe("connecting");

    await act(async () => {
      resolveConnect("backend-ssh-1");
      await deferredConnect;
    });
    await waitFor(() => expect(model?.status).toBe("connected"));
  });

  it("restarts a superseded StrictMode SSH setup without stranding prompt waiters", async () => {
    const firstConnect = new Promise<string>(() => undefined);
    const fallbackInvoke = mocks.invoke.getMockImplementation();
    let connectCalls = 0;
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "connect_ssh") {
        connectCalls += 1;
        return connectCalls === 1
          ? firstConnect
          : Promise.resolve("backend-ssh-strict-replacement");
      }
      if (command === "start_shell") {
        return Promise.resolve("shell-ssh-strict-replacement");
      }
      return fallbackInvoke?.(command, args);
    });
    const rejectTrustPrompt = vi.fn();
    const rejectProxyCommand = vi.fn();
    let model: WebTerminalMgr | null = null;
    const Harness = ({ onResize }: { onResize: () => void }) => {
      model = useWebTerminal(session, onResize);
      return <div ref={model.containerRef} />;
    };
    const firstResize = vi.fn();
    const replacementResize = vi.fn();
    const view = render(
      <StrictMode>
        <Harness onResize={firstResize} />
      </StrictMode>,
    );

    await waitFor(() => expect(connectCalls).toBe(1));
    model!.sshTrustResolveRef.current = rejectTrustPrompt;
    model!.proxyCommandResolveRef.current = rejectProxyCommand;

    view.rerender(
      <StrictMode>
        <Harness onResize={replacementResize} />
      </StrictMode>,
    );

    await waitFor(() => expect(connectCalls).toBe(2));
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(rejectTrustPrompt).toHaveBeenCalledWith("reject");
    expect(rejectProxyCommand).toHaveBeenCalledWith(false);
    expect(model!.sshTrustResolveRef.current).toBeNull();
    expect(model!.proxyCommandResolveRef.current).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledWith("start_shell", {
      sessionId: "backend-ssh-strict-replacement",
    });
  });

  it.each(["connect_ssh", "start_shell"] as const)(
    "moves a never-resolving %s attempt to a redacted timeout error",
    async (hungCommand) => {
      const fallbackInvoke = mocks.invoke.getMockImplementation();
      const neverSettles = new Promise<string>(() => undefined);
      mocks.invoke.mockImplementation((command: string, args?: unknown) => {
        if (command === hungCommand) return neverSettles;
        return fallbackInvoke?.(command, args);
      });
      const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      };

      const view = render(<Harness />);
      await waitFor(() =>
        expect(mocks.invoke).toHaveBeenCalledWith(
          hungCommand,
          expect.anything(),
        ),
      );
      const watchdogIndex = timeoutSpy.mock.calls.findIndex(
        ([, delay]) => typeof delay === "number" && delay >= 30_000,
      );
      expect(watchdogIndex).toBeGreaterThanOrEqual(0);
      const watchdogCallback = timeoutSpy.mock.calls[
        watchdogIndex
      ][0] as () => void;
      const watchdogTimer = timeoutSpy.mock.results[watchdogIndex]
        .value as ReturnType<typeof setTimeout>;

      await act(async () => {
        watchdogCallback();
        await Promise.resolve();
      });
      clearTimeout(watchdogTimer);

      expect((model as WebTerminalMgr | null)?.status).toBe("error");
      expect((model as WebTerminalMgr | null)?.sshFailure).toEqual(
        expect.objectContaining({
          kind: "timeout",
          summary:
            "SSH connection attempt timed out before the remote shell became ready.",
          technicalDetails:
            "SSH connection attempt timed out before the remote shell became ready.",
        }),
      );
      expect(
        (model as WebTerminalMgr | null)?.sshFailure?.technicalDetails,
      ).not.toContain("secret");
      expect(hasSessionLifecycleActorAttempt(session.id)).toBe(false);
      expect(mocks.context.dispatch).toHaveBeenCalledWith({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          lifecycleActorReservationId: undefined,
          status: "error",
          errorMessage:
            "SSH connection attempt timed out before the remote shell became ready.",
        }),
      });

      view.unmount();
      timeoutSpy.mockRestore();
    },
  );

  // The protocol options sent to connect_ssh are resolved from the
  // connection: its older terminal override still supplies both switches.
  it.each([
    [{ tcpKeepAlive: true, soKeepAlive: false }, 30, false],
    [{ tcpKeepAlive: false, soKeepAlive: true }, null, true],
  ])(
    "maps TCP socket keepalive independently from SSH keepalive (%j)",
    async (tcpOptions, sshKeepAlive, socketKeepAlive) => {
      const connection = mocks.connection as typeof mocks.connection & {
        sshTerminalConfigOverride?: { tcpOptions: typeof tcpOptions };
      };
      connection.sshTerminalConfigOverride = { tcpOptions };
      try {
        let model: WebTerminalMgr | null = null;
        const Harness = () => {
          model = useWebTerminal(session);
          return <div ref={model.containerRef} />;
        };

        render(<Harness />);

        await waitFor(() =>
          expect(mocks.invoke).toHaveBeenCalledWith("connect_ssh", {
            config: expect.objectContaining({
              keep_alive_interval: sshKeepAlive,
              tcp_keepalive: socketKeepAlive,
            }),
          }),
        );
        await waitFor(() => expect(model?.status).toBe("connected"));
      } finally {
        delete connection.sshTerminalConfigOverride;
      }
    },
  );

  it("blocks trust-storage failures without an auto-loop and retries once after explicit recovery", async () => {
    mocks.settingsContext.settings = {
      autoReconnectOnDisconnect: true,
      autoReconnectDelaySecs: 1,
    };
    let attempts = 0;
    let finishRetry!: (actor: string) => void;
    const retry = new Promise<string>((resolve) => {
      finishRetry = resolve;
    });
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") {
        attempts++;
        return attempts === 1
          ? Promise.reject(
              new Error(
                "SSH_TRUST_UNAVAILABLE[transition]: Trust Center is unavailable",
              ),
            )
          : retry;
      }
      if (command === "start_shell") return Promise.resolve("recovered-shell");
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("error"));
    expect(model!.sshFailure).toMatchObject({
      kind: "trust_unavailable",
      recoverable: false,
      retryScheduled: false,
    });
    expect(model!.error).toMatch(/encryption storage is being updated/);
    expect(attempts).toBe(1);
    let reconnect!: Promise<void>;
    act(() => {
      reconnect = model!.handleReconnect();
      void model!.handleReconnect();
    });
    await waitFor(() => expect(attempts).toBe(2));
    expect(model!.status).toBe("reconnecting");
    await act(async () => {
      finishRetry("recovered-actor");
      await reconnect;
    });
    expect(model!.status).toBe("connected");
    expect(model!.error).toBe("");
    expect(attempts).toBe(2);
  });

  it("does not let a recoverable shell-close flag turn Trust Center unavailability into automatic retries", async () => {
    mocks.settingsContext.settings = {
      autoReconnectOnDisconnect: true,
      autoReconnectDelaySecs: 1,
    };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true),
    );
    act(() => {
      emitTauriEvent("ssh-shell-closed", {
        session_id: "backend-ssh-1",
        reason: "transport_error",
        recoverable: true,
        message: "SSH_TRUST_UNAVAILABLE[locked]: Trust Center is unavailable",
      });
    });
    await waitFor(() => expect(model?.status).toBe("error"));
    await waitFor(() => expect(model?.sshFailure?.retryScheduled).toBe(false));
    expect(model!.sshFailure).toMatchObject({
      kind: "trust_unavailable",
      recoverable: false,
    });
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "connect_ssh"),
    ).toHaveLength(1);
  });

  it("clears the transient reconnect error after every successful current-actor reconnect", async () => {
    let actor = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "connect_ssh") return `repeat-actor-${++actor}`;
      if (command === "start_shell") return `repeat-shell-${actor}`;
      return undefined;
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    for (let attempt = 0; attempt < 3; attempt++) {
      const oldActor = `repeat-actor-${actor}`;
      await act(async () => {
        await model!.handleReconnect();
      });
      expect((model as WebTerminalMgr | null)?.status).toBe("connected");
      expect((model as WebTerminalMgr | null)?.error).toBe("");
      act(() => {
        emitTauriEvent("ssh-error", {
          session_id: oldActor,
          message: "late old actor error",
        });
        emitTauriEvent("ssh-shell-closed", {
          session_id: oldActor,
          reason: "transport_error",
          recoverable: true,
          message: "late old actor close",
        });
      });
      expect((model as WebTerminalMgr | null)?.status).toBe("connected");
      expect((model as WebTerminalMgr | null)?.error).toBe("");
    }
    expect(actor).toBe(4);
  });

  it("keeps manual reconnect in reconnecting state and ignores the old actor's close", async () => {
    let connectCalls = 0;
    let resolveDisconnect!: () => void;
    const deferredDisconnect = new Promise<void>((resolve) => {
      resolveDisconnect = resolve;
    });
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") {
        connectCalls += 1;
        return Promise.resolve(
          connectCalls === 1 ? "backend-ssh-old" : "backend-ssh-new",
        );
      }
      if (command === "start_shell") {
        return Promise.resolve(
          connectCalls === 1 ? "shell-ssh-old" : "shell-ssh-new",
        );
      }
      if (command === "disconnect_ssh") return deferredDisconnect;
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true),
    );

    let reconnect!: Promise<void>;
    act(() => {
      reconnect = model!.handleReconnect();
    });
    await waitFor(() => expect(model?.status).toBe("reconnecting"));
    await act(async () => {
      await model!.handleReconnect();
    });
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "disconnect_ssh",
      ),
    ).toHaveLength(1);
    act(() => {
      emitTauriEvent("ssh-shell-closed", {
        session_id: "backend-ssh-old",
        reason: "requested",
        recoverable: false,
        message: null,
      });
    });
    expect((model as WebTerminalMgr | null)?.status).toBe("reconnecting");

    await act(async () => {
      resolveDisconnect();
      await reconnect;
    });
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(connectCalls).toBe(2);
    expect(mocks.MockTerminal.instances).toHaveLength(1);

    act(() => {
      emitTauriEvent("ssh-error", {
        session_id: "backend-ssh-old",
        message: "stale transport read",
      });
      emitTauriEvent("ssh-shell-closed", {
        session_id: "backend-ssh-old",
        reason: "transport_error",
        recoverable: true,
        message: "stale transport read",
      });
    });
    await act(async () => Promise.resolve());
    expect((model as WebTerminalMgr | null)?.status).toBe("connected");
    expect(connectCalls).toBe(2);
    expect(
      mocks.MockTerminal.instances[0].writeln.mock.calls.flat().join("\n"),
    ).not.toContain("Shell closed");
  });

  it("automatically replaces a recoverably closed actor while preserving the frontend session", async () => {
    mocks.settingsContext.settings = {
      autoReconnectOnDisconnect: true,
      autoReconnectMaxAttempts: 3,
      autoReconnectDelaySecs: 0,
    };
    (
      mocks.connection as typeof mocks.connection & {
        retryAttempts?: number;
        retryDelay?: number;
      }
    ).retryAttempts = 3;
    (
      mocks.connection as typeof mocks.connection & {
        retryAttempts?: number;
        retryDelay?: number;
      }
    ).retryDelay = 0;
    let connectCalls = 0;
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") {
        connectCalls += 1;
        return Promise.resolve(
          connectCalls === 1 ? "backend-ssh-old" : "backend-ssh-new",
        );
      }
      if (command === "start_shell") {
        return Promise.resolve(
          connectCalls === 1 ? "shell-ssh-old" : "shell-ssh-new",
        );
      }
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true),
    );

    act(() => {
      emitTauriEvent("ssh-error", {
        session_id: "backend-ssh-old",
        message: "transport read",
      });
      emitTauriEvent("ssh-shell-closed", {
        session_id: "backend-ssh-old",
        reason: "transport_error",
        recoverable: true,
        message: "transport read",
      });
    });

    await waitFor(() => expect(connectCalls).toBe(2));
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(mocks.MockTerminal.instances).toHaveLength(1);
    expect(
      mocks.context.dispatch.mock.calls
        .map(([action]) => action.payload)
        .filter(Boolean)
        .every((payload) => payload.id === session.id),
    ).toBe(true);
    expect(
      mocks.MockTerminal.instances[0].writeln.mock.calls.flat().join("\n"),
    ).not.toContain("Shell closed");
  });

  it("uses per-connection exponential delays and caps runtime reconnect scheduling", async () => {
    mocks.settingsContext.settings = {
      autoReconnectOnDisconnect: true,
      autoReconnectMaxAttempts: 9,
      autoReconnectDelaySecs: 2,
      autoReconnectBackoff: "exponential",
      autoReconnectMaxDelaySecs: 12,
    };
    (
      mocks.connection as typeof mocks.connection & {
        retryAttempts?: number;
        retryDelay?: number;
      }
    ).retryAttempts = 3;
    (
      mocks.connection as typeof mocks.connection & {
        retryAttempts?: number;
        retryDelay?: number;
      }
    ).retryDelay = 5_000;

    let connectCalls = 0;
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") {
        connectCalls += 1;
        return connectCalls === 1
          ? Promise.resolve("backend-ssh-old")
          : Promise.reject(new Error("transport read"));
      }
      if (command === "start_shell") return Promise.resolve("shell-ssh-old");
      return Promise.resolve(undefined);
    });

    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true),
    );

    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const runReconnectTimer = async (delayMs: number) => {
      const callIndex = timeoutSpy.mock.calls.findIndex(
        ([, delay]) => delay === delayMs,
      );
      expect(callIndex).toBeGreaterThanOrEqual(0);
      const [callback] = timeoutSpy.mock.calls[callIndex];
      clearTimeout(
        timeoutSpy.mock.results[callIndex].value as ReturnType<
          typeof setTimeout
        >,
      );
      await act(async () => {
        (callback as () => void)();
        await Promise.resolve();
      });
    };

    act(() => {
      emitTauriEvent("ssh-shell-closed", {
        session_id: "backend-ssh-old",
        reason: "transport_error",
        recoverable: true,
        message: "transport read",
      });
    });
    await waitFor(() => {
      expect(model?.sshFailure).toMatchObject({
        retryScheduled: true,
        retryAttempt: 1,
        maxRetryAttempts: 3,
        retryDelaySeconds: 5,
      });
    });

    await runReconnectTimer(5_000);
    await waitFor(() => {
      expect(model?.sshFailure).toMatchObject({
        retryScheduled: true,
        retryAttempt: 2,
        retryDelaySeconds: 10,
      });
    });

    await runReconnectTimer(10_000);
    await waitFor(() => {
      expect(model?.sshFailure).toMatchObject({
        retryScheduled: true,
        retryAttempt: 3,
        retryDelaySeconds: 12,
      });
    });

    view.unmount();
    timeoutSpy.mockRestore();
  });

  it("does not start an automatic loop when manual retry follows an initial failure", async () => {
    mocks.settingsContext.settings = {
      autoReconnectOnDisconnect: true,
      autoReconnectMaxAttempts: 3,
      autoReconnectDelaySecs: 1,
    };
    (
      mocks.connection as typeof mocks.connection & {
        retryAttempts?: number;
        retryDelay?: number;
      }
    ).retryAttempts = 3;
    (
      mocks.connection as typeof mocks.connection & {
        retryAttempts?: number;
        retryDelay?: number;
      }
    ).retryDelay = 0;
    let connectCalls = 0;
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") {
        connectCalls += 1;
        return Promise.reject(new Error("transport read"));
      }
      return Promise.resolve(undefined);
    });

    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("error"));
    expect(connectCalls).toBe(1);

    await act(async () => {
      await model!.handleReconnect();
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });

    expect(connectCalls).toBe(2);
    expect((model as WebTerminalMgr | null)?.status).toBe("error");
    expect((model as WebTerminalMgr | null)?.sshFailure?.retryScheduled).toBe(
      false,
    );
  });

  it("never auto-reconnects after an explicit disconnect", async () => {
    mocks.settingsContext.settings = {
      autoReconnectOnDisconnect: true,
      autoReconnectMaxAttempts: 3,
      autoReconnectDelaySecs: 0,
    };
    let connectCalls = 0;
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "connect_ssh") {
        connectCalls += 1;
        return Promise.resolve("backend-ssh-1");
      }
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "disconnect_ssh") {
        emitTauriEvent("ssh-shell-closed", {
          session_id: (args as { sessionId: string }).sessionId,
          reason: "requested",
          recoverable: false,
          message: null,
        });
      }
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await act(async () => {
      await model?.disconnectSsh();
    });
    await waitFor(() => expect(model?.status).toBe("idle"));
    await act(
      async () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        }),
    );
    expect(connectCalls).toBe(1);
  });

  it("uses the latest macro recorder without rebuilding the terminal", async () => {
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(mocks.MockTerminal.instances).toHaveLength(1);

    const activeRecordInput = vi.fn();
    mocks.macroRecorder = {
      ...mocks.idleMacroRecorder,
      isRecording: true,
      recordInput: activeRecordInput,
    };
    view.rerender(<Harness />);
    await act(async () => Promise.resolve());

    expect(mocks.MockTerminal.instances).toHaveLength(1);
    await act(async () => {
      await mocks.MockTerminal.instances[0].emitInput("whoami");
    });
    expect(activeRecordInput).toHaveBeenCalledWith("whoami");
    expect(mocks.idleMacroRecorder.recordInput).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("send_ssh_input", {
      sessionId: "backend-ssh-1",
      data: "whoami",
    });
    expect(mocks.addHistoryEntry).not.toHaveBeenCalled();
  });

  it("leaves the connected state once input reports the shell mailbox is closed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "send_ssh_input") {
        return Promise.reject(
          "Failed to send input to shell: SSH shell mailbox is closed",
        );
      }
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true),
    );

    await act(async () => {
      await mocks.MockTerminal.instances[0].emitInput("\x1b[A");
    });
    await waitFor(() => expect(model?.status).not.toBe("connected"));
    expect(model!.sshFailure).toMatchObject({
      kind: "transport",
      recoverable: true,
    });
    expect(model!.sshFailure?.technicalDetails).toMatch(/mailbox is closed/);

    // Later keystrokes are dropped locally rather than failing per key.
    await act(async () => {
      await mocks.MockTerminal.instances[0].emitInput("\x1b[A");
    });
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "send_ssh_input",
      ),
    ).toHaveLength(1);
    expect(error).not.toHaveBeenCalledWith(
      "Failed to send SSH input:",
      expect.anything(),
    );
  });

  it("opens a background MCP channel and sends input to the live shell once", async () => {
    mocks.settingsContext.settings = {
      mcpServer: {
        ...DEFAULT_MCP_CONFIG,
        allow_session_channels: true,
        allow_session_input: true,
      },
    };
    let model: WebTerminalMgr | null = null;
    const Harness = ({ active }: { active: boolean }) => {
      model = useWebTerminal(session, undefined, active);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness active />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    view.rerender(<Harness active={false} />);
    const channels = new SessionChannels();
    const workspace = () => ({
      databaseScope: "db",
      sessions: [{ ...session, status: "connected" as const }],
    });
    try {
      await act(async () => {
        const open = await channels.execute(
          "client",
          {
            kind: "channel",
            tool: "open_session_channel",
            arguments: { sessionId: session.id },
          },
          "db",
          workspace,
        );
        expect(open.status).toBe("opened");
        const sent = await channels.execute(
          "client",
          {
            kind: "channel",
            tool: "send_terminal_input",
            arguments: {
              channelId: open.channelId as string,
              text: "pwd",
              key: "Enter",
            },
          },
          "db",
          workspace,
        );
        expect(sent.status).toBe("submitted");
      });
      expect(
        mocks.invoke.mock.calls.filter(([cmd]) => cmd === "send_ssh_input"),
      ).toEqual([
        ["send_ssh_input", { sessionId: "backend-ssh-1", data: "pwd\r" }],
      ]);
    } finally {
      view.unmount();
      channels.clear();
    }
  });

  it("shares the exact terminal selection only after desktop confirmation", async () => {
    mocks.settingsContext.settings = {
      mcpServer: { ...DEFAULT_MCP_CONFIG, allow_terminal_sharing: true },
    };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const selection = "  selected\nterminal output  ";
    vi.spyOn(mocks.MockTerminal.instances[0], "getSelection").mockReturnValue(
      selection,
    );
    mocks.confirmPaste.mockReturnValueOnce(false);
    await act(async () => model!.shareSelectionWithMcp?.());
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "mcp_share_terminal_selection",
      expect.anything(),
    );
    expect(mocks.requestPrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({
        defaultAction: "cancel",
        preview: { label: "Selected terminal text", text: selection },
      }),
      expect.anything(),
    );
    const originalInvoke = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation((command, args) =>
      command === "mcp_share_terminal_selection"
        ? Promise.resolve("one-time-fixture")
        : originalInvoke?.(command, args),
    );
    await act(async () => model!.shareSelectionWithMcp?.());
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_share_terminal_selection", {
      data: selection,
    });
  });

  it.each(["success", "empty", "unavailable", "rejected", "throws"])(
    "reports terminal selection copy outcome: %s",
    async (outcome) => {
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      };
      render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));
      vi.spyOn(mocks.MockTerminal.instances[0], "getSelection").mockReturnValue(
        outcome === "empty" ? "" : "  selected\nterminal text  ",
      );
      if (outcome === "unavailable") {
        Object.defineProperty(navigator, "clipboard", { value: undefined });
      } else if (outcome === "rejected") {
        mocks.clipboard.writeText.mockRejectedValueOnce(new Error("denied"));
      } else if (outcome === "throws") {
        mocks.clipboard.writeText.mockImplementationOnce(() => {
          throw new Error("unavailable");
        });
      }
      await expect(model!.copySelection()).resolves.toBe(outcome === "success");
      if (outcome === "success") {
        expect(mocks.clipboard.writeText).toHaveBeenCalledWith(
          "  selected\nterminal text  ",
        );
        expect(mocks.toast.success).toHaveBeenCalledWith(
          "Copied to clipboard",
          2000,
        );
      } else {
        expect(mocks.toast.success).not.toHaveBeenCalled();
        if (outcome === "empty") {
          expect(mocks.toast.info).toHaveBeenCalledWith(
            "Select terminal text to copy first",
            3000,
          );
          expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
        } else {
          expect(mocks.toast.error).toHaveBeenCalledWith(
            outcome === "unavailable"
              ? "Clipboard access is unavailable"
              : "Failed to copy to clipboard",
            3000,
          );
        }
      }
    },
  );

  it("keeps clipboard callbacks stable while reporting through the latest toast", async () => {
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(mocks.MockTerminal.instances).toHaveLength(1);
    const originalCopy = model!.copySelection;

    const latestToast = mocks.createToast();
    mocks.toastContext.current = latestToast;
    view.rerender(<Harness />);
    await act(async () => Promise.resolve());

    expect(mocks.MockTerminal.instances).toHaveLength(1);
    expect(model!.copySelection).toBe(originalCopy);
    await model!.copySelection();
    expect(latestToast.info).toHaveBeenCalledWith(
      "Select terminal text to copy first",
      3000,
    );
    mocks.clipboard.readText.mockRejectedValueOnce(new Error("read denied"));
    await expect(model!.pasteFromClipboard()).resolves.toBe(false);
    expect(latestToast.error).toHaveBeenCalledWith(
      "Failed to read from the clipboard",
      3000,
    );
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("keeps ordinary xterm input outside clipboard policy", async () => {
    mocks.settingsContext.settings = {
      trimPastedWhitespace: true,
      warnOnMultiLinePaste: true,
      maxPasteLengthChars: 1,
    };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await act(async () => {
      await mocks.MockTerminal.instances[0].emitInput("  typed\ninput  ");
    });

    expect(mocks.confirmPaste).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("send_ssh_input", {
      sessionId: "backend-ssh-1",
      data: "  typed\ninput  ",
    });
  });

  it("uses the default multiline warning and fails closed when cancelled", async () => {
    mocks.clipboard.readText.mockResolvedValue("first\nsecond");
    mocks.confirmPaste.mockReturnValue(false);
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const pasted = await model!.pasteFromClipboard();

    expect(pasted).toBe(false);
    expect(mocks.confirmPaste).toHaveBeenCalledOnce();
    const request = mocks.confirmPaste.mock.calls[0][0];
    expect(request).toEqual(
      terminalPastePrompt({
        text: "first\nsecond",
        session: promptSession,
        multiLine: true,
      }),
    );
    expect(request.preview?.text).toBe("first\nsecond");
    // A paste is different text every time: no "Don't ask again".
    expect(request.remember).toBeUndefined();
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "send_ssh_input",
      ),
    ).toHaveLength(0);
  });

  it("combines paste risks into one prompt, trims, and sends once", async () => {
    mocks.settingsContext.settings = {
      trimPastedWhitespace: true,
      warnOnMultiLinePaste: true,
      maxPasteLengthChars: 5,
    };
    mocks.clipboard.readText.mockResolvedValue("  one\ntwo  ");
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const pasted = await model!.pasteFromClipboard();

    expect(pasted).toBe(true);
    expect(mocks.confirmPaste).toHaveBeenCalledOnce();
    const request = mocks.confirmPaste.mock.calls[0][0];
    // Both reasons in one request, for the trimmed text.
    expect(request).toEqual(
      terminalPastePrompt({
        text: "one\ntwo",
        session: promptSession,
        multiLine: true,
        lengthLimit: 5,
      }),
    );
    // The trimmed text is what is shown, and what is shown is what is sent.
    expect(request.preview?.text).toBe("one\ntwo");
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "send_ssh_input",
      ),
    ).toEqual([
      [
        "send_ssh_input",
        { sessionId: "backend-ssh-1", data: request.preview?.text },
      ],
    ]);
  });

  it("prompts only when processed text is strictly over the max length", async () => {
    mocks.settingsContext.settings = {
      trimPastedWhitespace: true,
      warnOnMultiLinePaste: false,
      maxPasteLengthChars: 5,
    };
    mocks.clipboard.readText
      .mockResolvedValueOnce("  12345  ")
      .mockResolvedValueOnce("123456");
    mocks.confirmPaste.mockReturnValue(false);
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(await model!.pasteFromClipboard()).toBe(true);
    expect(await model!.pasteFromClipboard()).toBe(false);

    expect(mocks.confirmPaste).toHaveBeenCalledOnce();
    const request = mocks.confirmPaste.mock.calls[0][0];
    // Asked for its length alone: it is one line.
    expect(request).toEqual(
      terminalPastePrompt({
        text: "123456",
        session: promptSession,
        multiLine: false,
        lengthLimit: 5,
      }),
    );
    expect(request.preview?.text).toBe("123456");
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "send_ssh_input",
      ),
    ).toEqual([
      ["send_ssh_input", { sessionId: "backend-ssh-1", data: "12345" }],
    ]);
  });

  it("bypasses the multiline prompt when the warning is disabled", async () => {
    mocks.settingsContext.settings = {
      warnOnMultiLinePaste: false,
      maxPasteLengthChars: 0,
    };
    mocks.clipboard.readText.mockResolvedValue("first\nsecond");
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(await model!.pasteFromClipboard()).toBe(true);

    expect(mocks.confirmPaste).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("send_ssh_input", {
      sessionId: "backend-ssh-1",
      data: "first\nsecond",
    });
  });

  it("captures native xterm paste and routes it through the same policy gate", async () => {
    mocks.confirmPaste.mockReturnValue(false);
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} data-testid="canvas" />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const pasteEvent = new Event("paste", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: () => "first\nsecond" },
    });

    await act(async () => {
      view.getByTestId("canvas").dispatchEvent(pasteEvent);
      await Promise.resolve();
    });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(mocks.confirmPaste).toHaveBeenCalledOnce();
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "send_ssh_input",
      ),
    ).toHaveLength(0);
  });

  it.each([
    { sshEnabled: true, globalEnabled: false, shouldPaste: true },
    { sshEnabled: false, globalEnabled: true, shouldPaste: false },
  ])(
    "uses SSH paste-on-right-click=$sshEnabled ahead of global=$globalEnabled",
    async ({ sshEnabled, globalEnabled, shouldPaste }) => {
      mocks.terminalConfig = { pasteOnRightClick: sshEnabled };
      mocks.settingsContext.settings = {
        pasteOnRightClick: globalEnabled,
        warnOnMultiLinePaste: false,
      };
      mocks.clipboard.readText.mockResolvedValue("right-click paste");
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} data-testid="canvas" />;
      };

      const view = render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));
      const contextMenuEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
      });
      await act(async () => {
        view.getByTestId("canvas").dispatchEvent(contextMenuEvent);
        await Promise.resolve();
      });

      expect(contextMenuEvent.defaultPrevented).toBe(shouldPaste);
      expect(mocks.clipboard.readText).toHaveBeenCalledTimes(
        shouldPaste ? 1 : 0,
      );
      expect(
        mocks.invoke.mock.calls.filter(
          ([command]) => command === "send_ssh_input",
        ),
      ).toHaveLength(shouldPaste ? 1 : 0);
    },
  );

  it("uses the global right-click setting for non-SSH terminal sessions", async () => {
    mocks.terminalConfig = { pasteOnRightClick: false };
    mocks.settingsContext.settings = {
      pasteOnRightClick: true,
      warnOnMultiLinePaste: false,
    };
    mocks.clipboard.readText.mockResolvedValue("global right-click paste");
    const nonSshSession: ConnectionSession = {
      ...session,
      id: "frontend-telnet-1",
      protocol: "telnet",
    };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(nonSshSession);
      return <div ref={model.containerRef} data-testid="canvas" />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const contextMenuEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
    });
    await act(async () => {
      view.getByTestId("canvas").dispatchEvent(contextMenuEvent);
      await Promise.resolve();
    });

    expect(contextMenuEvent.defaultPrevented).toBe(true);
    expect(mocks.clipboard.readText).toHaveBeenCalledOnce();
    expect(mocks.MockTerminal.instances[0].write).toHaveBeenCalledWith(
      "global right-click paste",
    );
  });

  it("replaces the clear timer and clears only an unchanged clipboard", async () => {
    mocks.settingsContext.settings = {
      warnOnMultiLinePaste: false,
      clearClipboardAfterSeconds: 5,
    };
    let clipboardValue = "first paste";
    mocks.clipboard.readText.mockImplementation(async () => clipboardValue);
    mocks.clipboard.writeText.mockImplementation(async (text: string) => {
      clipboardValue = text;
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    vi.useFakeTimers();
    await model!.pasteFromClipboard();
    await act(async () => vi.advanceTimersByTimeAsync(4_000));

    clipboardValue = "second paste";
    await model!.pasteFromClipboard();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    expect(mocks.clipboard.writeText).toHaveBeenCalledOnce();
    expect(mocks.clipboard.writeText).toHaveBeenCalledWith("");
  });

  it("preserves clipboard content copied after a configured terminal paste", async () => {
    mocks.settingsContext.settings = {
      warnOnMultiLinePaste: false,
      clearClipboardAfterSeconds: 5,
    };
    let clipboardValue = "terminal paste";
    mocks.clipboard.readText.mockImplementation(async () => clipboardValue);
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    vi.useFakeTimers();
    await model!.pasteFromClipboard();
    clipboardValue = "newer unrelated copy";
    await act(async () => vi.advanceTimersByTimeAsync(5_000));

    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("cancels a scheduled clipboard clear when the terminal unmounts", async () => {
    mocks.settingsContext.settings = {
      warnOnMultiLinePaste: false,
      clearClipboardAfterSeconds: 5,
    };
    mocks.clipboard.readText.mockResolvedValue("terminal paste");
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    vi.useFakeTimers();
    await model!.pasteFromClipboard();
    view.unmount();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("never schedules clipboard clearing when the setting is disabled", async () => {
    mocks.settingsContext.settings = {
      warnOnMultiLinePaste: false,
      clearClipboardAfterSeconds: 0,
    };
    mocks.clipboard.readText.mockResolvedValue("terminal paste");
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    vi.useFakeTimers();
    await model!.pasteFromClipboard();
    await act(async () => vi.advanceTimersByTimeAsync(120_000));

    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
  });

  it("surfaces clipboard read and guarded-clear failures without rejecting", async () => {
    mocks.settingsContext.settings = {
      warnOnMultiLinePaste: false,
      clearClipboardAfterSeconds: 1,
    };
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    mocks.clipboard.readText.mockRejectedValueOnce(new Error("read denied"));
    await expect(model!.pasteFromClipboard()).resolves.toBe(false);
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Failed to read from the clipboard",
      3000,
    );

    mocks.clipboard.readText.mockResolvedValueOnce("terminal paste");
    vi.useFakeTimers();
    await model!.pasteFromClipboard();
    mocks.clipboard.readText.mockRejectedValueOnce(new Error("verify denied"));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    expect(mocks.clipboard.writeText).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Failed to clear the clipboard",
      3000,
    );
    consoleError.mockRestore();
  });

  it("records one verified connected and disconnected lifecycle even when VPN cleanup later fails", async () => {
    localStorage.clear();
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "disconnect_ssh") return Promise.resolve(undefined);
      if (command === "acquire_vpn_leases") {
        return Promise.resolve({
          owner_id: (args as { ownerId: string }).ownerId,
          leases: [],
        });
      }
      if (command === "release_vpn_leases") {
        return Promise.resolve({
          owner_id: (args as { ownerId: string }).ownerId,
          released: [],
          errors: ["provider cleanup failed"],
        });
      }
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    view.rerender(<Harness />);
    await act(async () => Promise.resolve());
    await act(async () => {
      await model?.disconnectSsh();
    });

    const activity = JSON.parse(
      localStorage.getItem("sshSessionActivity") ?? "[]",
    );
    expect(activity.map((record: { kind: string }) => record.kind)).toEqual([
      "connected",
      "disconnected",
    ]);
    expect(
      activity.every(
        (record: { sessionId: string }) =>
          record.sessionId === "frontend-ssh-1",
      ),
    ).toBe(true);
  });

  it("records a multi-line shell script as launched in the interactive terminal, not as completed", async () => {
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));

    await act(async () => {
      await model?.runScript({
        id: "script-launch",
        name: "Inspect",
        description: "",
        script: "#!/bin/sh\r\necho ok\r\nread answer",
        language: "sh",
        category: "Test",
        osTags: ["linux"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    });

    // One launch in the session's own shell; no captured run, no typing.
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) =>
          command === "send_ssh_input" ||
          command === "execute_script" ||
          command === "execute_script_in_terminal",
      ),
    ).toEqual([
      [
        "execute_script_in_terminal",
        {
          sessionId: "backend-ssh-1",
          expectedShellId: "shell-ssh-1",
          script: "#!/bin/sh\necho ok\nread answer",
          interpreter: "sh",
        },
      ],
    ]);
    expect(mocks.addHistoryEntry).toHaveBeenCalledExactlyOnceWith(
      "#!/bin/sh\necho ok\nread answer",
      [
        expect.objectContaining({
          sessionId: "frontend-ssh-1",
          source: "web-terminal-script",
          evidence: "dispatch-accepted",
          status: "pending",
        }),
      ],
    );
    const execution = mocks.addHistoryEntry.mock.calls[0][1][0];
    expect(execution).not.toHaveProperty("exitCode");
    expect(execution).not.toHaveProperty("output");
  });

  it("records verified script completion with frontend identity, duration, timestamp, and diagnostic stderr", async () => {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "execute_script") {
        return Promise.resolve({
          stdout: "ok\n",
          stderr: "diagnostic warning",
          exitCode: 0,
        });
      }
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const before = Date.now();
    const dateNow = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_125);

    await act(async () => {
      await model?.runScript({
        id: "script-1",
        name: "Inspect",
        description: "",
        script: "echo ok\necho diagnostic >&2",
        // Captured: its completion is observed. Shell scripts are launched
        // in the interactive terminal instead.
        language: "powershell",
        category: "Test",
        osTags: ["linux"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    });
    const after = new Date().getTime();
    dateNow.mockRestore();

    expect(mocks.invoke).toHaveBeenCalledWith("execute_script", {
      sessionId: "backend-ssh-1",
      script: "echo ok\necho diagnostic >&2",
      interpreter: "powershell",
    });
    expect(mocks.addHistoryEntry).toHaveBeenCalledWith(
      "echo ok\necho diagnostic >&2",
      [
        expect.objectContaining({
          sessionId: "frontend-ssh-1",
          source: "web-terminal-script",
          evidence: "remote-completion",
          status: "success",
          exitCode: 0,
          durationMs: 125,
          output: "ok\n",
          stderr: "diagnostic warning",
          errorMessage: undefined,
        }),
      ],
    );
    const execution = mocks.addHistoryEntry.mock.calls[0][1][0];
    expect(Date.parse(execution.executedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(execution.executedAt)).toBeLessThanOrEqual(after);
  });

  it("records nonzero script completion as verified failure", async () => {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "execute_script") {
        return Promise.resolve({
          stdout: "",
          stderr: "script failed",
          exitCode: 7,
        });
      }
      return Promise.resolve(undefined);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() => {
      expect(mocks.listeners.has("request-terminal-buffer")).toBe(true);
      expect(mocks.listeners.has("ssh-output")).toBe(true);
      expect(mocks.listeners.has("ssh-error")).toBe(true);
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true);
    });

    await act(async () => {
      await model?.runScript({
        id: "script-2",
        name: "Fail",
        description: "",
        script: "echo start\nexit 7",
        language: "powershell",
        category: "Test",
        osTags: ["linux"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    });

    expect(mocks.addHistoryEntry).toHaveBeenCalledWith("echo start\nexit 7", [
      expect.objectContaining({
        sessionId: "frontend-ssh-1",
        evidence: "remote-completion",
        status: "error",
        exitCode: 7,
        stderr: "script failed",
        errorMessage: "script failed",
      }),
    ]);

    await act(async () => {
      view.unmount();
      await Promise.resolve();
    });
    expect(mocks.listeners.size).toBe(0);
  });

  it.each([
    ["captured", "available", undefined],
    ["captured", "unavailable", new Error("transport unavailable")],
    ["terminal", "available", undefined],
    ["terminal", "unavailable", new Error("transport unavailable")],
  ] as const)(
    "never redispatches an ambiguous %s script failure even when the shell is %s",
    async (path, _label, fallbackError) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      mocks.invoke.mockImplementation((command: string) => {
        if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
        if (command === "start_shell") return Promise.resolve("shell-ssh-1");
        if (
          command === "execute_script" ||
          command === "execute_script_in_terminal"
        )
          return Promise.reject(new Error("unsupported"));
        if (command === "send_ssh_input") {
          return fallbackError
            ? Promise.reject(fallbackError)
            : Promise.resolve(undefined);
        }
        return Promise.resolve(undefined);
      });
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      };
      render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));

      await act(async () => {
        await model?.runScript({
          id: "script-fallback",
          name: "Fallback",
          description: "",
          script: "echo one\necho two",
          language: path === "captured" ? "powershell" : "bash",
          category: "Test",
          osTags: ["linux"],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
      });

      expect(mocks.addHistoryEntry).toHaveBeenCalledExactlyOnceWith(
        "echo one\necho two",
        [
          expect.objectContaining(
            path === "captured"
              ? {
                  sessionId: "frontend-ssh-1",
                  source: "web-terminal-script",
                  status: "error",
                  evidence: "dispatch-failed",
                  errorMessage:
                    "Execution could not be confirmed; the script was not retried.",
                }
              : {
                  sessionId: "frontend-ssh-1",
                  source: "web-terminal-script",
                  status: "cancelled",
                  evidence: "dispatch-failed",
                  errorMessage: "unsupported",
                },
          ),
        ],
      );
      // One attempt on the script's own path; nothing through the other
      // path and nothing typed into the shell.
      expect(
        mocks.invoke.mock.calls
          .map(([command]) => command)
          .filter(
            (command) =>
              command === "send_ssh_input" ||
              command === "execute_script" ||
              command === "execute_script_in_terminal",
          ),
      ).toEqual([
        path === "captured" ? "execute_script" : "execute_script_in_terminal",
      ]);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      warn.mockRestore();
      error.mockRestore();
    },
  );

  it.each([true, false])(
    "honors script confirmation policy (%s) and never dispatches a cancelled review",
    async (confirmationRequired) => {
      mocks.settingsContext.settings = {
        sessionQuickActions: { confirmBeforeScriptRun: confirmationRequired },
      };
      mocks.confirmPaste.mockReturnValue(false);
      let model: WebTerminalMgr | null = null;
      render(<ScriptHarness />);
      function ScriptHarness() {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      }
      await waitFor(() => expect(model?.status).toBe("connected"));
      await act(async () => {
        await model?.runScript({
          id: "confirm",
          name: "Fixture",
          description: "",
          script: "echo fixture",
          language: "bash",
          category: "Test",
          osTags: ["linux"],
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
        });
      });
      expect(
        mocks.invoke.mock.calls.filter(
          ([command]) => command === "send_ssh_input",
        ),
      ).toHaveLength(confirmationRequired ? 0 : 1);
      expect(mocks.confirmPaste).toHaveBeenCalledTimes(
        confirmationRequired ? 1 : 0,
      );
    },
  );

  it.each([
    ["powershell", "execute_script"],
    ["bash", "execute_script_in_terminal"],
  ] as const)(
    "does not publish a stale %s script result or classify it as a dispatch failure after a database switch",
    async (language, runCommand) => {
      const implementation = mocks.invoke.getMockImplementation()!;
      let complete!: (value: {
        stdout: string;
        stderr: string;
        exitCode: number;
      }) => void;
      mocks.invoke.mockImplementation((command: string, args: unknown) =>
        command === runCommand
          ? new Promise((resolve) => {
              complete = resolve;
            })
          : implementation(command, args),
      );
      let model: WebTerminalMgr | null = null;
      function Harness() {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      }
      render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));
      let running!: Promise<void>;
      act(() => {
        running = model!.runScript({
          id: "pending",
          name: "Fixture",
          description: "",
          script: "echo one\necho two",
          language,
          category: "Test",
          osTags: ["linux"],
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
        });
      });
      await waitFor(() => expect(complete).toBeTypeOf("function"));
      mocks.databaseId = "different-db";
      await act(async () => {
        complete({ stdout: "private fixture output", stderr: "", exitCode: 0 });
        await running;
      });
      expect(mocks.addHistoryEntry).not.toHaveBeenCalled();
      expect(
        mocks.MockTerminal.instances[0].write.mock.calls.flat().join(""),
      ).not.toContain("private fixture output");
      expect(
        mocks.invoke.mock.calls
          .map(([command]) => command)
          .filter(
            (command) =>
              command === "send_ssh_input" ||
              command === "execute_script" ||
              command === "execute_script_in_terminal",
          ),
      ).toEqual([runCommand]);
      expect(mocks.toast.error).not.toHaveBeenCalled();
    },
  );

  it.each(["cancel", "locked after first step", "stop during pending step"])(
    "safely handles macro %s without sending another command",
    async (reason) => {
      const actual = await vi.importActual<
        typeof import("../../utils/recording/macroService")
      >("../../utils/recording/macroService");
      vi.mocked(macroService.replayMacro).mockImplementation(
        actual.replayMacro,
      );
      mocks.settingsContext.settings = {
        macros: { confirmBeforeReplay: reason === "cancel" },
      };
      mocks.confirmPaste.mockReturnValue(false);
      const implementation = mocks.invoke.getMockImplementation()!;
      let complete!: () => void;
      mocks.invoke.mockImplementation((command: string, args: unknown) =>
        command === "send_ssh_input"
          ? new Promise<void>((resolve) => {
              complete = resolve;
            })
          : implementation(command, args),
      );
      let model: WebTerminalMgr | null = null;
      function Harness() {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      }
      render(<Harness />);
      await waitFor(() => expect(model?.status).toBe("connected"));
      let running!: Promise<void>;
      act(() => {
        running = model!.handleReplayMacro({
          id: "macro",
          name: "Fixture",
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          steps: [
            {
              command: "first",
              delayMs: reason === "stop during pending step" ? 3_600_000 : 0,
              sendNewline: true,
            },
            { command: "second", delayMs: 0, sendNewline: true },
          ],
        });
      });
      if (reason !== "cancel") {
        await waitFor(() => expect(complete).toBeTypeOf("function"));
        if (reason === "locked after first step")
          mocks.databaseAccessible = false;
        else act(() => model!.handleStopReplay());
        complete();
      }
      await act(async () => {
        await running;
      });
      expect(
        mocks.invoke.mock.calls.filter(
          ([command]) => command === "send_ssh_input",
        ),
      ).toHaveLength(reason === "cancel" ? 0 : 1);
      expect(model!.replayingMacro).toBe(false);
    },
  );

  it("refuses a dead reattach actor without automatic dialing, while an explicit reconnect remains available", async () => {
    const implementation = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) =>
      command === "is_session_alive"
        ? Promise.resolve(false)
        : implementation(command, args),
    );
    const retained = {
      ...session,
      backendSessionId: "ended-actor",
      reattachOnly: true,
    };
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(retained);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("error"));
    expect(model!.error).toContain("Reconnect explicitly");
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "connect_ssh"),
    ).toEqual([]);
    await act(async () => {
      await model!.handleReconnect();
    });
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "connect_ssh"),
    ).toHaveLength(1);
    expect(mocks.context.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({ reattachOnly: false }),
      }),
    );
  });

  it("reattaches an existing live SSH actor without dialing a replacement", async () => {
    const implementation = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) =>
      command === "is_session_alive"
        ? Promise.resolve(true)
        : command === "get_shell_info"
          ? Promise.resolve("existing-shell")
          : implementation(command, args),
    );
    const retained = {
      ...session,
      backendSessionId: "existing-actor",
      reattachOnly: true,
    };
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(retained);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(mocks.invoke).toHaveBeenCalledWith("is_session_alive", {
      sessionId: "existing-actor",
    });
    expect(
      mocks.invoke.mock.calls.filter(([command]) => command === "connect_ssh"),
    ).toEqual([]);
    expect(mocks.context.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "UPDATE_SESSION",
        payload: expect.objectContaining({
          backendSessionId: "existing-actor",
          shellId: "existing-shell",
          ownerDatabaseId: session.ownerDatabaseId,
        }),
      }),
    );
  });

  it("repaints the retained screen when a reloaded tab adopts its live SSH session", async () => {
    // The shape restoreSession hands over after a webview reload: no shell id,
    // not yet connected, but a backend session id the backend still holds.
    const retainedOutput =
      "user@host:~$ echo marker\r\nmarker\r\nuser@host:~$ ";
    const implementation = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === "is_session_alive") return Promise.resolve(true);
      if (command === "get_shell_info") return Promise.resolve("live-shell");
      if (command === "get_terminal_buffer_snapshot") {
        return Promise.resolve({
          session_id: "live-actor",
          data: retainedOutput,
          generation: 4,
          sequence_start: 0,
          sequence_end: new TextEncoder().encode(retainedOutput).byteLength,
          retained_start: 0,
          dropped_bytes: 0,
          gap: false,
          generation_changed: false,
          has_more: false,
        });
      }
      return implementation(command, args);
    });
    const reloaded: ConnectionSession = {
      ...session,
      status: "connecting",
      backendSessionId: "live-actor",
      shellId: undefined,
    };
    let model: WebTerminalMgr | null = null;
    function Harness() {
      model = useWebTerminal(reloaded, undefined, true);
      return <div ref={model.containerRef} />;
    }
    render(<Harness />);

    await waitFor(() => expect(model?.status).toBe("connected"));
    const terminal = mocks.MockTerminal.instances[0];
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith(
        retainedOutput,
        expect.any(Function),
      ),
    );
    // A first bind has no cursor: the backend returns everything it retains.
    expect(mocks.invoke).toHaveBeenCalledWith("get_terminal_buffer_snapshot", {
      sessionId: "live-actor",
    });
    // Nothing wipes the repainted screen afterwards.
    const replayOrder =
      terminal.write.mock.invocationCallOrder[
        terminal.write.mock.calls.findIndex(([text]) => text === retainedOutput)
      ];
    for (const wipe of [terminal.reset, terminal.clear]) {
      for (const order of wipe.mock.invocationCallOrder) {
        expect(order).toBeLessThan(replayOrder);
      }
    }
    // Adoption, not a second connection or a second shell.
    const commands = mocks.invoke.mock.calls.map(([command]) => command);
    expect(commands).not.toContain("connect_ssh");
    expect(commands).not.toContain("start_shell");
    expect(commands).not.toContain("reattach_session");
    expect(commands).not.toContain("disconnect_ssh");
  });

  it("acquires the VPN path before SSH and releases it after target disconnect", async () => {
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "ikev2", connectionId: "ike-office" },
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));

    const commandsBeforeDisconnect = mocks.invoke.mock.calls.map(
      ([command]) => command,
    );
    expect(commandsBeforeDisconnect.indexOf("acquire_vpn_leases")).toBeLessThan(
      commandsBeforeDisconnect.indexOf("connect_ssh"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith(
      "acquire_vpn_leases",
      expect.objectContaining({
        ownerId: expect.stringMatching(/^frontend-ssh-1:ssh:[0-9a-f-]+$/i),
        requests: [
          {
            vpn_type: "ikev2",
            connection_id: "ike-office",
            auto_connect: true,
          },
          {
            vpn_type: "wireguard",
            connection_id: "wg-office",
            auto_connect: true,
          },
        ],
      }),
    );
    const acquireCall = mocks.invoke.mock.calls.find(
      ([command]) => command === "acquire_vpn_leases",
    );
    const acquiredOwnerId = (acquireCall?.[1] as { ownerId: string }).ownerId;

    await act(async () => {
      await model?.disconnectSsh();
    });
    const commands = mocks.invoke.mock.calls.map(([command]) => command);
    expect(commands.lastIndexOf("disconnect_ssh")).toBeLessThan(
      commands.lastIndexOf("release_vpn_leases"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: acquiredOwnerId,
    });
  });

  it("keeps the backend and VPN lease on a view-only unmount", async () => {
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    view.unmount();
    await act(async () => Promise.resolve());

    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "disconnect_ssh",
      ),
    ).toHaveLength(0);
    expect(
      mocks.invoke.mock.calls.filter(
        ([command]) => command === "release_vpn_leases",
      ),
    ).toHaveLength(0);
  });

  it("cancels the exact hung SSH reservation when props move from A to B", async () => {
    const fallbackInvoke = mocks.invoke.getMockImplementation();
    const hungConnect = new Promise<string>(() => undefined);
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "connect_ssh") return hungConnect;
      return fallbackInvoke?.(command, args);
    });
    let model: WebTerminalMgr | null = null;
    const Harness = ({
      activeSession,
    }: {
      activeSession: ConnectionSession;
    }) => {
      model = useWebTerminal(activeSession);
      return <div ref={model.containerRef} />;
    };
    const sessionB: ConnectionSession = {
      ...session,
      id: "frontend-terminal-b",
      protocol: "telnet",
    };

    const view = render(<Harness activeSession={session} />);
    await waitFor(() =>
      expect(hasSessionLifecycleActorAttempt(session.id)).toBe(true),
    );
    const reservationDispatchIndex =
      mocks.context.dispatch.mock.calls.findIndex(
        ([action]) =>
          typeof action.payload?.lifecycleActorReservationId === "number",
      );
    expect(reservationDispatchIndex).toBeGreaterThanOrEqual(0);
    expect(
      mocks.context.dispatch.mock.invocationCallOrder[reservationDispatchIndex],
    ).toBeLessThan(mocks.invoke.mock.invocationCallOrder[0]);

    view.rerender(<Harness activeSession={sessionB} />);
    await waitFor(() => {
      expect(hasSessionLifecycleActorAttempt(session.id)).toBe(false);
      expect(hasSessionLifecycleActorAttempt(sessionB.id)).toBe(false);
    });
    view.unmount();
  });

  it("aborts after a deferred path resolve when quarantine lands mid-init", async () => {
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    let resumePath!: () => void;
    mockedResolveRuntimeNetworkPath.mockReturnValueOnce(
      new Promise((resolve) => {
        resumePath = () => resolve(mocks.runtimePath);
      }),
    );
    const Harness = ({
      activeSession,
    }: {
      activeSession: ConnectionSession;
    }) => {
      const model = useWebTerminal(activeSession);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness activeSession={session} />);
    await waitFor(() => {
      expect(hasSessionLifecycleActorAttempt(session.id)).toBe(true);
      expect(mockedResolveRuntimeNetworkPath).toHaveBeenCalled();
    });

    const quarantined: ConnectionSession = {
      ...session,
      status: "error",
      vpnLeaseCleanupQuarantine: {
        proofs: [
          {
            kind: "binding",
            ownerId: "owner-quarantined",
            backendSessionId: "backend-quarantined",
            protocol: "ssh",
            status: "cleanup-pending",
          },
        ],
        proofIncomplete: false,
      },
    };
    await act(async () => {
      view.rerender(<Harness activeSession={quarantined} />);
    });
    await act(async () => {
      resumePath();
    });

    await waitFor(() =>
      expect(hasSessionLifecycleActorAttempt(session.id)).toBe(false),
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "acquire_vpn_leases",
      expect.anything(),
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "connect_ssh",
      expect.anything(),
    );
    view.unmount();
  });

  it("keeps a replacement VPN lease when an overlapping SSH attempt goes stale", async () => {
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    const liveOwners = new Set<string>();
    const acquiredOwners: string[] = [];
    let finishStaleConnect!: (sessionId: string) => void;
    const staleConnect = new Promise<string>((resolve) => {
      finishStaleConnect = resolve;
    });
    let connectCalls = 0;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      const invokeArgs = args as { ownerId?: string } | undefined;
      const ownerId = String(invokeArgs?.ownerId);
      if (command === "acquire_vpn_leases") {
        acquiredOwners.push(ownerId);
        liveOwners.add(ownerId);
        return {
          owner_id: ownerId,
          leases: [
            {
              vpn_type: "wireguard",
              connection_id: "wg-office",
              was_already_connected: connectCalls > 0,
              already_owned: false,
              started_by_lifecycle: true,
              lease_count: liveOwners.size,
            },
          ],
        };
      }
      if (command === "release_vpn_leases") {
        liveOwners.delete(ownerId);
        return { owner_id: ownerId, released: [], errors: [] };
      }
      if (command === "connect_ssh") {
        connectCalls += 1;
        return connectCalls === 1 ? staleConnect : "backend-ssh-replacement";
      }
      if (command === "start_shell") return "shell-ssh-replacement";
      return undefined;
    });

    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);

    await waitFor(() => {
      expect(connectCalls).toBe(1);
      expect(acquiredOwners).toHaveLength(1);
    });

    let reconnectPromise!: Promise<void>;
    act(() => {
      reconnectPromise = model!.handleReconnect();
    });
    await waitFor(() => expect(connectCalls).toBe(2));
    await act(async () => reconnectPromise);
    await waitFor(() => expect(model?.status).toBe("connected"));

    await act(async () => {
      finishStaleConnect("backend-ssh-stale");
      await staleConnect;
    });
    await waitFor(() => expect(liveOwners.size).toBe(1));

    expect(acquiredOwners).toHaveLength(2);
    expect(acquiredOwners[0]).not.toBe(acquiredOwners[1]);
    expect(liveOwners).toEqual(new Set([acquiredOwners[1]]));
    expect((model as WebTerminalMgr | null)?.status).toBe("connected");
    expect((model as WebTerminalMgr | null)?.error).toBe("");
    expect(mocks.invoke).toHaveBeenCalledWith("disconnect_ssh", {
      sessionId: "backend-ssh-stale",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: acquiredOwners[0],
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("release_vpn_leases", {
      ownerId: acquiredOwners[1],
    });
  });

  it("retains a stale SSH backend and its owner until native cleanup retry succeeds", async () => {
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    const liveOwners = new Set<string>();
    const acquiredOwners: string[] = [];
    const releaseCalls: string[] = [];
    let finishStaleConnect!: (sessionId: string) => void;
    const staleConnect = new Promise<string>((resolve) => {
      finishStaleConnect = resolve;
    });
    let connectCalls = 0;
    let staleDisconnectAttempts = 0;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      const invokeArgs = args as
        { ownerId?: string; sessionId?: string } | undefined;
      const ownerId = String(invokeArgs?.ownerId);
      if (command === "acquire_vpn_leases") {
        acquiredOwners.push(ownerId);
        liveOwners.add(ownerId);
        return { owner_id: ownerId, leases: [] };
      }
      if (command === "release_vpn_leases") {
        releaseCalls.push(ownerId);
        liveOwners.delete(ownerId);
        return { owner_id: ownerId, released: [], errors: [] };
      }
      if (command === "connect_ssh") {
        connectCalls += 1;
        return connectCalls === 1 ? staleConnect : "backend-ssh-replacement";
      }
      if (command === "start_shell") return "shell-ssh-replacement";
      if (command === "disconnect_ssh") {
        if (invokeArgs?.sessionId === "backend-ssh-stale") {
          staleDisconnectAttempts += 1;
          if (staleDisconnectAttempts === 1) {
            throw new Error("stale backend still active");
          }
        }
        return undefined;
      }
      return undefined;
    });

    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };
    render(<Harness />);
    await waitFor(() => expect(connectCalls).toBe(1));

    let replacementInit!: Promise<void>;
    act(() => {
      replacementInit = model!.handleReconnect();
    });
    await waitFor(() => expect(connectCalls).toBe(2));
    await act(async () => replacementInit);
    await waitFor(() => expect(model?.status).toBe("connected"));
    expect(liveOwners).toEqual(new Set(acquiredOwners));

    await act(async () => {
      finishStaleConnect("backend-ssh-stale");
      await staleConnect;
    });
    await waitFor(() => expect(staleDisconnectAttempts).toBe(1));
    expect(releaseCalls).not.toContain(acquiredOwners[0]);
    expect(liveOwners).toEqual(new Set(acquiredOwners));
    expect(mocks.context.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          backendSessionId: "backend-ssh-stale",
          status: "error",
          errorMessage: expect.stringMatching(/cleanup failed/i),
          vpnLeaseOwnerIds: expect.arrayContaining(acquiredOwners),
        }),
      }),
    );

    let disconnected = false;
    await act(async () => {
      disconnected = (await model?.disconnectSsh()) ?? false;
    });
    expect(disconnected).toBe(true);
    expect(staleDisconnectAttempts).toBe(2);
    expect(liveOwners).toEqual(new Set());
    expect(releaseCalls).toEqual(expect.arrayContaining(acquiredOwners));
    const staleDisconnectCallOrders = mocks.invoke.mock.calls
      .map(([command, args], index) => ({ command, args, index }))
      .filter(
        ({ command, args }) =>
          command === "disconnect_ssh" &&
          (args as { sessionId?: string })?.sessionId === "backend-ssh-stale",
      )
      .map(({ index }) => index);
    const staleOwnerReleaseIndex = mocks.invoke.mock.calls.findIndex(
      ([command, args]) =>
        command === "release_vpn_leases" &&
        (args as { ownerId?: string })?.ownerId === acquiredOwners[0],
    );
    expect(staleOwnerReleaseIndex).toBeGreaterThan(
      staleDisconnectCallOrders[1],
    );
  });

  it("retains a failed persisted-owner handoff and clears its snapshot only after retry succeeds", async () => {
    const persistedOwner = "frontend-ssh-1:ssh:persisted";
    mocks.runtimePath.transport.vpnPreSteps = [
      { vpnType: "wireguard", connectionId: "wg-office" },
    ];
    const releaseAttempts = new Map<string, number>();
    mocks.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "is_session_alive") return Promise.resolve(true);
      if (command === "get_terminal_buffer") return Promise.resolve("");
      if (command === "get_shell_info")
        return Promise.resolve("existing-shell-1");
      if (command === "disconnect_ssh") return Promise.resolve(undefined);
      if (command === "acquire_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        return Promise.resolve({ owner_id: ownerId, leases: [] });
      }
      if (command === "release_vpn_leases") {
        const ownerId = (args as { ownerId: string }).ownerId;
        const attempts = (releaseAttempts.get(ownerId) ?? 0) + 1;
        releaseAttempts.set(ownerId, attempts);
        return Promise.resolve({
          owner_id: ownerId,
          released: [],
          errors:
            ownerId === persistedOwner && attempts === 1
              ? ["provider busy"]
              : [],
        });
      }
      return Promise.resolve(undefined);
    });

    let model: WebTerminalMgr | null = null;
    const persistedSession: ConnectionSession = {
      ...session,
      status: "connected",
      backendSessionId: "backend-ssh-persisted",
      shellId: "existing-shell-1",
      vpnLeaseOwnerId: persistedOwner,
    };
    const Harness = () => {
      model = useWebTerminal(persistedSession);
      return <div ref={model.containerRef} />;
    };

    render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const acquiredOwner = (
      mocks.invoke.mock.calls.find(
        ([command]) => command === "acquire_vpn_leases",
      )?.[1] as { ownerId: string }
    ).ownerId;
    expect(releaseAttempts.get(persistedOwner)).toBe(1);
    expect(mocks.context.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          vpnLeaseOwnerId: acquiredOwner,
          vpnLeaseOwnerIds: expect.arrayContaining([
            persistedOwner,
            acquiredOwner,
          ]),
        }),
      }),
    );

    await act(async () => {
      await model?.disconnectSsh();
    });
    expect(releaseAttempts.get(persistedOwner)).toBe(2);
    expect(releaseAttempts.get(acquiredOwner)).toBe(1);
    expect(mocks.context.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          vpnLeaseOwnerId: undefined,
          vpnLeaseOwnerIds: undefined,
        }),
      }),
    );
    const commands = mocks.invoke.mock.calls.map(([command]) => command);
    expect(commands.lastIndexOf("disconnect_ssh")).toBeLessThan(
      commands.lastIndexOf("release_vpn_leases"),
    );
  });

  it("suspends routed output writes and resumes from an ordered snapshot", async () => {
    let retained = "";
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "get_terminal_buffer_snapshot") {
        return Promise.resolve({
          session_id: "backend-ssh-1",
          data: retained,
          generation: 1,
          sequence_start: 0,
          sequence_end: new TextEncoder().encode(retained).byteLength,
          retained_start: 0,
          dropped_bytes: 0,
          gap: false,
          generation_changed: false,
        });
      }
      return Promise.resolve(undefined);
    });

    let model: WebTerminalMgr | null = null;
    const Harness = ({ active }: { active: boolean }) => {
      model = useWebTerminal(session, undefined, active);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness active={false} />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    const terminal = mocks.MockTerminal.instances[0];
    expect(terminal).toBeDefined();

    retained = "A";
    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data: "A",
        generation: 1,
        sequence_start: 0,
        sequence_end: 1,
        retained_start: 0,
        dropped_bytes: 0,
      });
    });
    retained = "AB";
    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data: "B",
        generation: 1,
        sequence_start: 1,
        sequence_end: 2,
        retained_start: 0,
        dropped_bytes: 0,
      });
    });
    await act(
      async () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 15);
        }),
    );
    expect(terminal.write).not.toHaveBeenCalled();

    view.rerender(<Harness active />);
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("AB", expect.any(Function)),
    );
    expect(terminal.write).not.toHaveBeenCalledWith("A", expect.any(Function));
    expect(terminal.write).not.toHaveBeenCalledWith("B", expect.any(Function));

    retained = "ABC";
    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data: "C",
        generation: 1,
        sequence_start: 2,
        sequence_end: 3,
        retained_start: 0,
        dropped_bytes: 0,
      });
    });
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("C", expect.any(Function)),
    );

    view.rerender(<Harness active={false} />);
    retained = "ABCD";
    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data: "D",
        generation: 1,
        sequence_start: 3,
        sequence_end: 4,
        retained_start: 0,
        dropped_bytes: 0,
      });
    });
    await act(
      async () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 15);
        }),
    );
    expect(terminal.write).not.toHaveBeenCalledWith("D", expect.any(Function));

    view.rerender(<Harness active />);
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("D", expect.any(Function)),
    );
    expect(
      terminal.write.mock.calls.filter(([data]) => data === "D"),
    ).toHaveLength(1);
    expect(mocks.invoke).toHaveBeenCalledWith("get_terminal_buffer_snapshot", {
      sessionId: "backend-ssh-1",
      generation: 1,
      afterSequence: 3,
    });

    view.unmount();
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(false));
  });

  it("recovers a live sequence gap and a forward history-generation change automatically", async () => {
    let retained = "";
    let generation = 1;
    mocks.invoke.mockImplementation(
      (command: string, args: Record<string, unknown> = {}) => {
        if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
        if (command === "start_shell") return Promise.resolve("shell-ssh-1");
        if (command === "get_terminal_buffer_snapshot") {
          const changed =
            args.generation !== undefined && args.generation !== generation;
          const start = changed
            ? 0
            : ((args.afterSequence as number | undefined) ?? 0);
          return Promise.resolve({
            session_id: "backend-ssh-1",
            data: retained.slice(start),
            generation,
            sequence_start: start,
            sequence_end: retained.length,
            retained_start: 0,
            dropped_bytes: 0,
            gap: changed,
            generation_changed: changed,
          });
        }
        return Promise.resolve(undefined);
      },
    );
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session, undefined, true);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    const terminal = mocks.MockTerminal.instances[0];
    const output = (
      data: string,
      start: number,
      eventGeneration = generation,
    ) =>
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data,
        generation: eventGeneration,
        sequence_start: start,
        sequence_end: start + data.length,
        retained_start: 0,
        dropped_bytes: 0,
      });
    retained = "A";
    act(() => output("A", 0));
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("A", expect.any(Function)),
    );
    retained = "ABC";
    act(() => output("C", 2)); // B's live event was lost; native history still has it.
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("BC", expect.any(Function)),
    );
    expect(terminal.write.mock.calls.map(([data]) => data).join("")).toBe(
      "ABC",
    );
    generation = 2;
    retained = "new";
    act(() => output("new", 0));
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("new", expect.any(Function)),
    );
    expect(terminal.clear).toHaveBeenCalled();
    act(() => output("stale", 3, 1));
    expect(
      terminal.write.mock.calls.some(([data]) => data.includes("stale")),
    ).toBe(false);
    view.unmount();
  });

  it("keeps an event that arrives while the legacy replay RPC is in flight", async () => {
    let resolveLegacyReplay!: (data: string) => void;
    const legacyReplay = new Promise<string>((resolve) => {
      resolveLegacyReplay = resolve;
    });
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "connect_ssh") return Promise.resolve("backend-ssh-1");
      if (command === "start_shell") return Promise.resolve("shell-ssh-1");
      if (command === "get_terminal_buffer_snapshot") {
        return Promise.reject(new Error("legacy backend"));
      }
      if (command === "get_terminal_buffer") return legacyReplay;
      return Promise.resolve(undefined);
    });

    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session, undefined, true);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("get_terminal_buffer", {
        sessionId: "backend-ssh-1",
      }),
    );
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    const terminal = mocks.MockTerminal.instances[0];

    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data: "B",
      });
    });
    expect(terminal.write).not.toHaveBeenCalled();

    await act(async () => {
      resolveLegacyReplay("A");
      await legacyReplay;
    });
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(terminal.write.mock.calls.map(([data]) => data)).toEqual([
        "A",
        "B",
      ]),
    );

    view.unmount();
  });
});

describe("useWebTerminal pre-open writes, post-open fit, and scrollOnOutput", () => {
  const holdRuntimePath = () => {
    let release!: () => void;
    const pathReady = new Promise<
      Awaited<ReturnType<typeof resolveRuntimeNetworkPath>>
    >((resolve) => {
      release = () => resolve(mocks.runtimePath);
    });
    mockedResolveRuntimeNetworkPath.mockReturnValueOnce(pathReady);
    return release;
  };
  const waitForSshReady = (read: () => WebTerminalMgr | null) =>
    vi.waitFor(
      async () => {
        await act(async () => {});
        expect(read()?.status).toBe("connected");
      },
      // vi.waitFor normally advances fake time by its polling interval. Keep
      // that clock frozen while the real async SSH setup and React settle.
      { interval: 0 },
    );
  const sshOutputPayload = (data: string, start: number) => ({
    session_id: "backend-ssh-1",
    data,
    generation: 1,
    sequence_start: start,
    sequence_end: start + data.length,
    retained_start: 0,
    dropped_bytes: 0,
  });

  it("delivers connect banner lines written before the open rAF once the terminal opens (lazy core)", async () => {
    mocks.MockTerminal.lazyCore = true;
    const Harness = () => {
      const model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    vi.useFakeTimers();
    const view = render(<Harness />);
    const terminal = mocks.MockTerminal.instances[0];
    expect(terminal).toBeDefined();
    expect(terminal._core).toBeUndefined();
    expect(terminal.element).toBeNull();

    // initSsh() runs synchronously in the mount effect, before the open rAF.
    const bannerWrites = terminal.writeln.mock.calls.map(([text]) => text);
    expect(bannerWrites).toContain(
      "\x1b[36mConnecting to SSH server...\x1b[0m",
    );
    expect(bannerWrites).toContain(
      `\x1b[90mHost: ${mocks.connection.hostname}\x1b[0m`,
    );

    // The open rAF fires on the next frame and the buffered banner survives.
    await act(async () => vi.advanceTimersByTimeAsync(20));
    expect(terminal.element).not.toBeNull();
    expect(terminal._core).toBeDefined();
    expect(terminal.writeln.mock.calls.map(([text]) => text)).toEqual(
      expect.arrayContaining(bannerWrites),
    );

    view.unmount();
  });

  it.each(["during initial replay", "after initial replay"] as const)(
    "writes ssh-output after open without any resize or ResizeObserver trigger (%s, lazy core)",
    async (eventOrder) => {
      const releasePath = holdRuntimePath();
      mocks.MockTerminal.lazyCore = true;
      const originalResizeObserver = (window as any).ResizeObserver;
      (window as any).ResizeObserver = undefined;
      // A sequenced backend retains live bytes even while initial catch-up is
      // pending. An undefined snapshot/legacy mock cannot model that contract.
      let retained = "";
      const snapshot = () => ({
        session_id: "backend-ssh-1",
        data: retained,
        generation: 1,
        sequence_start: 0,
        sequence_end: new TextEncoder().encode(retained).byteLength,
        retained_start: 0,
        dropped_bytes: 0,
        gap: false,
        generation_changed: false,
      });
      let releaseReplay!: (value: ReturnType<typeof snapshot>) => void;
      const initialReplay = new Promise<ReturnType<typeof snapshot>>(
        (resolve) => {
          releaseReplay = resolve;
        },
      );
      const originalInvoke = mocks.invoke.getMockImplementation()!;
      let replayRequests = 0;
      mocks.invoke.mockImplementation((command: string, ...args: unknown[]) => {
        if (command === "get_terminal_buffer_snapshot") {
          replayRequests++;
          return replayRequests === 1
            ? initialReplay
            : Promise.resolve(snapshot());
        }
        return originalInvoke(command, ...args);
      });
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      };

      vi.useFakeTimers();
      const startedAt = Date.now();
      try {
        const view = render(<Harness />);
        const terminal = mocks.MockTerminal.instances[0];
        // Two frames (open and fit); never reach the 50ms fallback fit timer.
        await act(async () => vi.advanceTimersByTimeAsync(40));
        expect(terminal.element).not.toBeNull();
        expect((model as WebTerminalMgr | null)?.status).toBe("connecting");
        await act(async () => releasePath());
        await waitForSshReady(() => model);
        expect((model as WebTerminalMgr | null)?.status).toBe("connected");
        expect(mocks.listeners.has("ssh-output")).toBe(true);
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(replayRequests).toBe(1);

        if (eventOrder === "after initial replay") {
          await act(async () => releaseReplay(snapshot()));
          // Settle the empty replay's scheduled completion before live output.
          await act(async () => vi.advanceTimersByTimeAsync(1));
        }
        terminal.write.mockClear();
        retained = "A";
        act(() => emitTauriEvent("ssh-output", sshOutputPayload("A", 0)));
        if (eventOrder === "during initial replay") {
          expect(terminal.write).not.toHaveBeenCalled();
          await act(async () => releaseReplay(snapshot()));
        }
        // Keep the original live-output drain budget; no fit/resize rescues it.
        await act(async () => vi.advanceTimersByTimeAsync(5));
        expect(terminal.write).toHaveBeenCalledExactlyOnceWith(
          "A",
          expect.any(Function),
        );
        expect(Date.now() - startedAt).toBeLessThan(50);
        view.unmount();
      } finally {
        (window as any).ResizeObserver = originalResizeObserver;
      }
    },
  );

  it("scrolls to bottom on parsed output only while scrollOnOutput is enabled, and follows the live config", async () => {
    mocks.terminalConfig = { scrollOnOutput: true };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    const terminal = mocks.MockTerminal.instances[0];
    expect(terminal.writeParsedHandlerCount).toBe(1);

    terminal.scrollToBottom.mockClear();
    act(() => {
      emitTauriEvent("ssh-output", sshOutputPayload("A", 0));
    });
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("A", expect.any(Function)),
    );
    expect(terminal.scrollToBottom).toHaveBeenCalled();

    // Flip the setting off; a rerender refreshes the config ref, no remount.
    mocks.terminalConfig = { scrollOnOutput: false };
    mocks.settingsContext.settings = { sshTerminal: { revision: 2 } };
    view.rerender(<Harness />);
    expect(mocks.MockTerminal.instances).toHaveLength(1);
    terminal.scrollToBottom.mockClear();
    act(() => {
      emitTauriEvent("ssh-output", sshOutputPayload("B", 1));
    });
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("B", expect.any(Function)),
    );
    expect(terminal.scrollToBottom).not.toHaveBeenCalled();

    // And back on again.
    mocks.terminalConfig = { scrollOnOutput: true };
    mocks.settingsContext.settings = { sshTerminal: { revision: 3 } };
    view.rerender(<Harness />);
    terminal.scrollToBottom.mockClear();
    act(() => {
      emitTauriEvent("ssh-output", sshOutputPayload("C", 2));
    });
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("C", expect.any(Function)),
    );
    expect(terminal.scrollToBottom).toHaveBeenCalled();
    expect(mocks.MockTerminal.instances).toHaveLength(1);

    view.unmount();
  });

  it("does not scroll on output when scrollOnOutput is disabled", async () => {
    mocks.terminalConfig = { scrollOnOutput: false };
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    const terminal = mocks.MockTerminal.instances[0];
    terminal.scrollToBottom.mockClear();
    act(() => {
      emitTauriEvent("ssh-output", sshOutputPayload("A", 0));
    });
    await waitFor(() =>
      expect(terminal.write).toHaveBeenCalledWith("A", expect.any(Function)),
    );
    expect(terminal.scrollToBottom).not.toHaveBeenCalled();

    view.unmount();
  });

  it("disposes the onWriteParsed subscription on unmount", async () => {
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} />;
    };

    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const terminal = mocks.MockTerminal.instances[0];
    expect(terminal.writeParsedHandlerCount).toBe(1);

    view.unmount();
    expect(terminal.writeParsedHandlerCount).toBe(0);
    expect(terminal.writeParsedDisposeCount).toBe(1);
  });

  it.each([0, 1_500])(
    "falls back to a one-shot onRender fit once the retry budget is exhausted, with SSH setup delayed %sms",
    async (setupDelay) => {
      const releasePath = holdRuntimePath();
      mocks.MockTerminal.lazyCore = true;
      let model: WebTerminalMgr | null = null;
      const Harness = () => {
        model = useWebTerminal(session);
        return <div ref={model.containerRef} />;
      };

      vi.useFakeTimers();
      const view = render(<Harness />);
      const terminal = mocks.MockTerminal.instances[0];
      // Keep the render service dimension-less even after open() so every fit
      // attempt fails and the retry budget (20 x 50ms) runs out.
      const core = terminal.rawCore;
      const dimensions = core.renderService.dimensions;
      core.renderService.dimensions = undefined;

      const resizeCalls = () =>
        mocks.invoke.mock.calls.filter(
          ([command]) => command === "resize_ssh_shell",
        );

      await act(async () => vi.advanceTimersByTimeAsync(40));
      expect(terminal.element).not.toBeNull();
      expect(terminal.renderHandlerCount).toBe(0);
      if (setupDelay) {
        // Fitting can exhaust its virtual budget while asynchronous SSH setup
        // is still pending. Advancing that clock is not a connection receipt.
        await act(async () => vi.advanceTimersByTimeAsync(setupDelay));
        expect((model as WebTerminalMgr | null)?.status).toBe("connecting");
        expect(terminal.renderHandlerCount).toBe(1);
        expect(resizeCalls()).toHaveLength(0);
      }
      await act(async () => releasePath());
      await waitForSshReady(() => model);
      await act(async () => vi.advanceTimersByTimeAsync(1_200));
      expect((model as WebTerminalMgr | null)?.status).toBe("connected");
      // Budget spent: no fit ever succeeded, and a single onRender fallback is
      // now armed instead of giving up for good.
      expect(resizeCalls()).toHaveLength(0);
      expect(terminal.renderHandlerCount).toBe(1);

      // Once the renderer reports in, the fallback fires exactly once, disposes
      // itself, and re-arms a fit that now succeeds.
      core.renderService.dimensions = dimensions;
      act(() => terminal.emitRender());
      expect(terminal.renderHandlerCount).toBe(0);
      expect(terminal.renderDisposeCount).toBe(1);
      await act(async () => vi.advanceTimersByTimeAsync(40));
      expect(resizeCalls()).toHaveLength(1);
      expect(resizeCalls()[0][1]).toMatchObject({ sessionId: "backend-ssh-1" });

      view.unmount();
    },
  );
});

describe("useWebTerminal layout ownership", () => {
  const mountSized = async () => {
    let model!: WebTerminalMgr;
    const onResize = vi.fn();
    const Harness = ({ active = true }: { active?: boolean }) => {
      model = useWebTerminal(session, onResize, active);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness />);
    await waitFor(() => expect(model.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.MockTerminal.instances[0].element).not.toBeNull(),
    );
    // Exhaust the initial 50ms fit fallback: no unrelated layout event rescues
    // the explicit fullscreen/activation paths under test.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
    mocks.invoke.mockClear();
    onResize.mockClear();
    return { view, Harness, onResize, model: () => model };
  };
  const resized = (cols: number, rows: number) =>
    expect(mocks.invoke).toHaveBeenCalledWith("resize_ssh_shell", {
      sessionId: "backend-ssh-1",
      cols,
      rows,
    });

  it("synchronizes measured fullscreen enter and exit dimensions to the PTY without observer events", async () => {
    const t = await mountSized();
    mocks.fitDimensions = { cols: 172, rows: 53 };
    act(() => t.model().toggleFullscreen());
    await waitFor(() => resized(172, 53));
    expect(t.onResize).toHaveBeenLastCalledWith(172, 53);
    mocks.invoke.mockClear();
    mocks.fitDimensions = { cols: 94, rows: 29 };
    act(() => t.model().toggleFullscreen());
    await waitFor(() => resized(94, 29));
  });

  it("resynchronizes a reactivated terminal and never sends hidden default dimensions", async () => {
    const t = await mountSized();
    t.view.rerender(<t.Harness active={false} />);
    mocks.fitDimensions = { cols: 140, rows: 47 };
    act(() => window.dispatchEvent(new Event("resize")));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "resize_ssh_shell",
      expect.anything(),
    );
    t.view.rerender(<t.Harness active />);
    await waitFor(() => resized(140, 47));
  });

  it("waits for measurable font geometry and resizes on font/settings completion without observer events", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "fonts");
    let finishFonts!: () => void;
    const fonts = Object.assign(new EventTarget(), {
      ready: new Promise<void>((resolve) => {
        finishFonts = resolve;
      }),
    });
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: fonts,
    });
    try {
      const t = await mountSized();
      mocks.fitDimensions = null;
      act(() => window.dispatchEvent(new Event("settings-updated")));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 70)));
      expect(mocks.invoke).not.toHaveBeenCalledWith(
        "resize_ssh_shell",
        expect.anything(),
      );
      mocks.fitDimensions = { cols: 153, rows: 49 };
      act(() => fonts.dispatchEvent(new Event("loadingdone")));
      await waitFor(() => resized(153, 49));
      mocks.fitDimensions = { cols: 147, rows: 45 };
      act(() => window.dispatchEvent(new Event("settings-updated")));
      await waitFor(() => resized(147, 45));

      // A pending font promise and fullscreen timer belong to the disposed
      // terminal; neither may send PTY sizes or steal focus after unmount.
      const terminal = mocks.MockTerminal.instances[0];
      const focus = vi.spyOn(terminal, "focus");
      act(() => t.model().toggleFullscreen());
      t.view.unmount();
      mocks.invoke.mockClear();
      await act(async () => {
        finishFonts();
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      expect(mocks.invoke).not.toHaveBeenCalledWith(
        "resize_ssh_shell",
        expect.anything(),
      );
      expect(focus).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(document, "fonts", original);
      else Reflect.deleteProperty(document, "fonts");
    }
  });
});

describe("useWebTerminal run prompts", () => {
  const promptScript = (overrides: Record<string, unknown> = {}) => ({
    id: "script-prompt",
    name: "Disk usage",
    description: "",
    script: "df -h",
    language: "bash" as const,
    category: "Test",
    osTags: ["linux" as const],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...overrides,
  });
  const promptMacro = (overrides: Record<string, unknown> = {}) => ({
    id: "macro-prompt",
    name: "Restart web",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    steps: [
      {
        command: "sudo systemctl restart nginx",
        delayMs: 0,
        sendNewline: true,
      },
      { command: "systemctl status nginx", delayMs: 0, sendNewline: true },
    ],
    ...overrides,
  });
  const NOT_CONFIRMED: PromptDecision = { confirmed: false, remember: false };
  const CONFIRMED: PromptDecision = { confirmed: true, remember: false };
  const REMEMBERED: PromptDecision = { confirmed: true, remember: true };

  /** Everything that reaches the remote shell through a script, a macro or a paste. */
  const sent = () =>
    mocks.invoke.mock.calls.filter(
      ([command]) =>
        command === "send_ssh_input" ||
        command === "execute_script" ||
        command === "execute_script_in_terminal",
    );

  /**
   * Prompts that stay open until the test answers them. Like the real queue,
   * an abort closes one unanswered; `honourAbort: false` models an answer that
   * was already on its way when the abort came.
   */
  const holdPrompts = ({ honourAbort = true } = {}) => {
    const open: Array<{
      request: PromptRequest;
      signal?: AbortSignal;
      answer: (decision: PromptDecision) => void;
    }> = [];
    mocks.requestPrompt.mockImplementation(
      (request, options) =>
        new Promise<PromptDecision>((resolve) => {
          open.push({ request, signal: options?.signal, answer: resolve });
          if (honourAbort)
            options?.signal?.addEventListener(
              "abort",
              () => resolve(NOT_CONFIRMED),
              { once: true },
            );
        }),
    );
    return open;
  };

  const mountTerminal = async () => {
    let model: WebTerminalMgr | null = null;
    const Harness = () => {
      model = useWebTerminal(session);
      return <div ref={model.containerRef} data-testid="canvas" />;
    };
    const view = render(<Harness />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await waitFor(() =>
      expect(mocks.listeners.has("ssh-shell-closed")).toBe(true),
    );
    const terminal =
      mocks.MockTerminal.instances[mocks.MockTerminal.instances.length - 1];
    // Opened: the terminal's own focus on open is behind us.
    await waitFor(() => expect(terminal.element).not.toBeNull());
    return { view, model: () => model as unknown as WebTerminalMgr, terminal };
  };

  it.each([0, 7])(
    "shows deployment progress until remote script exit %s",
    async (exitCode) => {
      mocks.settingsContext.settings.sessionQuickActions = {
        confirmBeforeScriptRun: false,
      };
      const base = mocks.invoke.getMockImplementation()!;
      let finish!: (result: unknown) => void;
      mocks.invoke.mockImplementation((command: string, args?: unknown) =>
        command === "execute_script"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : base(command, args),
      );
      const t = await mountTerminal();
      let running!: Promise<void>;
      act(() => {
        running = t.model().runScript(
          // Captured: the remote exit status comes back with the run.
          promptScript({
            script: "echo one\necho two",
            language: "powershell",
          }),
        );
      });
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(mocks.toast.loading).toHaveBeenCalledWith(
        expect.stringContaining("Disk usage"),
      );
      expect(
        mocks.toast.update.mock.calls.some(([, patch]) => patch.type),
      ).toBe(false);
      await act(async () => {
        finish({ stdout: "private-output", stderr: "private-error", exitCode });
        await running;
      });
      expect(mocks.toast.update).toHaveBeenLastCalledWith(
        "ssh-deployment-toast",
        expect.objectContaining({
          type: exitCode === 0 ? "success" : "error",
          message:
            exitCode === 0
              ? expect.stringContaining("completed successfully")
              : expect.stringContaining("exit code 7"),
        }),
      );
      expect(JSON.stringify(mocks.toast.update.mock.calls)).not.toMatch(
        /private-output|private-error/,
      );
      t.view.unmount();
    },
  );

  it("reports a multi-line shell script as launched in the terminal rather than completed", async () => {
    mocks.settingsContext.settings.sessionQuickActions = {
      confirmBeforeScriptRun: false,
    };
    const base = mocks.invoke.getMockImplementation()!;
    let finish!: (result: unknown) => void;
    mocks.invoke.mockImplementation((command: string, args?: unknown) =>
      command === "execute_script_in_terminal"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : base(command, args),
    );
    const t = await mountTerminal();
    let running!: Promise<void>;
    act(() => {
      running = t
        .model()
        .runScript(promptScript({ script: "echo one\necho two" }));
    });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(mocks.toast.loading).toHaveBeenCalledWith(
      expect.stringContaining("Disk usage"),
    );
    expect(mocks.toast.update.mock.calls.some(([, patch]) => patch.type)).toBe(
      false,
    );
    await act(async () => {
      finish(undefined);
      await running;
    });
    expect(mocks.toast.update).toHaveBeenLastCalledWith(
      "ssh-deployment-toast",
      expect.objectContaining({
        type: "info",
        message: expect.stringContaining("completion is not yet confirmed"),
      }),
    );
    expect(JSON.stringify(mocks.toast.update.mock.calls)).not.toMatch(
      /completed successfully/,
    );
    t.view.unmount();
  });

  it("reports a refused terminal launch without claiming nothing ran", async () => {
    mocks.settingsContext.settings.sessionQuickActions = {
      confirmBeforeScriptRun: false,
    };
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args?: unknown) =>
      command === "execute_script_in_terminal"
        ? Promise.reject(new Error("private-launch-error"))
        : base(command, args),
    );
    const t = await mountTerminal();
    await act(() =>
      t.model().runScript(promptScript({ script: "echo one\necho two" })),
    );
    expect(mocks.toast.update).toHaveBeenLastCalledWith(
      "ssh-deployment-toast",
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("launch could not be confirmed"),
      }),
    );
    expect(JSON.stringify(mocks.toast.update.mock.calls)).not.toContain(
      "private-launch-error",
    );
    // Not retried, and not replayed through a captured run or the shell.
    expect(sent().map(([command]) => command)).toEqual([
      "execute_script_in_terminal",
    ]);
    t.view.unmount();
  });

  it("reports a one-line script as submitted rather than completed", async () => {
    mocks.settingsContext.settings.sessionQuickActions = {
      confirmBeforeScriptRun: false,
    };
    const t = await mountTerminal();
    await act(() => t.model().runScript(promptScript()));
    expect(mocks.toast.update).toHaveBeenLastCalledWith(
      "ssh-deployment-toast",
      expect.objectContaining({
        type: "info",
        message: expect.stringContaining("Completion is not confirmed"),
      }),
    );
    t.view.unmount();
  });

  it("reports a rejected shell submission without claiming nothing ran", async () => {
    mocks.settingsContext.settings.sessionQuickActions = {
      confirmBeforeScriptRun: false,
    };
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args?: unknown) =>
      command === "send_ssh_input"
        ? Promise.reject(new Error("private-dispatch-error"))
        : base(command, args),
    );
    const t = await mountTerminal();
    await act(() => t.model().runScript(promptScript()));
    expect(mocks.toast.update).toHaveBeenLastCalledWith(
      "ssh-deployment-toast",
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("submission could not be confirmed"),
      }),
    );
    expect(JSON.stringify(mocks.toast.update.mock.calls)).not.toContain(
      "private-dispatch-error",
    );
    t.view.unmount();
  });

  it.each([
    ["powershell", "execute_script"],
    ["bash", "execute_script_in_terminal"],
  ] as const)(
    "removes pending deployment feedback on unmount and suppresses a late %s result",
    async (language, runCommand) => {
      mocks.settingsContext.settings.sessionQuickActions = {
        confirmBeforeScriptRun: false,
      };
      const base = mocks.invoke.getMockImplementation()!;
      let finish!: (result: unknown) => void;
      mocks.invoke.mockImplementation((command: string, args?: unknown) =>
        command === runCommand
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : base(command, args),
      );
      const t = await mountTerminal();
      let running!: Promise<void>;
      act(() => {
        running = t
          .model()
          .runScript(promptScript({ script: "echo one\necho two", language }));
      });
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      t.view.unmount();
      expect(mocks.toast.remove).toHaveBeenCalledWith("ssh-deployment-toast");
      await act(async () => {
        finish({ stdout: "", stderr: "", exitCode: 0 });
        await running;
      });
      expect(
        mocks.toast.update.mock.calls.some(([, patch]) => patch.type),
      ).toBe(false);
      expect(mocks.toast.error).not.toHaveBeenCalled();
    },
  );

  type Kind = "script" | "macro" | "paste";
  const KINDS: Kind[] = ["script", "macro", "paste"];
  /** Starts one of the three flows; the paste text comes from the fake clipboard. */
  const start = (kind: Kind, model: WebTerminalMgr): Promise<unknown> => {
    if (kind === "script") return model.runScript(promptScript());
    if (kind === "macro") return model.handleReplayMacro(promptMacro());
    mocks.clipboard.readText.mockResolvedValue("first\nsecond");
    return model.pasteFromClipboard();
  };

  const dropSession = () =>
    emitTauriEvent("ssh-shell-closed", {
      session_id: "backend-ssh-1",
      reason: "transport_error",
      recoverable: false,
      message: "fixture transport closed",
    });

  it("asks for a script run with the session, the script and the exact text that will be sent", async () => {
    const t = await mountTerminal();
    const script = promptScript({ script: "#!/bin/bash\ndf -h\nfree -m" });
    await act(() => t.model().runScript(script));
    expect(mocks.requestPrompt).toHaveBeenCalledOnce();
    const [request, options] = mocks.requestPrompt.mock.calls[0];
    // The shebang is part of the reviewed and deployed script file.
    expect(request).toEqual(
      sshScriptRunPrompt({
        script,
        command: "#!/bin/bash\ndf -h\nfree -m",
        session: promptSession,
        offerRemember: true,
      }),
    );
    expect(request.title).toContain("Disk usage");
    expect(request.title).toContain("SSH test");
    expect(request.preview?.text).toBe("#!/bin/bash\ndf -h\nfree -m");
    expect(request.remember).toBeDefined();
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(sent()).toEqual([
      [
        "execute_script_in_terminal",
        {
          sessionId: "backend-ssh-1",
          expectedShellId: "shell-ssh-1",
          script: request.preview?.text,
          interpreter: "bash",
        },
      ],
    ]);
  });

  it("asks for a macro replay with its steps and replays the reviewed macro", async () => {
    const t = await mountTerminal();
    const macro = promptMacro();
    await act(() => t.model().handleReplayMacro(macro));
    expect(mocks.requestPrompt).toHaveBeenCalledOnce();
    const [request, options] = mocks.requestPrompt.mock.calls[0];
    expect(request).toEqual(
      sshMacroReplayPrompt({
        macro,
        session: promptSession,
        offerRemember: true,
      }),
    );
    expect(request.title).toContain("Restart web");
    expect(request.title).toContain("SSH test");
    expect(request.preview?.text).toContain("sudo systemctl restart nginx");
    expect(request.remember).toBeDefined();
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(macroService.replayMacro).toHaveBeenCalledOnce();
    expect(vi.mocked(macroService.replayMacro).mock.calls[0][1]).toEqual(macro);
  });

  it.each(KINDS)(
    "sends nothing for a %s while its prompt is open, and nothing on Cancel",
    async (kind) => {
      const open = holdPrompts();
      const t = await mountTerminal();
      let running!: Promise<unknown>;
      act(() => {
        running = start(kind, t.model());
      });
      await waitFor(() => expect(open).toHaveLength(1));
      await act(async () => Promise.resolve());
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();

      await act(async () => {
        open[0].answer(NOT_CONFIRMED);
        await running;
      });
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(mocks.toast.error).not.toHaveBeenCalled();
      expect(mocks.addHistoryEntry).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS)(
    "closes an open %s prompt unanswered when the session drops, and sends nothing",
    async (kind) => {
      const open = holdPrompts();
      const t = await mountTerminal();
      let running!: Promise<unknown>;
      act(() => {
        running = start(kind, t.model());
      });
      await waitFor(() => expect(open).toHaveLength(1));
      expect(open[0].signal?.aborted).toBe(false);

      act(() => dropSession());
      expect(open[0].signal?.aborted).toBe(true);
      await act(async () => {
        await running;
      });
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(mocks.toast.error).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS)(
    "closes an open %s prompt unanswered when the terminal unmounts, and sends nothing",
    async (kind) => {
      const open = holdPrompts();
      const t = await mountTerminal();
      let running!: Promise<unknown>;
      act(() => {
        running = start(kind, t.model());
      });
      await waitFor(() => expect(open).toHaveLength(1));

      act(() => t.view.unmount());
      expect(open[0].signal?.aborted).toBe(true);
      await running;
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(mocks.toast.error).not.toHaveBeenCalled();
    },
  );

  it.each(KINDS)(
    "treats a %s answer that arrives after the session dropped as not confirmed",
    async (kind) => {
      const open = holdPrompts({ honourAbort: false });
      const t = await mountTerminal();
      let running!: Promise<unknown>;
      act(() => {
        running = start(kind, t.model());
      });
      await waitFor(() => expect(open).toHaveLength(1));

      act(() => dropSession());
      await act(async () => {
        open[0].answer(CONFIRMED);
        await running;
      });
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      // Closed, not failed: the user is not told an action went wrong.
      expect(mocks.toast.error).not.toHaveBeenCalled();
    },
  );

  it("does not paste into a session that began disconnecting while the prompt was open", async () => {
    const open = holdPrompts();
    const base = mocks.invoke.getMockImplementation()!;
    let finishDisconnect!: () => void;
    mocks.invoke.mockImplementation((command: string, args?: unknown) =>
      command === "disconnect_ssh"
        ? new Promise<void>((resolve) => {
            finishDisconnect = resolve;
          })
        : base(command, args),
    );
    const t = await mountTerminal();
    let pasting!: Promise<unknown>;
    act(() => {
      pasting = start("paste", t.model());
    });
    await waitFor(() => expect(open).toHaveLength(1));

    let disconnecting!: Promise<boolean>;
    act(() => {
      disconnecting = t.model().disconnectSsh();
    });
    await waitFor(() => expect(finishDisconnect).toBeTypeOf("function"));
    // The native disconnect is still pending: the status has not changed yet,
    // so nothing has closed the prompt.
    expect(t.model().status).toBe("connected");
    expect(open[0].signal?.aborted).toBe(false);

    await act(async () => {
      open[0].answer(CONFIRMED);
      expect(await pasting).toBe(false);
    });
    expect(sent()).toEqual([]);
    await act(async () => {
      finishDisconnect();
      await disconnecting;
    });
    expect(sent()).toEqual([]);
  });

  it.each(KINDS)(
    "shows one prompt per terminal: while a %s prompt is open nothing else asks or sends",
    async (kind) => {
      const open = holdPrompts();
      const t = await mountTerminal();
      let running!: Promise<unknown>;
      act(() => {
        running = start(kind, t.model());
      });
      await waitFor(() => expect(open).toHaveLength(1));

      mocks.clipboard.readText.mockResolvedValue("third\nfourth");
      await act(async () => {
        expect(await t.model().pasteFromClipboard()).toBe(false);
        await t.model().handleReplayMacro(promptMacro({ id: "macro-other" }));
        await t.model().runScript(promptScript({ id: "script-other" }));
      });
      const pasteEvent = new Event("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { getData: () => "fifth\nsixth" },
      });
      await act(async () => {
        t.view.getByTestId("canvas").dispatchEvent(pasteEvent);
        await Promise.resolve();
      });
      expect(open).toHaveLength(1);
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();

      // Answered: the next request asks again.
      await act(async () => {
        open[0].answer(NOT_CONFIRMED);
        await running;
      });
      let next!: Promise<unknown>;
      act(() => {
        next = start(kind, t.model());
      });
      await waitFor(() => expect(open).toHaveLength(2));
      expect(open[1].signal).not.toBe(open[0].signal);
      expect(open[1].signal?.aborted).toBe(false);
      await act(async () => {
        open[1].answer(NOT_CONFIRMED);
        await next;
      });
      expect(sent()).toEqual([]);
    },
  );

  it("keeps typed input and session output flowing while a prompt is open", async () => {
    const open = holdPrompts();
    const t = await mountTerminal();
    await waitFor(() => expect(mocks.listeners.has("ssh-output")).toBe(true));
    let running!: Promise<unknown>;
    act(() => {
      running = start("script", t.model());
    });
    await waitFor(() => expect(open).toHaveLength(1));

    await act(async () => {
      await t.terminal.emitInput("x");
    });
    expect(sent()).toEqual([
      ["send_ssh_input", { sessionId: "backend-ssh-1", data: "x" }],
    ]);
    act(() => {
      emitTauriEvent("ssh-output", {
        session_id: "backend-ssh-1",
        data: "STREAMED",
        generation: 1,
        sequence_start: 0,
        sequence_end: 8,
        retained_start: 0,
        dropped_bytes: 0,
      });
    });
    await waitFor(() =>
      expect(t.terminal.write).toHaveBeenCalledWith(
        "STREAMED",
        expect.any(Function),
      ),
    );
    expect(open).toHaveLength(1);
    await act(async () => {
      open[0].answer(NOT_CONFIRMED);
      await running;
    });
  });

  it.each(["script", "macro"] as const)(
    "does not ask again for a %s the user chose to remember, for that exact content only",
    async (kind) => {
      const answers = [REMEMBERED, CONFIRMED, CONFIRMED, CONFIRMED];
      mocks.requestPrompt.mockImplementation(
        async () => answers.shift() ?? CONFIRMED,
      );
      const t = await mountTerminal();
      const run = (overrides: Record<string, unknown> = {}) =>
        act(() =>
          kind === "script"
            ? t.model().runScript(promptScript(overrides))
            : t.model().handleReplayMacro(promptMacro(overrides)),
        );
      const edited =
        kind === "script"
          ? { script: "df -h /var" }
          : {
              steps: [
                {
                  command: "sudo systemctl restart nginx",
                  delayMs: 0,
                  sendNewline: false,
                },
                {
                  command: "systemctl status nginx",
                  delayMs: 0,
                  sendNewline: true,
                },
              ],
            };
      const runs = () =>
        kind === "script"
          ? sent().length
          : vi.mocked(macroService.replayMacro).mock.calls.length;

      await run();
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);
      // Remembered: the same content runs again without a prompt.
      await run();
      await run({ name: "Renamed, same commands" });
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);
      expect(runs()).toBe(3);
      // Another script or macro is not covered by that answer.
      await run({ id: `${kind}-other` });
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
      // Changed content asks again ...
      await run(edited);
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(3);
      // ... and so does the original once it has changed back.
      await run();
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(4);
      expect(runs()).toBe(6);
    },
  );

  it("treats another interpreter as changed script content", async () => {
    mocks.requestPrompt.mockImplementation(async () => REMEMBERED);
    const t = await mountTerminal();
    const script = { script: "echo one\necho two" };
    await act(() => t.model().runScript(promptScript(script)));
    await act(() => t.model().runScript(promptScript(script)));
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);
    await act(() =>
      t.model().runScript(promptScript({ ...script, language: "sh" })),
    );
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
  });

  it.each(["script", "macro"] as const)(
    "asks again for a remembered %s after the session reconnects or drops",
    async (kind) => {
      mocks.requestPrompt.mockImplementation(async () => REMEMBERED);
      const t = await mountTerminal();
      const run = () =>
        act(() =>
          kind === "script"
            ? t.model().runScript(promptScript())
            : t.model().handleReplayMacro(promptMacro()),
        );
      await run();
      await run();
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);

      // The fixture backend answers with the same session id, so only the
      // terminal forgetting on the way out of `connected` can ask again.
      await act(async () => {
        await t.model().handleReconnect();
      });
      expect(t.model().status).toBe("connected");
      await run();
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
      await run();
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
    },
  );

  it("forgets what it remembered when the same view moves to another session", async () => {
    mocks.requestPrompt.mockImplementation(async () => REMEMBERED);
    let model: WebTerminalMgr | null = null;
    const Harness = ({ target }: { target: ConnectionSession }) => {
      model = useWebTerminal(target);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness target={session} />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    await act(() => model!.runScript(promptScript()));
    await act(() => model!.runScript(promptScript()));
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);

    // The view keeps its backend actor here, so the next session has the same
    // backend id: only the terminal forgetting as it lets go can ask again.
    view.rerender(<Harness target={{ ...session, id: "frontend-ssh-2" }} />);
    await waitFor(() => expect(mocks.MockTerminal.instances).toHaveLength(2));
    await waitFor(() => expect(model?.status).toBe("connected"));
    await act(() => model!.runScript(promptScript()));
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("asks every time when the box was not ticked, and never remembers a paste", async () => {
    const t = await mountTerminal();
    await act(() => t.model().runScript(promptScript()));
    await act(() => t.model().runScript(promptScript()));
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);

    // Even an answer that claims "remember" cannot skip the next paste prompt.
    mocks.requestPrompt.mockImplementation(async () => REMEMBERED);
    mocks.clipboard.readText.mockResolvedValue("first\nsecond");
    expect(await t.model().pasteFromClipboard()).toBe(true);
    expect(await t.model().pasteFromClipboard()).toBe(true);
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(4);
    expect(mocks.requestPrompt.mock.calls[2][0].remember).toBeUndefined();
    expect(mocks.requestPrompt.mock.calls[3][0].remember).toBeUndefined();
  });

  it.each(["script", "macro"] as const)(
    "still re-checks the library for a remembered %s and sends nothing when it changed",
    async (kind) => {
      mocks.requestPrompt.mockImplementation(async () => REMEMBERED);
      const t = await mountTerminal();
      const run = () =>
        act(() =>
          kind === "script"
            ? t.model().runScript(promptScript())
            : t.model().handleReplayMacro(promptMacro()),
        );
      await run();
      mocks.invoke.mockClear();
      vi.mocked(macroService.replayMacro).mockClear();
      (kind === "script"
        ? mocks.reviewAppScript
        : mocks.reviewAppMacro
      ).mockRejectedValue(new Error("App entry changed"));
      await run();
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(mocks.toast.error).toHaveBeenCalledOnce();
    },
  );

  it.each(KINDS)(
    "sends nothing for a %s when the window has no prompt host, and says so",
    async (kind) => {
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      mocks.requestPrompt.mockImplementation(() =>
        Promise.reject(new PromptHostUnavailableError()),
      );
      const t = await mountTerminal();
      await act(async () => {
        await start(kind, t.model());
      });
      expect(sent()).toEqual([]);
      expect(macroService.replayMacro).not.toHaveBeenCalled();
      expect(mocks.toast.error).toHaveBeenCalledOnce();
      if (kind === "paste")
        expect(mocks.toast.error).toHaveBeenCalledWith(
          "Failed to confirm the terminal paste",
          3000,
        );
      // The guard is released: a later request can ask again.
      mocks.requestPrompt.mockImplementation(async () => CONFIRMED);
      await act(async () => {
        await start(kind, t.model());
      });
      expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
      consoleError.mockRestore();
    },
  );

  it("never logs the script, the macro steps or the pasted text", async () => {
    const logged: unknown[][] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          logged.push(args);
        }),
    );
    const t = await mountTerminal();
    for (const decision of [CONFIRMED, NOT_CONFIRMED]) {
      mocks.requestPrompt.mockImplementation(async () => decision);
      mocks.clipboard.readText.mockResolvedValue("PRIVATE_PASTE\nsecond");
      await act(async () => {
        await t
          .model()
          .runScript(promptScript({ script: "echo PRIVATE_SCRIPT" }));
        await t.model().handleReplayMacro(
          promptMacro({
            steps: [{ command: "PRIVATE_STEP", delayMs: 0, sendNewline: true }],
          }),
        );
        await t.model().pasteFromClipboard();
      });
    }
    mocks.requestPrompt.mockImplementation(() =>
      Promise.reject(new PromptHostUnavailableError()),
    );
    await act(async () => {
      await t.model().pasteFromClipboard();
    });
    spies.forEach((spy) => spy.mockRestore());
    expect(
      logged.map((args) => args.map(String).join(" ")).join("\n"),
    ).not.toContain("PRIVATE_");
  });

  it("hands the keyboard to the terminal after an answer only when nothing else holds it", async () => {
    const t = await mountTerminal();
    const focus = vi.spyOn(t.terminal, "focus");
    const settleFocus = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

    // The opener is gone (a popover that closed): focus fell to the page.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    await act(() => t.model().handleReplayMacro(promptMacro()));
    await settleFocus();
    expect(focus).toHaveBeenCalledTimes(1);

    // Something else has the keyboard (the opener the dialog returned to).
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    await act(() => t.model().handleReplayMacro(promptMacro()));
    await settleFocus();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    opener.remove();

    // Another dialog is open: the terminal behind it must not take the keys.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    expect(document.activeElement).toBe(document.body);
    await act(() => t.model().handleReplayMacro(promptMacro()));
    await settleFocus();
    expect(focus).toHaveBeenCalledTimes(1);
    dialog.remove();

    // A cancel hands it back the same way as a confirm.
    mocks.confirmPaste.mockReturnValue(false);
    await act(() => t.model().handleReplayMacro(promptMacro()));
    await settleFocus();
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it("does not hand the keyboard to a terminal whose tab is in the background", async () => {
    let model: WebTerminalMgr | null = null;
    const Harness = ({ active }: { active: boolean }) => {
      model = useWebTerminal(session, undefined, active);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness active />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const terminal = mocks.MockTerminal.instances[0];
    await waitFor(() => expect(terminal.element).not.toBeNull());
    const focus = vi.spyOn(terminal, "focus");
    const replayAndSettle = () =>
      act(async () => {
        await model!.handleReplayMacro(promptMacro());
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    (document.activeElement as HTMLElement | null)?.blur();

    view.rerender(<Harness active={false} />);
    await replayAndSettle();
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(1);
    expect(focus).not.toHaveBeenCalled();

    view.rerender(<Harness active />);
    await replayAndSettle();
    expect(mocks.requestPrompt).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("leaves the keyboard with an open prompt when the terminal reflows for fullscreen", async () => {
    const open = holdPrompts();
    const t = await mountTerminal();
    const focus = vi.spyOn(t.terminal, "focus");
    const reflow = () =>
      act(async () => {
        t.model().toggleFullscreen();
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
    let running!: Promise<unknown>;
    act(() => {
      running = start("script", t.model());
    });
    await waitFor(() => expect(open).toHaveLength(1));
    await reflow();
    expect(focus).not.toHaveBeenCalled();

    // Something else holds the keyboard, so the answer itself moves nothing;
    // the next reflow focuses the terminal as it always did.
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    await act(async () => {
      open[0].answer(NOT_CONFIRMED);
      await running;
    });
    await reflow();
    expect(focus).toHaveBeenCalledTimes(1);
    opener.remove();
  });

  it("hands the keyboard to the terminal when a run closes the script picker, not when the user closes it", async () => {
    // No review: nothing but the picker rule can move the keyboard here.
    mocks.settingsContext.settings = {
      sessionQuickActions: { confirmBeforeScriptRun: false },
    };
    const t = await mountTerminal();
    const focus = vi.spyOn(t.terminal, "focus");
    const settleFocus = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    const openPicker = () => {
      act(() => t.model().setShowScriptSelector(true));
      expect(t.model().showScriptSelector).toBe(true);
    };

    // A favourite runs with no picker open: there is nothing to hand over,
    // and nothing is left behind for the next time the picker is dismissed.
    await act(() => t.model().runScript(promptScript()));
    openPicker();
    act(() => t.model().closeScriptSelector());
    await settleFocus();
    expect(t.model().showScriptSelector).toBe(false);
    expect(focus).not.toHaveBeenCalled();

    // A run from the picker closes it, and the terminal takes the keyboard.
    openPicker();
    await act(() => t.model().runScript(promptScript()));
    await settleFocus();
    expect(t.model().showScriptSelector).toBe(false);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(sent()).toHaveLength(2);

    // Never from behind another dialog.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    openPicker();
    await act(() => t.model().runScript(promptScript()));
    await settleFocus();
    dialog.remove();
    expect(t.model().showScriptSelector).toBe(false);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("does not take the keyboard for a tab in the background when a run closes its picker", async () => {
    mocks.settingsContext.settings = {
      sessionQuickActions: { confirmBeforeScriptRun: false },
    };
    let model: WebTerminalMgr | null = null;
    const Harness = ({ active }: { active: boolean }) => {
      model = useWebTerminal(session, undefined, active);
      return <div ref={model.containerRef} />;
    };
    const view = render(<Harness active />);
    await waitFor(() => expect(model?.status).toBe("connected"));
    const terminal = mocks.MockTerminal.instances[0];
    await waitFor(() => expect(terminal.element).not.toBeNull());
    const focus = vi.spyOn(terminal, "focus");
    const runFromPicker = async () => {
      act(() => model!.setShowScriptSelector(true));
      await act(async () => {
        await model!.runScript(promptScript());
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(model!.showScriptSelector).toBe(false);
    };

    act(() => model!.setShowScriptSelector(true));
    view.rerender(<Harness active={false} />);
    await runFromPicker();
    expect(focus).not.toHaveBeenCalled();

    view.rerender(<Harness active />);
    await runFromPicker();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("keeps the script picker open when the run is not confirmed or a re-check fails, and closes it before sending otherwise", async () => {
    const open = holdPrompts();
    const base = mocks.invoke.getMockImplementation()!;
    let finish!: (result: unknown) => void;
    mocks.invoke.mockImplementation((command: string, args?: unknown) =>
      command === "execute_script_in_terminal"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : base(command, args),
    );
    const t = await mountTerminal();
    const script = promptScript({ script: "echo one\necho two" });
    const pick = () => {
      act(() => t.model().setShowScriptSelector(true));
      let running!: Promise<void>;
      act(() => {
        running = t.model().runScript(script);
      });
      return running;
    };

    // Cancel: the picker is still there to pick again.
    let running = pick();
    await waitFor(() => expect(open).toHaveLength(1));
    expect(t.model().showScriptSelector).toBe(true);
    await act(async () => {
      open[0].answer(NOT_CONFIRMED);
      await running;
    });
    expect(t.model().showScriptSelector).toBe(true);

    // Confirmed, but the library entry changed meanwhile: nothing is sent,
    // the user is told, and the picker stays.
    mocks.reviewAppScript.mockRejectedValueOnce(new Error("App entry changed"));
    running = pick();
    await waitFor(() => expect(open).toHaveLength(2));
    await act(async () => {
      open[1].answer(CONFIRMED);
      await running;
    });
    expect(sent()).toEqual([]);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(t.model().showScriptSelector).toBe(true);

    // Confirmed and still current: the picker goes before the remote run
    // has answered.
    running = pick();
    await waitFor(() => expect(open).toHaveLength(3));
    await act(async () => {
      open[2].answer(CONFIRMED);
    });
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(t.model().showScriptSelector).toBe(false);
    await act(async () => {
      finish(undefined);
      await running;
    });
    expect(t.model().showScriptSelector).toBe(false);
    expect(sent().map(([command]) => command)).toEqual([
      "execute_script_in_terminal",
    ]);
  });

  it("keeps two sessions that share a display name apart: prompts, answers and what is remembered", async () => {
    const open = holdPrompts();
    const base = mocks.invoke.getMockImplementation()!;
    let connects = 0;
    mocks.invoke.mockImplementation((command: string, args?: unknown) =>
      command === "connect_ssh"
        ? Promise.resolve(`backend-twin-${++connects}`)
        : base(command, args),
    );
    // Same name, same host, same script: only the session differs.
    const twins = {
      a: { ...session, id: "frontend-twin-a" },
      b: { ...session, id: "frontend-twin-b" },
    };
    const models: { a?: WebTerminalMgr; b?: WebTerminalMgr } = {};
    const View = ({ twin }: { twin: "a" | "b" }) => {
      const model = useWebTerminal(twins[twin]);
      models[twin] = model;
      return <div ref={model.containerRef} />;
    };
    render(
      <>
        <View twin="a" />
        <View twin="b" />
      </>,
    );
    await waitFor(() => {
      expect(models.a?.status).toBe("connected");
      expect(models.b?.status).toBe("connected");
    });
    // Which backend each view talks to, learned without any prompt.
    const backendOf = async (twin: "a" | "b") => {
      mocks.invoke.mockClear();
      await act(() => models[twin]!.sendCancel());
      return (sent()[0][1] as { sessionId: string }).sessionId;
    };
    const backendA = await backendOf("a");
    const backendB = await backendOf("b");
    expect(backendA).not.toBe(backendB);
    mocks.invoke.mockClear();

    // The same script on both: two requests that look alike, one per session.
    let runningA!: Promise<void>;
    let runningB!: Promise<void>;
    act(() => {
      runningA = models.a!.runScript(promptScript());
    });
    // The review includes asynchronous trust reads. Establish which identical
    // prompt belongs to A before starting B; both stay open before any answer.
    await waitFor(() => expect(open).toHaveLength(1));
    act(() => {
      runningB = models.b!.runScript(promptScript());
    });
    await waitFor(() => expect(open).toHaveLength(2));
    expect(open[1].request).toEqual(open[0].request);
    expect(open[0].request.dedupeKey).toBeUndefined();
    expect(open[1].signal).not.toBe(open[0].signal);

    // The second session's answer runs on the second session only.
    await act(async () => {
      open[1].answer(REMEMBERED);
      await runningB;
    });
    expect(sent()).toEqual([
      ["send_ssh_input", { sessionId: backendB, data: "df -h\n" }],
    ]);
    await act(async () => {
      open[0].answer(NOT_CONFIRMED);
      await runningA;
    });
    expect(sent()).toHaveLength(1);

    // Remembered there: it runs again without asking.
    await act(() => models.b!.runScript(promptScript()));
    expect(open).toHaveLength(2);
    expect(sent()).toHaveLength(2);
    // The other session has the same name, script and content, and still asks.
    act(() => {
      runningA = models.a!.runScript(promptScript());
    });
    await waitFor(() => expect(open).toHaveLength(3));
    await act(async () => {
      open[2].answer(NOT_CONFIRMED);
      await runningA;
    });
    expect(sent().every(([, args]) => args.sessionId === backendB)).toBe(true);

    // What was remembered and looked up is keyed by the backend session and
    // the content, never by the name the two sessions share.
    const keyedBy = (backend: string) =>
      mocks.memoryScopes.filter((scope) => scope.sessionId === backend);
    expect(keyedBy(backendA).length).toBeGreaterThan(0);
    expect(keyedBy(backendB).length).toBeGreaterThan(0);
    expect(keyedBy(backendA).length + keyedBy(backendB).length).toBe(
      mocks.memoryScopes.length,
    );
    for (const scope of mocks.memoryScopes) {
      expect(scope.id).toBe("script-prompt");
      expect(scope.content).toContain("df -h");
      expect(JSON.stringify(scope)).not.toContain(session.name);
    }
  });

  it("does not hand the keyboard to a terminal that unmounted with its prompt open", async () => {
    const open = holdPrompts();
    const t = await mountTerminal();
    const focus = vi.spyOn(t.terminal, "focus");
    let running!: Promise<unknown>;
    act(() => {
      running = start("script", t.model());
    });
    await waitFor(() => expect(open).toHaveLength(1));
    act(() => t.view.unmount());
    await running;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(focus).not.toHaveBeenCalled();
  });
});
