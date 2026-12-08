import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionViewer } from "../../src/components/session/SessionViewer";
import type {
  Connection,
  ConnectionSession,
} from "../../src/types/connection/connection";

const mockState = vi.hoisted(() => ({
  connections: [] as Connection[],
  vaultScope: null as { databaseId: string; generation: number } | null,
  throwWebTerminal: false,
  toolTabViewerProps: vi.fn(),
  windowsToolPanelProps: vi.fn(),
  webTerminalProps: vi.fn(),
  webBrowserProps: vi.fn(),
  rdpClientProps: vi.fn(),
  anyDeskClientProps: vi.fn(),
  rdpErrorScreenProps: vi.fn(),
  integrationPanelHostProps: vi.fn(),
  rawSocketClientProps: vi.fn(),
  rloginClientProps: vi.fn(),
  ardClientProps: vi.fn(),
  serialClientProps: vi.fn(),
  telnetClientProps: vi.fn(),
  vncClientProps: vi.fn(),
  sftpClientProps: vi.fn(),
  ftpClientProps: vi.fn(),
  scpClientProps: vi.fn(),
  rustDeskClientProps: vi.fn(),
  mySqlClientProps: vi.fn(),
  postgreSqlClientProps: vi.fn(),
  mongoDbClientProps: vi.fn(),
  spiceClientProps: vi.fn(),
  xdmcpClientProps: vi.fn(),
  x2goNativeClientProps: vi.fn(),
  nxNativeClientProps: vi.fn(),
  smbClientProps: vi.fn(),
  idracSessionPanelProps: vi.fn(),
}));
vi.mock("../../src/contexts/useConnections", () => ({
  useConnections: () => ({
    state: { connections: mockState.connections },
    credentialVault: { scope: mockState.vaultScope },
    databaseAvailability: {
      status: "ready",
      databaseId: mockState.vaultScope?.databaseId ?? "fixture",
      generation: 1,
    },
  }),
}));

vi.mock("../../src/components/app/ToolPanel", () => ({
  ToolTabViewer: (props: any) => {
    mockState.toolTabViewerProps(props);
    return (
      <button type="button" onClick={() => props.onClose?.()}>
        Mock Tool Viewer
      </button>
    );
  },
}));

vi.mock("../../src/components/windows/WindowsToolPanel", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.windowsToolPanelProps(props);
    return <div data-testid="mock-windows-tool-panel">Windows Tool Panel</div>;
  },
}));

vi.mock("../../src/components/windows/WindowsToolPanel.helpers", () => ({
  __esModule: true,
  isWinmgmtProtocol: (protocol: string) => protocol.startsWith("winmgmt:"),
}));

vi.mock("../../src/components/integrations/IntegrationPanelHost", () => ({
  IntegrationPanelHost: (props: any) => {
    mockState.integrationPanelHostProps(props);
    return (
      <button type="button" onClick={() => props.onClose?.()}>
        Mock Integration Panel
      </button>
    );
  },
}));

vi.mock("../../src/components/ssh/WebTerminal", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.webTerminalProps(props);
    if (mockState.throwWebTerminal) {
      throw new Error("Mock terminal renderer crashed");
    }
    return (
      <div data-testid="mock-web-terminal">
        Web Terminal
        {props.session.status === "error" && (
          <section data-testid="ssh-connection-overview">
            SSH connection failed
          </section>
        )}
      </div>
    );
  },
}));

vi.mock("../../src/components/protocol/WebBrowser", () => ({
  WebBrowser: (props: any) => {
    mockState.webBrowserProps(props);
    return <div data-testid="mock-web-browser">Web Browser</div>;
  },
}));

vi.mock("../../src/components/protocol/RawSocketClient", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.rawSocketClientProps(props);
    return <div data-testid="mock-raw-socket-client">Raw Socket Client</div>;
  },
}));

vi.mock("../../src/components/protocol/RloginClient", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.rloginClientProps(props);
    return <div data-testid="mock-rlogin-client">RLogin Client</div>;
  },
}));

vi.mock("../../src/components/protocol/ArdClient", () => ({
  ArdClient: (props: any) => {
    mockState.ardClientProps(props);
    return <div data-testid="mock-ard-client">ARD Client</div>;
  },
}));

