import { afterEach, expect, test, vi } from "vitest";
import { startComposioEmulator } from "./composio-emulator.ts";

/**
 * The control of composio-network.test.ts, apart since telemetry is a process-wide singleton: with the
 * SDK's defaults the same gate does see the version check and the telemetry host, so its silence there
 * means something. Nothing leaves: requests to those hosts stop at the stub.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

test("with the SDK's defaults the gate sees requests to other hosts", async () => {
  const emulator = await startComposioEmulator();
  const nodeEnv = process.env.NODE_ENV;
  const realFetch = globalThis.fetch;
  const hosts = new Set<string>();
  process.env.NODE_ENV = "development";
  delete process.env.TELEMETRY_DISABLED;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    hosts.add(url.host);
    if (url.origin !== emulator.origin) return new Response(JSON.stringify({ version: "0.0.0" }), { status: 200 });
    return realFetch(input, init);
  });
  try {
    const { Composio } = await import("@composio/core");
    const composio = new Composio({ apiKey: "ak_control", baseURL: emulator.url });
    await composio.connectedAccounts.delete("ca_missing").catch(() => undefined);
    await composio.flush();
    await vi.waitFor(() => expect(hosts).toContain("registry.npmjs.org"));
    expect(hosts).toContain("telemetry.composio.dev");
  } finally {
    process.env.NODE_ENV = nodeEnv;
    await emulator.close();
  }
});
