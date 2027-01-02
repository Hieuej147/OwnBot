import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { ProviderIdSchema } from "@ownbot/contracts";
import type { Actor } from "../auth/app-auth.ts";
import { mapHttpError } from "../http/errors.ts";
import { providerSettingsRoutes } from "./provider-settings.ts";
import { createProviderSettings } from "../services/provider-settings.ts";

test("provider settings allow host managers to send a login code", async () => {
  const owner: Actor = { id: crypto.randomUUID(), name: null, email: "owner@example.test", role: "owner" };
  let actor: Actor = { ...owner, email: "other@example.test", role: "member" };
  const command = vi.fn(async () => ({
    id: ProviderIdSchema.enum.claude, status: "connecting" as const, acceptsKey: true,
    version: "2.1.263", versions: ["2.1.263"],
  }));
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("hostOwnerId", owner.id);
    await next();
  });
  let gatewayManaged = false;
  const models = vi.fn(async () => ({ models: [] }));
  const configureUpdates = vi.fn(async (value: { checkForCliUpdates: boolean }) => value);
  const save = vi.fn(async () => {});
  app.route("/api/provider-settings", providerSettingsRoutes({
    command, models, ownerCredentialManaged: () => gatewayManaged, configureUpdates, list: async () => ({ providers: [] }),
  }, { list: async () => ({ claude: "ownbot_only" }), save }));
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (mapped?.kind !== "json") throw error;
    return c.json(mapped.body, mapped.status);
  });
  const post = () => app.request("/api/provider-settings/claude", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "answer", code: "temporary-provider-code" }),
  });
  expect((await post()).status).toBe(403);
  expect((await app.request("/api/provider-settings/claude/models")).status).toBe(403);
  expect(models).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  const preferences = () => app.request("/api/provider-settings/preferences", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: '{"checkForCliUpdates":false}',
  });
  const nativeTools = (id = "claude", mode = "native_on") => app.request(`/api/provider-settings/${id}/native-tools`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ nativeTools: mode }),
  });
  expect((await preferences()).status).toBe(403);
  expect((await nativeTools()).status).toBe(403);
  actor = { ...owner, role: "admin" };
  expect(await (await app.request("/api/provider-settings")).json()).toEqual({ providers: [] });
  expect((await nativeTools()).status).toBe(403);
  expect(save).not.toHaveBeenCalled();
  expect((await app.request("/api/provider-settings/claude/models")).status).toBe(200);
  models.mockClear();
  expect((await post()).status).toBe(200);
  command.mockClear();
  gatewayManaged = true;
  expect((await post()).status).toBe(403);
  expect((await preferences()).status).toBe(403);
  expect(configureUpdates).not.toHaveBeenCalled();
  const runtimeActions = [
    { action: "check" }, { action: "refresh_models" }, { action: "install", version: "2.1.263" }, { action: "update", version: "2.1.264" },
    { action: "rollback", version: "2.1.262" }, { action: "skip", version: "2.1.264" },
  ];
  const runtimeAction = (body: object) => app.request("/api/provider-settings/claude", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  for (const action of runtimeActions) expect((await runtimeAction(action)).status).toBe(403);
  expect(command).not.toHaveBeenCalled();
  actor = owner;
  expect(await (await app.request("/api/provider-settings")).json()).toEqual({ providers: [], nativeTools: { claude: "ownbot_only" } });
  expect((await nativeTools("unknown")).status).toBe(404);
  expect((await nativeTools("claude", "unexpected")).status).toBe(400);
  expect(await (await nativeTools()).json()).toEqual({ nativeTools: "native_on" });
  expect(save).toHaveBeenCalledExactlyOnceWith("claude", "native_on");
  expect(await (await preferences()).json()).toEqual({ checkForCliUpdates: false });
  for (const action of runtimeActions) expect((await runtimeAction(action)).status).toBe(200);
  expect(command.mock.calls).toEqual(runtimeActions.map((action) => ["claude", action, owner.id]));
  command.mockClear();
  const accepted = await post();
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get("cache-control")).toBe("no-store");
  expect(await accepted.text()).not.toContain("temporary-provider-code");
  expect(command).toHaveBeenCalledExactlyOnceWith("claude", { action: "answer", code: "temporary-provider-code" }, owner.id);
  expect((await app.request("/api/provider-settings/unknown/models")).status).toBe(404);
  expect((await app.request("/api/provider-settings/claude/models")).status).toBe(200);
  expect(models).toHaveBeenCalledExactlyOnceWith("claude", owner.id);
});

test("the provider settings service accepts only the shared model catalog schema", async () => {
  const catalog = { models: [{ id: "tested", name: "Test model", efforts: ["medium"], defaultEffort: "medium" }] };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(catalog))
    .mockResolvedValueOnce(Response.json({ models: [{ ...catalog.models[0], token: "ignored" }] }));
  const service = createProviderSettings({ url: "http://localhost:9000", token: "supervisor", fetch });
  expect(await service.models("codex")).toEqual(catalog);
  expect(fetch).toHaveBeenCalledWith(new URL("http://localhost:9000/providers/codex/models"), expect.objectContaining({
    method: "GET", headers: { Authorization: "Bearer supervisor" },
  }));
  await expect(service.models("codex")).rejects.toMatchObject({ code: "provider_unavailable" });
});
