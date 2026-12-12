import { afterEach, describe, expect, test, vi } from "vitest";
import { auditMcpConnectionTest, getMcpConnectionTestServer, getMcpCredentialStatus, type Db } from "@ownbot/db";
import { createMcpServerService } from "./mcp-servers.ts";

vi.mock("@ownbot/db", () => ({
  auditMcpConnectionTest: vi.fn(async () => undefined), getMcpConnectionTestServer: vi.fn(), getMcpCredentialStatus: vi.fn(),
}));

const USER = "11111111-1111-4111-8111-111111111111";
const SERVER = "22222222-2222-4222-8222-222222222222";

const connect = vi.fn(async () => true);
const service = (testConnection: Parameters<typeof createMcpServerService>[0]["testConnection"]) =>
  createMcpServerService({ db: {} as Db, settings: { origins: new Set(), privateOrigins: new Set() }, testConnection, memberCredentials: { connect } });
const configured = {
  id: SERVER, slug: "docs", transport: "streamable_http" as const, endpoint: "https://docs.example.com/mcp",
  revision: 1, allowedTools: null, secret: null,
};

afterEach(() => {
  vi.clearAllMocks();
});

test("a credential for a stale server revision never reaches the store", async () => {
  vi.mocked(getMcpCredentialStatus).mockResolvedValue({
    serverId: SERVER, serverRevision: 2, name: "Docs", enabled: true, connected: false, configuredCredentialAvailable: false,
  });
  const mcp = service(vi.fn());
  await expect(mcp.connectCredential(USER, SERVER, { value: "test-token", serverRevision: 1 })).rejects.toMatchObject({ code: "not_found" });
  expect(connect).not.toHaveBeenCalled();
});

test("testing a server without a usable credential does not contact the endpoint", async () => {
  vi.mocked(getMcpConnectionTestServer).mockResolvedValue({ configured: undefined });
  const testConnection = vi.fn();
  const result = await service(testConnection).test(USER, SERVER, new AbortController().signal);
  expect(result).toEqual({ failure: "secret_unavailable", tools: [], dropped: [] });
  expect(testConnection).not.toHaveBeenCalled();
});

describe("Test connection's audit when the test itself throws", () => {
  test("a failure no fixed code covers is recorded as error, and still reaches the caller", async () => {
    vi.mocked(getMcpConnectionTestServer).mockResolvedValue({ configured });
    const failing = service(async () => {
      throw new Error("unexpected");
    });

    await expect(failing.test(USER, SERVER, new AbortController().signal)).rejects.toThrow("unexpected");

    expect(auditMcpConnectionTest).toHaveBeenCalledExactlyOnceWith({}, { userId: USER, serverId: SERVER, secretUsed: false, outcome: "error" });
  });

  test("a secret sent before the failure stays on the record", async () => {
    vi.mocked(getMcpConnectionTestServer).mockResolvedValue({ configured });
    const failing = service(async ({ onSecretSent }) => {
      onSecretSent();
      throw new Error("unexpected");
    });

    await expect(failing.test(USER, SERVER, new AbortController().signal)).rejects.toThrow("unexpected");

    expect(auditMcpConnectionTest).toHaveBeenCalledExactlyOnceWith({}, { userId: USER, serverId: SERVER, secretUsed: true, outcome: "error" });
  });
});
