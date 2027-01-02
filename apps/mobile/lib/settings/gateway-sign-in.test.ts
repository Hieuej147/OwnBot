import { generateKeyPairSync } from "node:crypto";
import { GatewaySignInAnswerSchema, type GatewaySignInFlow } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { answerGatewaySignIn, pollGatewaySignIn, startGatewaySignIn } from "./api";

const signal = new AbortController().signal;
const spki = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
const flow: GatewaySignInFlow = {
  id: "11111111-1111-4111-8111-111111111111", expiresAt: 100_000, state: "connecting", pollAfterMs: 2000,
  nonce: "a1".repeat(32), challenge: { kind: "api_key", publicKey: spki },
};

test("sign-in goes to the member's own gateway routes and sends only a sealed answer", async () => {
  const sent: { path: string; init?: RequestInit }[] = [];
  const request = async (path: string, init?: RequestInit) => {
    sent.push({ path, init });
    return Response.json({ id: flow.id, expiresAt: flow.expiresAt, state: "ready" });
  };
  await startGatewaySignIn(request, "openrouter");
  await answerGatewaySignIn(request, "openrouter", flow, "sk-or-sample");
  expect(sent.map(({ path, init }) => [init?.method, path])).toEqual([
    ["POST", "/api/me/providers/openrouter/gateway/login"],
    ["POST", `/api/me/providers/openrouter/gateway/login/${flow.id}/answer`],
  ]);
  const body = String(sent[1]!.init?.body);
  expect(body).not.toContain("sk-or-sample");
  expect(GatewaySignInAnswerSchema.safeParse(JSON.parse(body)).success).toBe(true);
});

test("a gateway outage keeps the flow and checks again until it expires", async () => {
  const outage = async () => new Response("", { status: 503 });
  await expect(pollGatewaySignIn(outage, "codex", flow, signal, () => 1000)).resolves.toEqual({ ...flow, pollAfterMs: 2000 });
  // Too close to expiry, or a refusal, ends the check.
  await expect(pollGatewaySignIn(outage, "codex", flow, signal, () => 99_000)).rejects.toThrow();
  await expect(pollGatewaySignIn(async () => new Response("", { status: 404 }), "codex", flow, signal, () => 1000)).rejects.toThrow();
  await expect(pollGatewaySignIn(async () => { throw new TypeError("Network request failed"); }, "codex", flow, signal, () => 1000))
    .resolves.toMatchObject({ pollAfterMs: 2000 });
});
