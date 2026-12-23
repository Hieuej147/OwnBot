import type { ExecutionIntent } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { userComputerForRun, type UserComputerGateway } from "./user-computer-gateway.ts";

const scope = { userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID() };
const computerId = crypto.randomUUID();
const signal = new AbortController().signal;
const intent: ExecutionIntent = {
  version: 1, initiator: "person", continuesRoutine: false, admitted: true, userMessages: [],
  resume: null, resumed: [], remote: [],
  bot: { id: scope.botId, instructions: "", modelId: null, runtimeKind: "cli",
    runtimeEndpointUrl: null, thinkingLevel: null, reasoningDisplay: "off" },
};

test("remote, routine and task runs cannot call the gateway", async () => {
  const gateway: UserComputerGateway = {
    connected: vi.fn(async () => true),
    request: vi.fn(async function* () { yield { type: "ping", ok: true, at: 1 } as const; }),
  };
  for (const input of [
    { ...intent, bot: { ...intent.bot, runtimeKind: "agui_remote" as const } },
    { ...intent, initiator: "routine" as const }, { ...intent, continuesRoutine: true },
    { ...intent, backgroundWork: true as const }, { ...intent, initiator: "bot" as const },
  ]) {
    const computer = userComputerForRun(gateway, scope, input);
    await expect(computer.connected(computerId, signal)).rejects.toMatchObject({ code: "denied" });
    await expect(computer.request(computerId, { type: "command.run", command: "printf sample" }, signal).next()).rejects.toMatchObject({ code: "denied" });
  }
  expect(gateway.connected).not.toHaveBeenCalled();
  expect(gateway.request).not.toHaveBeenCalled();
});

test("an offline computer returns a clear error without retry", async () => {
  const request = vi.fn(async function* () { yield { type: "error", code: "offline" } as const; });
  const computer = userComputerForRun({ connected: async () => false, request }, scope, intent);
  await expect(computer.connected(computerId, signal)).resolves.toBe(false);
  await expect(computer.request(computerId, { type: "ping" }, signal).next()).rejects.toMatchObject({
    code: "offline", message: "Your computer is offline. Open OwnBot Desktop and check that sharing is on.",
  });
  expect(request).toHaveBeenCalledOnce();
});
