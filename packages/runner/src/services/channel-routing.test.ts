import { EventType, type TextMessageContentEvent } from "@ag-ui/core";
import { applyChannelRouting, ensureChannelExecutionThread, loadChannelRouting, type ChannelRoutingInput, type Db } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import type { AgentRuntime } from "../executor/agent-runtime.ts";
import { routeChannelSend } from "./channel-routing.ts";

vi.mock("@ownbot/db", async (load) => ({ ...await load<typeof import("@ownbot/db")>(),
  applyChannelRouting: vi.fn(), ensureChannelExecutionThread: vi.fn(), loadChannelRouting: vi.fn(),
  getAccessibleBot: vi.fn(async () => ({ runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example", remoteSurfaceEpoch: 0 })),
  getChannelForUser: vi.fn(async () => ({ leadBotId: "lead", members: [{ botId: "lead" }] })),
  hasActorAccess: vi.fn(async () => true), isCurrentBackgroundJob: vi.fn(async () => true),
}));

test("uses the configured remote lead for a brief with no host tools", async () => {
  const input: ChannelRoutingInput = {
    sendId: "send", rootInitiator: "person", channel: { id: "group", name: "Group", instructions: "" },
    lead: { botId: "lead", name: "Lead", modelId: null, provider: null, runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example", remoteSurfaceEpoch: 0 },
    members: [{ botId: "expert", name: "Expert", description: "Reports" }],
    request: { id: "request", text: "Check the report" }, recent: [], openTasks: [],
  };
  vi.mocked(loadChannelRouting).mockResolvedValue(input);
  vi.mocked(ensureChannelExecutionThread).mockResolvedValue({ id: "thread" } as never);
  const run = vi.fn<AgentRuntime["run"]>(async (request, push) => {
    expect(request.remoteTools).toBeUndefined();
    expect(request.messages.find(({ role }) => role === "user")?.text).toContain("Check the report");
    const reply: TextMessageContentEvent = { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "reply", delta: '{"route":"members","botIds":["expert"]}' };
    await push(reply);
    await push({ type: EventType.RUN_FINISHED });
  });
  const db = {} as Db;
  const receipt = { userId: "owner", key: "route", revision: 1 };
  await routeChannelSend({ db, remoteRuntime: () => ({ run }) }, { userId: "owner", sendId: input.sendId }, receipt);
  expect(run).toHaveBeenCalledOnce();
  expect(applyChannelRouting).toHaveBeenCalledWith(db, { userId: "owner", sendId: input.sendId }, receipt, { botIds: ["expert"] });
});