vi.mock("../../src/components/protocol/SerialClient", () => ({
  SerialClient: (props: any) => {
    mockState.serialClientProps(props);
    return <div data-testid="mock-serial-client">Serial Client</div>;
  },
}));

vi.mock("../../src/components/protocol/TelnetClient", () => ({
  TelnetClient: (props: any) => {
    mockState.telnetClientProps(props);
    return <div data-testid="mock-telnet-client">Telnet Client</div>;
  },
}));

vi.mock("../../src/components/protocol/VNCClient", () => ({
  VNCClient: (props: any) => {
    mockState.vncClientProps(props);
    return <div data-testid="mock-vnc-client">VNC Client</div>;
  },
}));

vi.mock("../../src/components/protocol/SFTPClient", () => ({
  SFTPClient: (props: any) => {
    mockState.sftpClientProps(props);
    return <div data-testid="mock-sftp-client">SFTP Client</div>;
  },
}));

vi.mock("../../src/components/protocol/FTPClient", () => ({
  FTPClient: (props: any) => {
    mockState.ftpClientProps(props);
    return <div data-testid="mock-ftp-client">FTP Client</div>;
  },
}));

vi.mock("../../src/components/protocol/ScpClient", () => ({
  ScpClient: (props: any) => {
    mockState.scpClientProps(props);
    return <div data-testid="mock-scp-client">SCP Client</div>;
  },
}));

vi.mock("../../src/components/protocol/RustDeskClient", () => ({
  RustDeskClient: (props: any) => {
    mockState.rustDeskClientProps(props);
    return <div data-testid="mock-rustdesk-client">RustDesk Client</div>;
  },
}));

vi.mock("../../src/components/protocol/MySQLClient", () => ({
  MySQLClient: (props: any) => {
    mockState.mySqlClientProps(props);
    return <div data-testid="mock-mysql-client">MySQL Client</div>;
  },
}));

vi.mock("../../src/components/protocol/PostgreSQLClient", () => ({
  PostgreSQLClient: (props: any) => {
    mockState.postgreSqlClientProps(props);
    return <div data-testid="mock-postgresql-client">PostgreSQL Client</div>;
  },
}));

vi.mock("../../src/components/protocol/MongoDBClient", () => ({
  MongoDBClient: (props: any) => {
    mockState.mongoDbClientProps(props);
    return <div data-testid="mock-mongodb-client">MongoDB Client</div>;
  },
}));

vi.mock("../../src/components/protocol/SpiceClient", () => ({
  SpiceClient: (props: any) => {
    mockState.spiceClientProps(props);
    return <div data-testid="mock-spice-client">SPICE native handoff</div>;
  },
}));

vi.mock("../../src/components/protocol/XdmcpClient", () => ({
  XdmcpClient: (props: any) => {
    mockState.xdmcpClientProps(props);
    return <div data-testid="mock-xdmcp-client">XDMCP native handoff</div>;
  },
}));

vi.mock("../../src/components/protocol/X2goNativeClient", () => ({
  X2goNativeClient: (props: any) => {
    mockState.x2goNativeClientProps(props);
    return <div data-testid="mock-x2go-client">X2Go native handoff</div>;
  },
}));

vi.mock("../../src/components/protocol/NxNativeClient", () => ({
  NxNativeClient: (props: any) => {
    mockState.nxNativeClientProps(props);
    return <div data-testid="mock-nx-client">NoMachine native handoff</div>;
  },
}));

vi.mock("../../src/components/protocol/SMBClient", () => ({
  SMBClient: (props: any) => {
    mockState.smbClientProps(props);
    return <div data-testid="mock-smb-client">SMB Client</div>;
  },
}));

vi.mock("../../src/components/idrac/IdracSessionPanel", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.idracSessionPanelProps(props);
    return (
      <button type="button" onClick={() => props.onClose?.()}>
        Mock iDRAC Session Panel
      </button>
    );
  },
}));

vi.mock("../../src/components/rdp/RDPClient", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.rdpClientProps(props);
    return <div data-testid="mock-rdp-client">RDP Client</div>;
  },
}));

