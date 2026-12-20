import { describe, expect, it } from "vitest";
import {
  MAX_SESSION_VPN_LEASE_BINDINGS,
  type ConnectionSession,
} from "../../src/types/connection/connection";
import {
  parsePersistedConnectionSession,
  serializePersistedConnectionSession,
} from "../../src/utils/session/sessionPersistence";

const makeSession = (): ConnectionSession => ({
  id: "session-1",
  connectionId: "connection-1",
  name: "Persistent SSH",
  protocol: "ssh",
  hostname: "host.example",
  status: "connected",
  startTime: new Date("2026-07-19T08:00:00.000Z"),
  lastActivity: new Date("2026-07-19T09:00:00.000Z"),
  backendSessionId: "backend-1",
  shellId: "shell-1",
  vpnLeaseOwnerId: "owner-1",
  vpnLeaseOwnerIds: ["owner-1"],
  vpnLeaseBindings: [
    {
      ownerId: "owner-1",
      backendSessionId: "backend-1",
      protocol: "ssh",
      status: "active",
    },
  ],
  lifecycleRevision: 7,
  lifecycleActorGeneration: 3,
  lifecycleWriterId: "detached-session-1",
});

it("keeps valid tab colors on restore and ignores an invalid cosmetic value", () => {
  const saved = serializePersistedConnectionSession({
    ...makeSession(),
    tabColor: "#06B6D4",
  });
  expect(parsePersistedConnectionSession(saved)).toMatchObject({
    valid: true,
    session: { tabColor: "#06b6d4" },
  });
  const invalidColor = parsePersistedConnectionSession({
    ...saved,
    tabColor: "url(example)",
  });
  expect(invalidColor.valid).toBe(true);
  if (invalidColor.valid) expect(invalidColor.session.tabColor).toBeUndefined();
});

it("preserves the database owner and rejects malformed owners on restore", () => {
  const saved = serializePersistedConnectionSession({
    ...makeSession(),
    ownerDatabaseId: "database-1",
  });
  expect(parsePersistedConnectionSession(saved)).toMatchObject({
    valid: true,
    session: { ownerDatabaseId: "database-1" },
  });
  expect(
    parsePersistedConnectionSession({ ...saved, ownerDatabaseId: 42 }).valid,
  ).toBe(false);
});

const makeIntegrationSession = (): ConnectionSession => ({
  id: "integration-session-1",
  connectionId: "integration-connection-1",
  name: "Grafana",
  protocol: "integration:grafana",
  hostname: "grafana.example",
  status: "disconnected",
  startTime: new Date("2026-07-19T08:00:00.000Z"),
  integration: {
    descriptorKey: "grafana",
    descriptorLabel: "Grafana",
    category: "Monitoring",
    instanceId: "grafana-instance-1",
    instanceName: "Production",
    credentialRefId: "vault-primary",
    credentialRefIds: {
      apiKey: "vault-api-key",
      password: "vault-password",
    },
    host: "grafana.example",
    baseUrl: "https://grafana.example",
    username: "operator",
    tlsVerify: true,
    timeout: 30,
    providerFields: {
      organizationId: 42,
      useServiceAccount: true,
    },
    authToken: "do-not-persist-auth-token",
    apiKey: "do-not-persist-api-key",
    password: "do-not-persist-password",
    providerSecrets: {
      clientSecret: "do-not-persist-client-secret",
    },
  },
});

