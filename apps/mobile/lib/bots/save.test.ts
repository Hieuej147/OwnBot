import { expect, test, vi } from "vitest";
import type { HostRequest } from "../api/host";
import { botForm } from "./form";
import { saveWithStoredKey } from "./save";

const SECRET = "00000000-0000-4000-8000-000000000002";
const secret = { secret: { id: SECRET, name: "Remote agent Ledger abc123", configured: true, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" } };

function host() {
  const calls: Array<{ method: string; path: string }> = [];
  const request = vi.fn<HostRequest>(async (path, init) => {
    const method = init?.method ?? "GET";
    calls.push({ method, path });
    return method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(secret);
  });
  return { request, calls };
}

const blank = botForm();
const agent = { ...blank, kind: "agui_remote" as const, name: "Ledger", endpointUrl: "https://agent.example/" };

test("a failed save deletes the key it just stored, so a retry stores one key", async () => {
  const { request, calls } = host();
  const persist = vi.fn(async () => { throw new Error("The host is busy."); });
  await expect(saveWithStoredKey(request, blank, agent, "Bearer typed_key_0123456789", "abc123", persist)).rejects.toThrow("The host is busy.");
  expect(persist).toHaveBeenCalledWith(expect.objectContaining({ secretId: SECRET }));
  expect(calls).toEqual([{ method: "POST", path: "/api/secrets" }, { method: "DELETE", path: `/api/secrets/${SECRET}` }]);
});

test("a failed save keeps a saved key it gave a new value", async () => {
  const { request, calls } = host();
  const saved = { ...agent, secretId: SECRET };
  await expect(saveWithStoredKey(request, saved, saved, "Bearer new_key_0123456789", "abc123", async () => { throw new Error("no"); })).rejects.toThrow("no");
  expect(calls).toEqual([{ method: "PUT", path: `/api/secrets/${SECRET}` }]);
});

test("a saved bot returns the form with its stored key", async () => {
  const { request } = host();
  const result = await saveWithStoredKey(request, blank, agent, "Bearer typed_key_0123456789", "abc123", async (ready) => ready.name);
  expect(result).toEqual({ ready: expect.objectContaining({ secretId: SECRET }), result: "Ledger" });
});
