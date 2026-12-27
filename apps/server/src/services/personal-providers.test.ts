import { expect, test, vi } from "vitest";
import { PersonalProviderAnswerSchema } from "@ownbot/contracts";
import { createPersonalGatewaySignIn, matchesPersonalProviderNonce } from "./personal-providers.ts";

test("a personal login answer needs the current unused nonce", () => {
  const nonce = "a".repeat(64);
  expect(matchesPersonalProviderNonce({ answeredAt: null }, nonce, nonce)).toBe(true);
  expect(matchesPersonalProviderNonce({ answeredAt: null }, nonce, "b".repeat(64))).toBe(false);
  expect(matchesPersonalProviderNonce({ answeredAt: new Date(0) }, nonce, nonce)).toBe(false);
  expect(PersonalProviderAnswerSchema.safeParse({ nonce, code: "answer\rnext command" }).success).toBe(false);
});

test("a Claude answer nonce is bound to the actor session and flow before forwarding", async () => {
  const id = crypto.randomUUID();
  const actor = { userId: crypto.randomUUID(), credentialId: "fixture-session", checkCredential: async () => true };
  const signal = new AbortController().signal;
  const send = vi.fn<typeof import("@ownbot/runner/executor/model-gateway.ts").sendGatewaySignIn>()
    .mockResolvedValueOnce(Response.json({
      id, expiresAt: Date.now() + 60_000, state: "connecting", challenge: { kind: "claude_setup_token", publicKey: "Zml4dHVyZQ==" },
    }))
    .mockResolvedValueOnce(Response.json({ error: "not_found" }, { status: 404 }));
  const bindingKey = "fixture-gateway-relay-key".repeat(2);
  const gateway = createPersonalGatewaySignIn(send, bindingKey);
  const second = createPersonalGatewaySignIn(send, bindingKey);
  const flow = await gateway.start(actor, "claude", signal);
  expect(flow.nonce).toMatch(/^[a-f0-9]{64}$/);
  const answer = { nonce: flow.nonce!, wrappedKey: "Zml4dHVyZQ==", iv: "Zml4dHVyZQ==", ciphertext: "Zml4dHVyZQ==" };
  for (const [requester, flowId] of [[{ ...actor, credentialId: "other-session" }, id], [actor, crypto.randomUUID()]] as const) {
    await expect(second.flow(requester, "claude", flowId, answer, signal)).rejects.toMatchObject({ code: "not_found" });
  }
  expect(send).toHaveBeenCalledOnce();
  await expect(second.flow(actor, "claude", id, answer, signal)).rejects.toMatchObject({ code: "not_found" });
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "answer", flowId: id, answer, session: send.mock.calls[0]![0].session,
  }), signal);
});
