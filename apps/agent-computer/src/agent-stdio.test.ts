import { createHmac } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { authorityPayload, type SandboxAuthority } from "../../../packages/contracts/src/sandbox.ts";
import { agentAuthorityDeadline } from "./agent-stdio.ts";
import { createAuthorityCheck } from "./authority.ts";

const token = "a".repeat(64);
const sign = (authority: SandboxAuthority) => createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");

afterEach(() => vi.useRealTimers());

function start() {
  vi.useFakeTimers();
  const initial = {
    userId: crypto.randomUUID(), botId: crypto.randomUUID(), runId: crypto.randomUUID(),
    generation: 1, fence: 2, operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 1_000,
  };
  const checkAuthority = createAuthorityCheck({ token, botId: initial.botId, generation: initial.generation });
  expect(checkAuthority(initial, sign(initial))).toBe(true);
  const expire = vi.fn();
  const onAuthorized = vi.fn();
  const deadline = agentAuthorityDeadline(initial, { checkAuthority, onAuthorized }, expire);
  const next = (change?: Partial<SandboxAuthority>) => ({
    ...initial, operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 1_000, ...change,
  });
  return { initial, next, deadline, expire, onAuthorized };
}

test("a signed renewal extends the deadline and expiry is final", async () => {
  const { deadline, next, expire, onAuthorized } = start();
  await vi.advanceTimersByTimeAsync(500);
  const renewal = next();
  expect(deadline.renew(renewal, sign(renewal))).toBe(true);
  expect(onAuthorized).toHaveBeenCalledWith(renewal);
  await vi.advanceTimersByTimeAsync(999);
  expect(expire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(expire).toHaveBeenCalledOnce();
  const afterExpiry = next();
  expect(deadline.renew(afterExpiry, sign(afterExpiry))).toBe(false);
  expect(onAuthorized).toHaveBeenCalledOnce();
  deadline.close();
});

test("foreign or invalid renewals leave the old deadline in effect", async () => {
  const { deadline, initial, next, expire, onAuthorized } = start();
  await vi.advanceTimersByTimeAsync(500);
  expect(deadline.renew(next(), "b".repeat(64))).toBe(false);
  for (const change of [
    { runId: crypto.randomUUID() }, { userId: crypto.randomUUID() }, { botId: crypto.randomUUID() },
    { generation: 2 }, { fence: 1 }, { fence: 3 }, { expiresAt: initial.expiresAt - 1 },
  ]) {
    const renewal = next(change);
    expect(deadline.renew(renewal, sign(renewal))).toBe(false);
  }
  expect(onAuthorized).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(499);
  expect(expire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(expire).toHaveBeenCalledOnce();
  deadline.close();
});
