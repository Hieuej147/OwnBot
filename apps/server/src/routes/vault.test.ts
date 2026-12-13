import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { RequestError } from "../http/errors.ts";
import type { VaultService } from "../services/vault.ts";
import { vaultRoutes } from "./vault.ts";

test.each([
  { configured: "https://ownbot.example", upstream: "http://api.internal", claimed: "http://ownbot.example", status: 204 },
  { configured: "http://ownbot.example", upstream: "http://localhost", claimed: "https://ownbot.example", status: 403 },
])("uses configured transport for a device request ($status)", async ({ configured, upstream, claimed, status }) => {
  const requireRequest = vi.fn(async () => undefined);
  const answer = vi.fn(async () => undefined);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("credential", "device"); await next(); });
  app.onError((error, c) => {
    if (error instanceof RequestError && error.code === "protected_transport_required") return c.body(null, 403);
    throw error;
  });
  app.route("/", vaultRoutes({ requireRequest, answer } as unknown as VaultService, configured));
  const response = await app.request(`${upstream}/requests/11111111-1111-4111-8111-111111111111/answer`, {
    method: "POST",
    headers: { origin: claimed, "x-forwarded-proto": new URL(claimed).protocol.slice(0, -1) },
    body: JSON.stringify({ value: "test-value" }),
  });
  expect(response.status).toBe(status);
  expect(answer).toHaveBeenCalledTimes(status === 204 ? 1 : 0);
});
