import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import expoConfig from "../../app.config";
import { createHostRequest, foregroundRequest, hostOrigin, type HostRequest } from "./host";

const origin = "https://ownbot.example:8443";
const key = `obd_${"b".repeat(43)}`;

describe("the host boundary", () => {
  test("only allows HTTPS and the development HTTP addresses", () => {
    expect(hostOrigin(" HTTPS://OwnBot.Example:8443/ ", false)).toBe(origin);
    for (const value of ["http://localhost:3000", "http://127.0.0.1", "http://[::1]", "http://10.0.2.2:3000"]) {
      expect(hostOrigin(value, true)).toBe(value);
      expect(() => hostOrigin(value, false)).toThrow();
    }
    for (const value of ["http://localhost.example", "https://user@ownbot.example", "https://host.example/thread", "https://host.example?", "file:///local"]) {
      expect(() => hostOrigin(value, true)).toThrow();
    }
  });

  test("never calls a foreign origin and refuses redirects even if a transport returns one", async () => {
    const transport = vi.fn<HostRequest>(async () => Response.json({}));
    const request = createHostRequest(origin, key, transport);
    const requests = ["https://foreign.example/api/events", "//foreign.example/api/events", "\\\\foreign.example/api/events",
      "https://ownbot.example/api/events", "/api/../../unscoped", "/api/events#fragment"];
    for (const path of requests) await expect(request(path)).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();

    transport.mockResolvedValueOnce(Response.redirect("https://foreign.example/collect"));
    await expect(request("/api/events", { credentials: "include", redirect: "follow", headers: { Cookie: "session=sample" } })).rejects.toThrow(/redirect/);
    expect(transport).toHaveBeenCalledExactlyOnceWith(`${origin}/api/events`, expect.objectContaining({ redirect: "error", credentials: "omit" }));
    const [url, init] = transport.mock.calls[0]!;
    expect(url).not.toContain(key);
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${key}`);
    expect(headers.has("cookie")).toBe(false);
  });

  test("shares foreground cancellation with every request and blocks new work after backgrounding", async () => {
    const scope = new AbortController();
    const run = new AbortController();
    const transport = vi.fn<HostRequest>(async () => Response.json({}));
    const request = foregroundRequest(createHostRequest(origin, key, transport), scope.signal);
    await request("/api/events");
    await request("/api/agents/example/runs", { signal: run.signal });
    scope.abort();
    expect(transport.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([true, true]);
    await expect(request("/api/events")).rejects.toMatchObject({ name: "AbortError" });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  test("keeps direct network APIs and cloud clients out of application sources", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const paths = ["index.ts", ...["app", "components", "lib"].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((name) => /(?<!\.test)\.tsx?$/.test(name)).map((name) => `${dir}/${name}`),
    )];
    for (const path of paths) {
      const source = readFileSync(join(root, path), "utf8");
      expect(source, path).not.toMatch(/\b(?:fetch|expoFetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(|["'](?:assistant-cloud|expo-updates)["']|\bcloud\s*:/);
      if (path !== "lib/api/transport.ts") expect(source, path).not.toContain('"expo/fetch"');
      if (!["components/session/session-screen.tsx", "components/content/primitives.tsx"].includes(path)) expect(source, path).not.toMatch(/\bopenURL\s*\(/);
    }
    expect(readFileSync(join(root, "components/session/session-screen.tsx"), "utf8")).toContain('Linking.openURL(`${origin}/settings/devices`)');
    expect(readFileSync(join(root, "components/content/primitives.tsx"), "utf8")).toContain("RichUiLinkUrlSchema.safeParse(url).success) void Linking.openURL(url)");
    for (const user of ["lib/session/session-root.tsx", "lib/notifications/android-task.ts"]) {
      expect(readFileSync(join(root, user), "utf8"), user).toContain("hostTransport");
    }
    expect(expoConfig.updates).toEqual({ enabled: false, checkAutomatically: "NEVER" });
  });
});
