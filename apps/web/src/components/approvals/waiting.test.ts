import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { expect, test, vi } from "vitest";
import type { ApprovalInboxItem, UserRole } from "@ownbot/contracts";
import { button, click, mount, submit, type } from "../bots/connectors/test-dom";
import WaitingForYou from "./waiting";

const mocks = vi.hoisted(() => ({
  items: [] as ApprovalInboxItem[], takeovers: [] as { botId: string; takeoverId: string }[],
  proposals: [] as { id: string; botId: string; threadId: string; preview: string }[], complete: vi.fn(),
  role: "owner" as UserRole, pollTakeovers: vi.fn(), save: vi.fn(), answer: vi.fn(),
}));
vi.mock("../../lib/auth/queries", () => ({ useMe: () => ({ data: { role: mocks.role } }) }));
vi.mock("../../lib/governance/queries", () => ({
  useApprovalInbox: () => ({ inbox: { data: mocks.items }, answer: { mutate: mocks.answer, mutateAsync: mocks.answer }, allowTool: mocks.save }),
}));
vi.mock("../../lib/panel/computer-queries", () => ({
  usePendingTakeovers: (enabled: boolean) => {
    mocks.pollTakeovers(enabled);
    return { data: { items: mocks.takeovers } };
  },
}));
vi.mock("../../lib/notifications/use-notifications", () => ({
  useRoutineCompletions: () => ({ pending: { data: mocks.proposals }, confirm: { mutate: mocks.complete } }),
}));

test("the global inbox asks the person to confirm a completion proposal from another thread", async () => {
  mocks.items = [];
  mocks.proposals = [{ id: "notice", botId: "bot", threadId: "other-thread", preview: "The report is ready." }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    expect(mounted.container.textContent).toContain("The report is ready.");
    expect(mounted.container.querySelector("a")?.getAttribute("href")).toContain("other-thread");
    await click(button(mounted.container, "Confirm completion"));
    expect(mocks.complete).toHaveBeenCalledExactlyOnceWith("notice");
  } finally {
    mocks.proposals = [];
    mounted.unmount();
  }
});

test.each([
  ["run_command", "approval_required", undefined, "Always allow"],
  ["fetch_url", "approval_required", '{"url":"https://example.com/page"}', "Always allow example.com"],
  ["fetch_url", "approval_required", '{"url":"invalid"}', undefined],
  ["run_agent_tool", "approval_required", undefined, undefined],
  ["web_search", "approval_required", undefined, "Always allow"],
  ["run_command", "hand_off", undefined, undefined],
] as const)("the inbox offers a persistent rule for %s (%s) only when eligible", async (toolName, kind, args, label) => {
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.answer.mockReset().mockResolvedValue(undefined);
  mocks.items = [{ interruptId: "interrupt", botId: "bot", threadId: "thread", toolName, kind, arguments: args,
    message: "Approve?", live: true, answerInChat: false, createdAt: new Date(0).toISOString(), expiresAt: new Date(0).toISOString() }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    if (!label) {
      expect(mounted.container.textContent).not.toContain("Always allow");
      return;
    }
    await click(button(mounted.container, label));
    expect(mocks.save).toHaveBeenCalledWith({ botId: "bot", tool: toolName,
      ...(toolName === "fetch_url" || toolName === "web_search" ? { interruptId: "interrupt" } : {}) });
    expect(mocks.answer).toHaveBeenCalledWith({ interruptId: "interrupt", approved: true });
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.answer.mock.invocationCallOrder[0]!);
  } finally {
    mounted.unmount();
  }
});

test("the inbox shows the named provider tool and saves the exact qualifier before approval", async () => {
  const providerTool = { provider: "opencode", providerTool: "webfetch" } as const;
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.answer.mockReset().mockResolvedValue(undefined);
  mocks.items = [{
    interruptId: "interrupt", botId: "bot", threadId: "thread", toolName: "run_agent_tool",
    kind: "approval_required", ...providerTool, message: "Approve?", answerInChat: false,
    createdAt: new Date(0).toISOString(), expiresAt: new Date(0).toISOString(),
  }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    expect(mounted.container.textContent).toContain("OpenCode · webfetch");
    expect(mounted.container.textContent).not.toContain("run_agent_tool");
    await click(button(mounted.container, "Always allow"));
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith({ botId: "bot", tool: "run_agent_tool", interruptId: "interrupt", providerTool });
    expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({ interruptId: "interrupt", approved: true });
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.answer.mock.invocationCallOrder[0]!);
  } finally {
    mocks.items = [];
    mounted.unmount();
  }
});

test("the global inbox opens the computer panel for a pending takeover", async () => {
  mocks.pollTakeovers.mockClear();
  mocks.items = [];
  mocks.takeovers = [{ botId: "requesting-bot", takeoverId: "takeover" }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    expect(mocks.pollTakeovers).toHaveBeenCalledWith(true);
    expect(mounted.container.textContent).toContain("Bot asks you to take over its computer.");
    expect(mounted.container.querySelector("a")?.getAttribute("href")).toBe("/b/requesting-bot?panel=computer");
  } finally {
    mocks.takeovers = [];
    mounted.unmount();
  }
});