vi.mock("../../src/components/protocol/AnyDeskClient", () => ({
  AnyDeskClient: (props: any) => {
    mockState.anyDeskClientProps(props);
    return <div data-testid="mock-anydesk-client">AnyDesk Client</div>;
  },
}));

vi.mock("../../src/components/rdp/RDPErrorScreen", () => ({
  __esModule: true,
  default: (props: any) => {
    mockState.rdpErrorScreenProps(props);
    return (
      <div data-testid="mock-rdp-error-screen">
        RDP Error: {props.errorMessage}
      </div>
    );
  },
}));

const createSession = (
  overrides: Partial<ConnectionSession> = {},
): ConnectionSession => ({
  id: "session-1",
  connectionId: "connection-1",
  name: "Session 1",
  status: "connected",
  startTime: new Date("2026-01-01T00:00:00.000Z"),
  protocol: "ssh",
  hostname: "example-host",
  ...overrides,
});

describe("SessionViewer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.throwWebTerminal = false;
    mockState.connections = [];
    mockState.vaultScope = null;
  });
  it("blocks an unwired vault protocol before mounting its client", () => {
    const session = createSession({
      protocol: "ftp",
      ownerDatabaseId: "vault-db",
    });
    mockState.connections = [
      {
        id: session.connectionId,
        name: "FTP",
        hostname: session.hostname,
        port: 21,
        protocol: "ftp",
        isGroup: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentialSource: {
          kind: "vault",
          credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      },
    ];
    mockState.vaultScope = { databaseId: "vault-db", generation: 1 };
    render(<SessionViewer session={session} />);
    expect(
      screen.getByText(
        /Database vault authentication is unavailable for this protocol/,
      ),
    ).toBeInTheDocument();
    expect(mockState.ftpClientProps).not.toHaveBeenCalled();
  });
  it("blocks a vault SSH client for a locked or different owning database", () => {
    const session = createSession({
      protocol: "ssh",
      ownerDatabaseId: "vault-db",
    });
    mockState.connections = [
      {
        id: session.connectionId,
        name: "SSH",
        hostname: session.hostname,
        port: 22,
        protocol: "ssh",
        isGroup: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentialSource: {
          kind: "vault",
          credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      },
    ];
    render(<SessionViewer session={session} />);
    expect(
      screen.getByText(/Open and unlock this session's owning/),
    ).toBeInTheDocument();
    expect(mockState.webTerminalProps).not.toHaveBeenCalled();
  });
  it("never mounts a DB B local connection for a DB A vault session with a colliding ID", () => {
    const session = createSession({
      protocol: "ssh",
      ownerDatabaseId: "database-a",
    });
    mockState.connections = [
      {
        id: session.connectionId,
        name: "Wrong database local SSH",
        hostname: session.hostname,
        protocol: "ssh",
        port: 22,
        isGroup: false,
        createdAt: "2026-09-10T00:00:00Z",
        updatedAt: "2026-09-10T00:00:00Z",
        credentialSource: { kind: "local" },
        username: "OTHER_DB_USER",
        password: "OTHER_DB_PASSWORD",
      },
    ];
    mockState.vaultScope = { databaseId: "database-b", generation: 1 };
    render(<SessionViewer session={session} />);
    expect(
      screen.getByText(/different database will not be substituted/),
    ).toBeInTheDocument();
    expect(mockState.webTerminalProps).not.toHaveBeenCalled();
  });

  it("routes tool protocol sessions and wires close callback", async () => {
    const onCloseSession = vi.fn();

    render(
      <SessionViewer
        session={createSession({ protocol: "tool:scriptManager" })}
        onCloseSession={onCloseSession}
      />,
    );

    const toolButton = await screen.findByRole("button", {
      name: /mock tool viewer/i,
    });
    fireEvent.click(toolButton);

    expect(onCloseSession).toHaveBeenCalledWith("session-1");
    expect(mockState.toolTabViewerProps).toHaveBeenCalled();
  });

  it.each(["tool:rdpInternals", "tool:recordingPlayer"])(
    "routes %s as a tool, never as another RDP client",
    async (protocol) => {
      const onActivateSession = vi.fn();
      const onCloseSession = vi.fn();
      const session = createSession({ protocol });
      render(
        <SessionViewer
          session={session}
          onCloseSession={onCloseSession}
          onActivateSession={onActivateSession}
        />,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /mock tool viewer/i }),
      );
      expect(onCloseSession).toHaveBeenCalledWith(session.id);
      expect(mockState.rdpClientProps).not.toHaveBeenCalled();
      expect(mockState.toolTabViewerProps).toHaveBeenCalledWith(
        expect.objectContaining({ session, onActivateSession }),
      );
    },
  );

  it("routes winmgmt sessions to the windows tool panel", async () => {
    render(
      <SessionViewer
        session={createSession({ protocol: "winmgmt:services" })}
      />,
    );

    expect(
      await screen.findByTestId("mock-windows-tool-panel"),
    ).toBeInTheDocument();
    expect(mockState.windowsToolPanelProps).toHaveBeenCalled();
  });

  it("routes integration protocol sessions to the integration panel host", async () => {
    const onCloseSession = vi.fn();
    const onIntegrationStateChange = vi.fn();

    render(
      <SessionViewer
        session={createSession({
          protocol: "integration:netbox",
          backendSessionId: "netbox-prod",
          integration: {
            descriptorKey: "netbox",
            descriptorLabel: "NetBox",
            category: "infra",
            instanceId: "netbox-prod",
            host: "netbox.internal",
            providerFields: {
              site: "prod",
            },
          },
        })}
        onCloseSession={onCloseSession}
        onIntegrationStateChange={onIntegrationStateChange}
      />,
    );

    const panelButton = await screen.findByRole("button", {
      name: /mock integration panel/i,
    });
    fireEvent.click(panelButton);

    expect(mockState.integrationPanelHostProps).toHaveBeenCalledWith(
      expect.objectContaining({
        descriptorKey: "netbox",
        protocol: "integration:netbox",
        instanceId: "netbox-prod",
        integrationSettings: expect.objectContaining({
          descriptorKey: "netbox",
          providerFields: { site: "prod" },
        }),
      }),
    );
    const hostProps =
      mockState.integrationPanelHostProps.mock.calls[
        mockState.integrationPanelHostProps.mock.calls.length - 1
      ][0];
    hostProps.onStateChange({
      status: "error",
      errorMessage: "provider failed",
    });
    expect(onIntegrationStateChange).toHaveBeenCalledWith("session-1", {
      status: "error",
      errorMessage: "provider failed",
    });
    expect(onCloseSession).toHaveBeenCalledWith("session-1");
  });

  it("routes iDRAC sessions through the saved-connection runtime and wires close", async () => {
    const onCloseSession = vi.fn();
    render(
      <SessionViewer
        session={createSession({ protocol: "idrac", status: "connecting" })}
        onCloseSession={onCloseSession}
      />,
    );

    const panel = await screen.findByRole("button", {
      name: /mock idrac session panel/i,
    });
    expect(mockState.idracSessionPanelProps).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          connectionId: "connection-1",
          protocol: "idrac",
        }),
      }),
    );

    fireEvent.click(panel);
    expect(onCloseSession).toHaveBeenCalledWith("session-1");
  });

  it("routes SSH connected sessions to the web terminal", async () => {
    render(
      <SessionViewer
        session={createSession({ protocol: "ssh", status: "connected" })}
      />,
    );

    expect(await screen.findByTestId("mock-web-terminal")).toBeInTheDocument();
    expect(mockState.webTerminalProps).toHaveBeenCalled();
  });

  it("mounts the SSH terminal for a restored tab that carries a live backend session", async () => {
    // The shape restoreSession produces after a webview reload: the terminal
    // hook must mount to reattach to the backend session and replay it.
    render(
      <SessionViewer
        session={createSession({
          protocol: "ssh",
          status: "connecting",
          backendSessionId: "backend-live-1",
        })}
      />,
    );

    expect(await screen.findByTestId("mock-web-terminal")).toBeInTheDocument();
    expect(mockState.webTerminalProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          backendSessionId: "backend-live-1",
        }),
      }),
    );
    expect(screen.queryByText("Session ended")).not.toBeInTheDocument();
  });

  it("does not mount the SSH terminal for a disconnected session", () => {
    // Pins why a restored tab must not start as "disconnected".
    render(
      <SessionViewer
        session={createSession({
          protocol: "ssh",
          status: "disconnected",
          backendSessionId: "backend-live-1",
        })}
      />,
    );

    expect(screen.queryByTestId("mock-web-terminal")).not.toBeInTheDocument();
    expect(screen.getByText("Session ended")).toBeInTheDocument();
  });

  it("retains the same SSH terminal when the session transitions to its rich error overview", async () => {
    const connectedSession = createSession({
      protocol: "ssh",
      status: "connected",
    });
    const { rerender } = render(<SessionViewer session={connectedSession} />);
    const mountedTerminal = await screen.findByTestId("mock-web-terminal");

    rerender(
      <SessionViewer
        session={{
          ...connectedSession,
          status: "error",
          errorMessage: "SSH transport was interrupted",
        }}
      />,
    );

    expect(screen.getByTestId("mock-web-terminal")).toBe(mountedTerminal);
    expect(screen.getByTestId("ssh-connection-overview")).toBeInTheDocument();
    expect(screen.getByText("SSH connection failed")).toBeInTheDocument();
    expect(screen.queryByText("Connection Failed")).not.toBeInTheDocument();
    expect(mockState.webTerminalProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          id: connectedSession.id,
          status: "error",
        }),
      }),
    );
  });

  it("routes RDP connected and RDP error sessions to their dedicated views", async () => {
    const { rerender } = render(
      <SessionViewer
        session={createSession({ protocol: "rdp", status: "connected" })}
      />,
    );

    expect(await screen.findByTestId("mock-rdp-client")).toBeInTheDocument();

    rerender(
      <SessionViewer
        session={createSession({
          protocol: "rdp",
          status: "error",
          errorMessage: "RDP handshake failed",
        })}
      />,
    );

    expect(
      await screen.findByTestId("mock-rdp-error-screen"),
    ).toBeInTheDocument();
    expect(screen.getByText(/rdp handshake failed/i)).toBeInTheDocument();
  });

  it.each(["http", "https"] as const)(
    "retains the same %s browser through failure and retry instead of hiding its diagnostics",
    async (protocol) => {
      const session = createSession({ protocol, status: "connecting" });
      const onOpenSettings = vi.fn();
      const { rerender } = render(
        <SessionViewer session={session} onOpenSettings={onOpenSettings} />,
      );
      const mountedBrowser = await screen.findByTestId("mock-web-browser");
      for (const status of ["error", "connecting", "connected"] as const) {
        rerender(
          <SessionViewer
            session={{ ...session, status }}
            onOpenSettings={onOpenSettings}
          />,
        );
        expect(screen.getByTestId("mock-web-browser")).toBe(mountedBrowser);
        expect(screen.queryByText("Connection Failed")).not.toBeInTheDocument();
        expect(mockState.webBrowserProps).toHaveBeenLastCalledWith(
          expect.objectContaining({
            session: expect.objectContaining({ id: session.id, status }),
            onOpenSettings,
          }),
        );
      }
      rerender(
        <SessionViewer session={{ ...session, status: "disconnected" }} />,
      );
      expect(screen.queryByTestId("mock-web-browser")).not.toBeInTheDocument();
    },
  );

  it.each(["connecting", "connected", "reconnecting", "error"] as const)(
    "routes RDP %s close requests through the manager using the tab id",
    async (status) => {
      const onCloseSession = vi.fn();
      const session = createSession({
        protocol: "rdp",
        status,
        backendSessionId: "native-rdp-actor",
        errorMessage: "RDP worker is still closing",
      });
      render(
        <SessionViewer session={session} onCloseSession={onCloseSession} />,
      );
      await screen.findByTestId(
        status === "error" ? "mock-rdp-error-screen" : "mock-rdp-client",
      );
      const propsMock =
        status === "error"
          ? mockState.rdpErrorScreenProps
          : mockState.rdpClientProps;

      expect(onCloseSession).not.toHaveBeenCalled();
      propsMock.mock.lastCall![0].onClose();

      expect(onCloseSession).toHaveBeenCalledExactlyOnceWith(session.id);
    },
  );

  it.each(["connected", "error"] as const)(
    "omits the RDP %s close action when the viewer has no close handler",
    async (status) => {
      render(
        <SessionViewer
          session={createSession({
            protocol: "rdp",
            status,
            errorMessage: "RDP worker is still closing",
          })}
        />,
      );
      await screen.findByTestId(
        status === "error" ? "mock-rdp-error-screen" : "mock-rdp-client",
      );
      const propsMock =
        status === "error"
          ? mockState.rdpErrorScreenProps
          : mockState.rdpClientProps;

      expect(propsMock.mock.lastCall![0].onClose).toBeUndefined();
    },
  );

  it("mounts runtime-owned non-RDP connecting sessions so clients report real status", () => {
    render(
      <SessionViewer
        session={createSession({ protocol: "ssh", status: "connecting" })}
      />,
    );

    expect(screen.getByTestId("mock-web-terminal")).toBeInTheDocument();
    expect(mockState.webTerminalProps).toHaveBeenCalled();
  });

  it.each([
    ["raw", "mock-raw-socket-client"],
    ["rlogin", "mock-rlogin-client"],
  ])(
    "routes %s reconnecting sessions to the real protocol client",
    async (protocol, testId) => {
      render(
        <SessionViewer
          session={createSession({ protocol, status: "reconnecting" })}
        />,
      );

      expect(await screen.findByTestId(testId)).toBeInTheDocument();
      expect(screen.queryByTestId("mock-web-terminal")).not.toBeInTheDocument();
    },
  );

  it.each([
    ["ard", "mock-ard-client"],
    ["serial", "mock-serial-client"],
    ["telnet", "mock-telnet-client"],
    ["vnc", "mock-vnc-client"],
    ["ftp", "mock-ftp-client"],
    ["sftp", "mock-sftp-client"],
    ["scp", "mock-scp-client"],
    ["rustdesk", "mock-rustdesk-client"],
    ["mysql", "mock-mysql-client"],
    ["postgresql", "mock-postgresql-client"],
    ["mongodb", "mock-mongodb-client"],
    ["spice", "mock-spice-client"],
    ["xdmcp", "mock-xdmcp-client"],
    ["x2go", "mock-x2go-client"],
    ["nx", "mock-nx-client"],
    ["smb", "mock-smb-client"],
  ])(
    "mounts the %s protocol client while the real connection is pending",
    async (protocol, testId) => {
      const { rerender } = render(
        <SessionViewer
          session={createSession({ protocol, status: "connecting" })}
        />,
      );

      expect(await screen.findByTestId(testId)).toBeInTheDocument();

      rerender(
        <SessionViewer
          session={createSession({ protocol, status: "reconnecting" })}
        />,
      );
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
      expect(screen.queryByText(/^Connected$/)).not.toBeInTheDocument();
    },
  );

  it("does not claim that an unknown unrouted protocol is connected", () => {
    render(
      <SessionViewer
        session={createSession({
          protocol: "unregistered-test-protocol",
          status: "connected",
        })}
      />,
    );

    expect(screen.getByText("Connection Failed")).toBeInTheDocument();
    expect(
      screen.getByText(
        /UNREGISTERED-TEST-PROTOCOL has no registered frontend session runtime/i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Connected$/)).not.toBeInTheDocument();
  });

  it("renders generic error view for non-SSH protocol errors", () => {
    render(
      <SessionViewer
        session={createSession({
          protocol: "telnet",
          status: "error",
          errorMessage: "Network path unreachable",
        })}
      />,
    );

    expect(screen.getByText("Connection Failed")).toBeInTheDocument();
    expect(screen.getByText("TELNET to example-host")).toBeInTheDocument();
    expect(screen.getByText("Network path unreachable")).toBeInTheDocument();
  });

  it("shows feature boundary fallback when a child view crashes", async () => {
    mockState.throwWebTerminal = true;
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    render(
      <SessionViewer
        session={createSession({ protocol: "ssh", status: "connected" })}
      />,
    );

    expect(await screen.findByText("SSH panel failed")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /retry panel/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/mock terminal renderer crashed/i),
    ).toBeInTheDocument();

    consoleErrorSpy.mockRestore();
  });
});
