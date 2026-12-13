import { expect, test } from "vitest";
import { readConnections } from "./api";

const signal = new AbortController().signal;
const missing = () => new Response("404 Not Found", { status: 404 });

test("a host without a connector reads as disabled, not as a failure", async () => {
  const asked: string[] = [];
  const state = await readConnections(async (path) => {
    asked.push(path);
    return path === "/api/config" ? Response.json({ enabled: false }) : missing();
  }, signal);
  expect(state).toEqual({ config: { enabled: false }, connections: [], connectors: [], catalog: [] });
  expect(asked).toEqual(["/api/config"]);
});

test("an enabled host still reports a failed list and tolerates a missing catalog", async () => {
  const host = (list: () => Response) => async (path: string) =>
    path === "/api/config" ? Response.json({ enabled: true }) : path === "/api/connections" ? list() : missing();
  await expect(readConnections(host(missing), signal)).rejects.toThrow();
  await expect(readConnections(host(() => Response.json({ connections: [], connectors: [] })), signal))
    .resolves.toMatchObject({ config: { enabled: true }, catalog: [] });
});