test.each([undefined, "thread"])("shows all command arguments and only offers Open chat outside the thread (%s)", async (liveThreadId) => {
  mocks.items = [{
    interruptId: "interrupt", botId: "bot", threadId: "thread", toolName: "run_command", kind: "approval_required",
    arguments: '{"command":"uptime","description":"Check uptime","timeout":10,"background":false}',
    message: "Approve?", live: true, answerInChat: false, createdAt: new Date(0).toISOString(), expiresAt: new Date(0).toISOString(),
  }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, {
    botName: () => "Bot", ...(liveThreadId ? { liveThreadId } : {}),
  })));
  try {
    const { container } = mounted;
    expect.soft(container.textContent).toContain("Run command");
    expect.soft(container.querySelector("pre code")?.textContent).toBe("uptime");
    expect.soft([...container.querySelectorAll("p")].some((p) => p.textContent === "Check uptime")).toBe(true);
    expect.soft(container.textContent).toContain("run_command");
    expect.soft(container.textContent).toMatch(/"timeout":\s*10/);
    expect.soft(container.textContent).toMatch(/"background":\s*false/);
    expect.soft([...container.querySelectorAll("a")].some((link) => link.textContent === "Open chat")).toBe(!liveThreadId);
  } finally {
    mounted.unmount();
  }
});

test("a member's inbox shows takeovers for the computers in their own workspace", async () => {
  mocks.pollTakeovers.mockClear();
  mocks.role = "member";
  mocks.items = [];
  mocks.takeovers = [{ botId: "requesting-bot", takeoverId: "takeover" }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    expect(mocks.pollTakeovers).toHaveBeenLastCalledWith(true);
    expect(mounted.container.textContent).toContain("Bot asks you to take over its computer.");
  } finally {
    mocks.role = "owner";
    mocks.takeovers = [];
    mounted.unmount();
  }
});

test("the inbox steps through questions, masks private text and supports skipping", async () => {
  mocks.answer.mockReset();
  mocks.items = [{
    interruptId: "interrupt", botId: "bot", threadId: "thread", toolName: "ask_user", kind: "question",
    message: "Which colour?", live: true, answerInChat: false, createdAt: new Date(0).toISOString(), expiresAt: new Date(0).toISOString(),
    question: [
      { id: "q1", header: "Colour", question: "Which colour?", detail: "Choose a shade", options: [{ label: "Blue" }] },
      { id: "q2", question: "What is your one-time code?", isSecret: true },
    ],
  }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    const card = mounted.container.querySelector<HTMLElement>('section[aria-label="Question from Bot"]')!;
    expect(card.textContent).toContain("Choose a shade");
    expect(button(card, "Next").disabled).toBe(true);
    expect(card.querySelector('[aria-label="Question 1 of 2"]')).not.toBeNull();
    await click(button(card, "Blue"));
    expect(card.querySelector('[aria-label="Question 2 of 2"]')).not.toBeNull();
    expect(button(card, "Submit answers").disabled).toBe(true);
    const input = card.querySelector<HTMLInputElement>('input[type="password"]')!;
    await type(input, "123456");
    expect(button(card, "Submit answers").disabled).toBe(false);
    await submit(card);
    await click(button(card, "Skip question"));
    await click(button(card, "Skip all questions"));
    expect(mocks.answer.mock.calls).toEqual([
      [{ interruptId: "interrupt", questionAnswer: { answers: [{ questionId: "q1", answer: "Blue" }, { questionId: "q2", answer: "123456" }] } }],
      [{ interruptId: "interrupt", questionAnswer: { answers: [{ questionId: "q1", answer: "Blue" }, { questionId: "q2", answer: null }] } }],
      [{ interruptId: "interrupt", questionAnswer: { skipped: true } }],
    ]);
  } finally {
    mounted.unmount();
  }
});

test("the inbox asks again for a danger action and sends the select value", async () => {
  mocks.answer.mockReset();
  mocks.items = [{
    interruptId: "confirm", botId: "bot", threadId: "thread", toolName: "ask_ui", kind: "question",
    live: true, answerInChat: false, message: "Remove drafts?", createdAt: new Date(0).toISOString(), expiresAt: new Date(0).toISOString(),
    confirmBlock: {
      type: "confirm", title: "Remove drafts?", preview: "Old drafts will be deleted.",
      fields: [{ label: "Folder", select: "folder", options: ["Personal", "Shared"] }],
      actions: [{ id: "remove", label: "Remove", style: "danger" }],
    },
  }];
  const mounted = await mount(createElement(MemoryRouter, null, createElement(WaitingForYou, { botName: () => "Bot" })));
  try {
    const card = mounted.container.querySelector<HTMLElement>('section[aria-label="Remove drafts?"]')!;
    expect(card.textContent).toContain("Old drafts will be deleted.");
    await type(card.querySelector("select")!, "Shared");
    await click(button(card, "Remove"));
    expect(mocks.answer).not.toHaveBeenCalled();
    await click(button(card, "Confirm"));
    expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({ interruptId: "confirm", questionAnswer: { actionId: "remove", values: { folder: "Shared" } } });
  } finally {
    mounted.unmount();
  }
});