describe("session reload persistence", () => {
  it("does not persist integration metadata or vault references", () => {
    const serialized = serializePersistedConnectionSession(
      makeIntegrationSession(),
    );
    const json = JSON.stringify(serialized);
    const parsed = parsePersistedConnectionSession(JSON.parse(json));

    expect(json).not.toContain("do-not-persist");
    expect(json).not.toContain("grafana-instance-1");
    expect(json).not.toContain("vault-primary");
    expect(json).not.toContain("organizationId");
    expect(serialized).not.toHaveProperty("integration");
    expect(parsed.valid).toBe(true);
    if (!parsed.valid) {
      throw new Error(parsed.reason);
    }
    expect(parsed.session.status).toBe("disconnected");
    expect(parsed.session).not.toHaveProperty("integration");
  });

  it("strips nested provider-field secrets while preserving legitimate Exchange metadata", () => {
    const exchange: ConnectionSession = {
      ...makeIntegrationSession(),
      protocol: "integration:exchange",
      integration: {
        descriptorKey: "exchange",
        instanceId: "exchange-instance",
        credentialRefIds: {
          clientSecret: "vault-client-secret",
          password: "vault-password",
        },
        providerFields: {
          environment: "hybrid",
          tenantId: "tenant-1",
          clientId: "client-1",
          onlineUsername: "admin@example.test",
          organization: "example.test",
          server: "exchange.example.test",
          onPremUsername: "EXAMPLE\\admin",
          port: "443",
          useSsl: true,
          authMethod: "oauth",
          skipCertCheck: false,
          timeoutSecs: "30",
          Password: "nested-password",
          client_secret: "nested-client-secret",
          "api-key": "nested-api-key",
          authToken: "nested-auth-token",
        },
      },
    };

    const serialized = serializePersistedConnectionSession(exchange);
    const json = JSON.stringify(serialized);

    expect(json).not.toContain("nested-");
    expect(json).not.toContain("providerFields");
    expect(json).not.toContain("tenant-1");
    expect(json).not.toContain("client-1");
    expect(json).not.toContain("exchange.example.test");
    expect(serialized).not.toHaveProperty("integration");
  });

  it("drops injected legacy and live integration settings", () => {
    const serialized = serializePersistedConnectionSession(
      makeIntegrationSession(),
    );

    const parsed = parsePersistedConnectionSession({
      ...serialized,
      integration: {
        descriptorKey: "netbox",
        providerFields: {
          apiKey: "legacy-secret",
        },
      },
    });
    expect(parsed.valid).toBe(true);
    if (!parsed.valid) {
      throw new Error(parsed.reason);
    }
    expect(parsed.session).not.toHaveProperty("integration");
    expect(JSON.stringify(parsed.session)).not.toContain("legacy-secret");

    const mismatched = serializePersistedConnectionSession({
      ...makeIntegrationSession(),
      integration: {
        ...makeIntegrationSession().integration!,
        descriptorKey: "netbox",
      },
    });
    expect(mismatched).not.toHaveProperty("integration");
    expect(JSON.stringify(mismatched)).not.toContain("netbox");
  });

  it("round-trips exact VPN ownership and lifecycle revision", () => {
    const serialized = serializePersistedConnectionSession(makeSession());
    const parsed = parsePersistedConnectionSession(
      JSON.parse(JSON.stringify(serialized)),
    );

    expect(parsed).toEqual({
      valid: true,
      session: expect.objectContaining({
        backendSessionId: "backend-1",
        shellId: "shell-1",
        vpnLeaseOwnerId: "owner-1",
        vpnLeaseOwnerIds: ["owner-1"],
        vpnLeaseBindings: [
          {
            ownerId: "owner-1",
            backendSessionId: "backend-1",
            protocol: "ssh",
            status: "active",
          },
        ],
        lifecycleRevision: 7,
        lifecycleActorGeneration: 3,
        lifecycleWriterId: "detached-session-1",
      }),
    });
  });

  it("round-trips quarantined exact cleanup proof and incomplete sentinel", () => {
    const session: ConnectionSession = {
      ...makeSession(),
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
        proofIncomplete: true,
      },
    };

    const serialized = serializePersistedConnectionSession(session);
    const parsed = parsePersistedConnectionSession(
      JSON.parse(JSON.stringify(serialized)),
    );

    expect(parsed).toEqual({
      valid: true,
      session: expect.objectContaining({
        vpnLeaseCleanupQuarantine: session.vpnLeaseCleanupQuarantine,
      }),
    });
  });

  it("canonicalizes adverse quarantine ordering to max status and release dominance", () => {
    const base = serializePersistedConnectionSession(makeSession());
    const exact = {
      ownerId: "owner-quarantined",
      backendSessionId: "backend-quarantined",
      protocol: "ssh" as const,
    };
    const ranked = parsePersistedConnectionSession({
      ...base,
      vpnLeaseCleanupQuarantine: {
        proofs: [
          { kind: "binding", ...exact, status: "cleanup-pending" },
          { kind: "binding", ...exact, status: "backend-closed" },
        ],
        proofIncomplete: false,
      },
    });
    expect(ranked).toEqual({
      valid: true,
      session: expect.objectContaining({
        vpnLeaseCleanupQuarantine: {
          proofs: [{ kind: "binding", ...exact, status: "backend-closed" }],
          proofIncomplete: false,
        },
      }),
    });

    const released = parsePersistedConnectionSession({
      ...base,
      vpnLeaseCleanupQuarantine: {
        proofs: [
          { kind: "binding", ...exact, status: "backend-closed" },
          { kind: "release-tombstone", ...exact },
          { kind: "binding", ...exact, status: "cleanup-pending" },
        ],
        proofIncomplete: false,
      },
    });
    expect(released).toEqual({
      valid: true,
      session: expect.objectContaining({
        vpnLeaseCleanupQuarantine: {
          proofs: [{ kind: "release-tombstone", ...exact }],
          proofIncomplete: false,
        },
      }),
    });
  });

  it("rejects malformed exact bindings", () => {
    const parsed = parsePersistedConnectionSession({
      ...serializePersistedConnectionSession(makeSession()),
      vpnLeaseBindings: [
        {
          ownerId: "owner-1",
          backendSessionId: "",
          protocol: "ssh",
          status: "active",
        },
      ],
    });

    expect(parsed).toEqual(
      expect.objectContaining({ valid: false, reason: expect.any(String) }),
    );
  });

  it("rejects ownership beyond the bounded safety limit", () => {
    const parsed = parsePersistedConnectionSession({
      ...serializePersistedConnectionSession(makeSession()),
      vpnLeaseOwnerIds: Array.from(
        { length: MAX_SESSION_VPN_LEASE_BINDINGS + 1 },
        (_, index) => `owner-${index}`,
      ),
    });

    expect(parsed).toEqual(
      expect.objectContaining({ valid: false, reason: expect.any(String) }),
    );
  });

  it("rejects ambiguous legacy multi-owner data without exact bindings", () => {
    const legacy = serializePersistedConnectionSession(makeSession());
    delete legacy.vpnLeaseBindings;
    legacy.vpnLeaseOwnerId = "owner-1";
    legacy.vpnLeaseOwnerIds = ["owner-1", "owner-2"];

    const parsed = parsePersistedConnectionSession(legacy);

    expect(parsed).toEqual({
      valid: false,
      reason: expect.stringMatching(/ambiguous/i),
    });
  });

  it("rejects an owner that is not represented by an exact binding", () => {
    const persisted = serializePersistedConnectionSession(makeSession());
    persisted.vpnLeaseOwnerIds = ["owner-1", "owner-unbound"];

    const parsed = parsePersistedConnectionSession(persisted);

    expect(parsed).toEqual({
      valid: false,
      reason: expect.stringMatching(/without an exact backend binding/i),
    });
  });

  it("rejects a single legacy owner when no backend exists for migration", () => {
    const legacy = serializePersistedConnectionSession(makeSession());
    delete legacy.backendSessionId;
    delete legacy.shellId;
    delete legacy.vpnLeaseBindings;

    const parsed = parsePersistedConnectionSession(legacy);

    expect(parsed).toEqual({
      valid: false,
      reason: expect.stringMatching(/no exact backend session/i),
    });
  });

  it("rejects a shell handle without an exact backend session", () => {
    const persisted = serializePersistedConnectionSession(makeSession());
    delete persisted.backendSessionId;

    const parsed = parsePersistedConnectionSession(persisted);

    expect(parsed).toEqual({
      valid: false,
      reason: expect.stringMatching(/shell id has no exact backend/i),
    });
  });

  it("migrates one legacy backend-owner pair into an exact binding", () => {
    const legacy = serializePersistedConnectionSession(makeSession());
    delete legacy.vpnLeaseBindings;

    const parsed = parsePersistedConnectionSession(legacy);

    expect(parsed).toEqual({
      valid: true,
      session: expect.objectContaining({
        vpnLeaseBindings: [
          {
            ownerId: "owner-1",
            backendSessionId: "backend-1",
            protocol: "ssh",
            status: "active",
          },
        ],
      }),
    });
  });

  it("rejects incomplete lifecycle provenance", () => {
    const persisted = serializePersistedConnectionSession(makeSession());
    delete persisted.lifecycleWriterId;

    expect(parsePersistedConnectionSession(persisted)).toEqual({
      valid: false,
      reason: expect.stringMatching(/provenance is incomplete/i),
    });
  });

  it("rejects an exact binding contradicted by a release tombstone", () => {
    const persisted = serializePersistedConnectionSession(makeSession());
    persisted.vpnLeaseReleaseTombstones = [
      {
        ownerId: "owner-1",
        backendSessionId: "backend-1",
        protocol: "ssh",
      },
    ];

    expect(parsePersistedConnectionSession(persisted)).toEqual({
      valid: false,
      reason: expect.stringMatching(/contradicts an exact release tombstone/i),
    });
  });

  it("rejects a release tombstone for another protocol", () => {
    const persisted = serializePersistedConnectionSession(makeSession());
    persisted.vpnLeaseReleaseTombstones = [
      {
        ownerId: "released-rdp-owner",
        backendSessionId: "released-rdp-backend",
        protocol: "rdp",
      },
    ];

    expect(parsePersistedConnectionSession(persisted)).toEqual({
      valid: false,
      reason: expect.stringMatching(/tombstone protocol/i),
    });
  });
});
