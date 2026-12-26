import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import { PROVIDER_ACTIVITY_TOOL, RUN_AGENT_TOOL } from "@ownbot/contracts";
import { button, click, mount, settled, type Mounted } from "../bots/connectors/test-dom";

globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(0), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const mocks = vi.hoisted(() => ({ interrupts: [] as unknown[], submit: vi.fn(), save: vi.fn(), nested: false, content: [] as unknown[] }));

vi.mock("@assistant-ui/react", () => ({
  useAuiState: (selector: (state: unknown) => unknown) => selector({
    thread: { isRunning: false }, threadListItem: { remoteId: "thread" },
    message: { id: "nested", role: "assistant", createdAt: new Date(0), status: { type: "running" },
      content: mocks.nested ? [{ type: "text", text: "Nested work" }] : mocks.content },
  }),
  TextMessagePartProvider: ({ text }: { text: string }) => <span>{text}</span>,
  useAui: () => ({ threads: () => ({ reload: vi.fn() }) }),
  MessagePartPrimitive: { Messages: ({ children }: { children: (value: unknown) => React.ReactNode }) => mocks.nested ? children({ message: { metadata: { custom: { agui: { name: "Researcher" } } }, status: { type: "running" } } }) : null },
  MessagePrimitive: { PartByIndex: () => <div data-slot="trace">Nested work</div> },
}));
vi.mock("@assistant-ui/react-ag-ui", () => ({ useAgUiInterrupts: () => mocks.interrupts, useAgUiSubmitInterruptResponses: () => mocks.submit }));
vi.mock("../../lib/chat/chat-bot", () => ({ useChatBotId: () => "bot" }));
vi.mock("./markdown-text", () => ({ default: () => null }));
vi.mock("../../api/policy-rules", () => ({ allowToolForBot: mocks.save }));

import { toolCards } from "./tool-card";
import { PlanPart } from "./plan-card";

const Card = toolCards.Fallback;
const part = (overrides: Partial<ToolCallMessagePartProps> = {}): ToolCallMessagePartProps => ({
  toolName: "example", toolCallId: "call", args: { query: "hello" }, argsText: '{"query":"hello"}',
  status: { type: "running" }, respondToApproval: vi.fn().mockResolvedValue(undefined), ...overrides,
} as ToolCallMessagePartProps);

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; mocks.interrupts = []; mocks.nested = false; mocks.content = []; vi.clearAllMocks(); });

describe("ToolCard Trace", () => {
  it("hides a provider activity card that was superseded by a permission", async () => {
    const Activity = toolCards.by_name[PROVIDER_ACTIVITY_TOOL];
    mounted = await mount(<Activity {...part({ toolName: PROVIDER_ACTIVITY_TOOL, result: "", artifact: { error: "provider_permission_requested" } })} />);
    expect(mounted.container.querySelector('[data-tool]')).toBeNull();
  });
  it("hides a Claude TodoWrite step, which the plan card shows", async () => {
    const Activity = toolCards.by_name[PROVIDER_ACTIVITY_TOOL];
    mounted = await mount(<Activity {...part({ toolName: PROVIDER_ACTIVITY_TOOL, args: { tool: "TodoWrite", input: { todos: [] } }, result: "" })} />);
    expect(mounted.container.querySelector("[data-tool]")).toBeNull();
  });
  it("shows a plan with its progress, and nothing for a malformed plan", async () => {
    mounted = await mount(<PlanPart running data={{ steps: [{ title: "Gom số liệu", status: "completed" }, { title: "Bỏ qua", status: "cancelled" }, { title: "Viết", status: "in_progress" }] }} />);
    expect(mounted.container.querySelector("[data-plan-progress]")?.textContent).toBe("1 of 2 done");
    expect([...mounted.container.querySelectorAll("[data-plan-step]")].map((step) => step.getAttribute("data-plan-step"))).toEqual(["completed", "cancelled", "in_progress"]);
    await mounted.rerender(<PlanPart running={false} data={{ steps: [{ title: "x", status: "blocked" }] }} />);
    expect(mounted.container.querySelector("[data-plan]")).toBeNull();
  });
  it("renders running, error and completed states", async () => {
    mounted = await mount(<Card {...part()} />);
    expect(mounted.container.querySelector('[data-tool="example"]')?.getAttribute("data-state")).toBe("running");
    expect(mounted.container.querySelector('[data-slot="trace-line"]')?.getAttribute("data-status")).toBe("running");
    await mounted.rerender(<Card {...part({ result: "bad", isError: true })} />);
    expect(mounted.container.querySelector('[data-status="error"]')).not.toBeNull();
    await mounted.rerender(<Card {...part({ result: "ok" })} />);
    expect(mounted.container.querySelector('[data-tool="example"]')?.getAttribute("data-state")).toBe("done");
  });

  it("shows input and untrusted result as text", async () => {
    mounted = await mount(<Card {...part({ result: '<img src=x onerror="alert(1)">' })} />);
    const trigger = button(mounted.container, "example");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await click(trigger);
    expect(mounted.container.textContent).toContain('{"query":"hello"}');
    expect(mounted.container.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(mounted.container.querySelector("img")).toBeNull();
  });

  it("shows the app controls read on the person's computer as plain text", async () => {
    const Tree = toolCards.by_name.my_computer_ui_tree;
    const name = "<img src=x>";
    const result = { nodes: [{ element: "a".repeat(32), role: "button", name, depth: 0,
      value: "Sample value", bounds: null, states: [], actions: ["click"] }] };
    mounted = await mount(<Tree {...part({ toolName: "my_computer_ui_tree", args: {}, argsText: "{}", result })} />);
    const card = mounted.container.querySelector('[data-tool="my_computer_ui_tree"]')!;
    expect(card.textContent).toContain("Read 1 app control");
    await click(button(mounted.container, "Read app controls"));
    expect(card.querySelector("li")?.textContent).toBe(`${name} (button)`);
    expect(card.querySelector("img")).toBeNull();
    expect(card.textContent).not.toContain("Sample value");
  });

  it("keeps visual validation details inside the failed step", async () => {
    const result = { code: "invalid_arguments", retriesLeft: 2, issues: [{ message: "Use a documented template." }] };
    mounted = await mount(<Card {...part({ toolName: "ui_show", result: JSON.stringify(result), artifact: { error: result.code }, isError: true })} />);
    const step = mounted.container.querySelector('[data-tool="ui_show"]')!;
    expect(step.querySelector('[data-slot="trace-title"]')?.textContent).toBe("Show visual");
    expect([...step.children].some((child) => child.tagName === "P")).toBe(false);
    const trigger = button(mounted.container, "Show visual");
    await click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(step.textContent).toContain("Use a documented template.");
  });

  it("only links safe search results", async () => {
    const Search = toolCards.by_name.web_search;
    mounted = await mount(<Search {...part({ toolName: "web_search", result: { results: [
      { title: "Safe", url: "https://example.com/path", snippet: "Found" },
      { title: "Script", url: "javascript:alert(1)", snippet: "Bad" },
      { title: "Credentials", url: "https://user:pass@example.com/", snippet: "Bad" },
    ] } })} />);
    await click(button(mounted.container, 'Searching the web for "hello"…'));
    const links = mounted.container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[0]?.textContent).toBe("Safe");
  });

  it("shows the search answer and its source links", async () => {
    const args = { id: "web_search", arguments: { query: "hello" } };
    const result = JSON.stringify({
      answer: "A <strong>plain-text</strong> answer.",
      sources: [{ title: "Source", url: "https://example.com/source" }, { title: "Invalid", url: "javascript:alert(1)" }],
    });
    mounted = await mount(<Card {...part({ toolName: "tool_call", args, argsText: JSON.stringify(args), result })} />);
    await click(button(mounted.container, 'Searching the web for "hello"…'));
    expect(mounted.container.textContent).toContain("A <strong>plain-text</strong> answer.");
    const links = mounted.container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/source");
  });

  it("keeps nested subagent work inside a Trace", async () => {
    mocks.nested = true;
    mounted = await mount(<Card {...part({ messages: [{}] } as unknown as Partial<ToolCallMessagePartProps>)} />);
    await click(button(mounted.container, "example"));
    const subagent = mounted.container.querySelector('[data-subagent="Researcher"]');
    expect(subagent?.querySelector('[data-slot="trace"]')?.textContent).toContain("Nested work");
  });

  it("answers approval and rejection and saves always allow", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    mocks.save.mockResolvedValue(undefined);
    const waiting = part({ approval: { id: "approval", prompt: "Allow?" }, respondToApproval: respond } as Partial<ToolCallMessagePartProps>);
    mounted = await mount(<Card {...waiting} />);
    const trigger = button(mounted.container, "example");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await click(button(mounted.container, "Approve"));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await click(trigger);
    await click(button(mounted.container, "Reject"));
    await click(trigger);
    await click(button(mounted.container, "Always allow"));
    expect(respond.mock.calls).toEqual([[{ approved: true }], [{ approved: false }], [{ approved: true }]]);
    expect(mocks.save).toHaveBeenCalledOnce();
  });
  it("shows the destination next to the approval actions", async () => {
    mounted = await mount(<Card {...part({
      toolName: "fetch_url", argsText: '{"url":"https://docs.example.test/guide"}',
      approval: { id: "approval", prompt: "Allow?" },
    } as Partial<ToolCallMessagePartProps>)} />);
    expect(mounted.container.querySelector("dl")?.textContent).toContain("https://docs.example.test");
    expect(button(mounted.container, "Approve")).toBeTruthy();
  });

  it("saves always allow for an MCP tool with its interrupt, so the server can check the exact tool", async () => {
    mocks.save.mockResolvedValue(undefined);
    const waiting = part({ toolName: "mcp__echo__echo", approval: { id: "approval", prompt: "Allow?" }, respondToApproval: vi.fn().mockResolvedValue(undefined) } as Partial<ToolCallMessagePartProps>);
    mounted = await mount(<Card {...waiting} />);
    await click(button(mounted.container, "Always allow"));
    expect(mocks.save.mock.calls[0]?.slice(1)).toEqual(["mcp__echo__echo", "approval", undefined]);
  });

  it("labels a named provider approval and saves the exact native tool", async () => {
    const providerTool = { provider: "claude", providerTool: "ToolSearch" };
    mocks.save.mockResolvedValue(undefined);
    const ProviderTool = toolCards.by_name[RUN_AGENT_TOOL];
    mounted = await mount(<ProviderTool {...part({
      toolName: RUN_AGENT_TOOL, args: providerTool, argsText: JSON.stringify(providerTool),
      approval: { id: "approval", prompt: "Allow?" },
    })} />);
    expect(button(mounted.container, "Claude · ToolSearch")).toBeTruthy();
    await click(button(mounted.container, "Always allow"));
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith("bot", RUN_AGENT_TOOL, "approval", providerTool);
  });

  it("opens when a running call starts waiting for approval", async () => {
    mounted = await mount(<Card {...part()} />);
    const trigger = button(mounted.container, "example");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await mounted.rerender(<Card {...part({ approval: { id: "approval", prompt: "Allow?" } } as Partial<ToolCallMessagePartProps>)} />);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(button(mounted.container, "Approve")).toBeTruthy();
  });

  it("shows the call's command output as text in a log, opening while it runs; another call's is not shown", async () => {
    const activity = (status: string, extra: Record<string, unknown> = {}) => ({
      type: "data", name: "agui-activity/sandbox.command",
      data: { toolCallId: "call", status, chunks: [{ stream: "stdout", text: "<b>out</b>\n" }, { stream: "stderr", text: "err\n" }], ...extra },
    });
    mocks.content = [{ type: "data", name: "agui-activity/sandbox.command", data: { toolCallId: "other", status: "running", chunks: [{ stream: "stdout", text: "not mine" }] } }];
    mounted = await mount(<Card {...part()} />);
    expect(mounted.container.querySelector('[role="log"]')).toBeNull();
    mocks.content = [activity("running")];
    await mounted.rerender(<Card {...part()} />);
    const log = mounted.container.querySelector('[role="log"]')!;
    expect(button(mounted.container, "example").getAttribute("aria-expanded")).toBe("true");
    expect(log.textContent).toBe("<b>out</b>\nerr\n");
    expect(log.querySelector("b")).toBeNull();
    expect(log.querySelector('[data-stream="stderr"]')?.textContent).toBe("err\n");
    expect(mounted.container.textContent).toContain("Running…");
    mocks.content = [activity("completed", { exitCode: 3, truncated: true })];
    await mounted.rerender(<Card {...part({ result: "{}" })} />);
    expect(mounted.container.textContent).toContain("Exit code 3 · output cut");
    // A malformed part is not shown.
    mocks.content = [{ type: "data", name: "agui-activity/sandbox.command", data: { toolCallId: "call", status: "weird", chunks: [] } }];
    await mounted.rerender(<Card {...part({ result: "{}" })} />);
    expect(mounted.container.querySelector('[role="log"]')).toBeNull();
  });

  it("uses native buttons for keyboard activation of collapsibles", async () => {
    mounted = await mount(<Card {...part({ result: "ok" })} />);
    const trigger = button(mounted.container, "example");
    expect(trigger.type).toBe("button");
    for (const key of ["Enter", " "]) {
      await settled(() => {
        trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
        trigger.click(); // jsdom does not implement the browser's keyboard default action.
        trigger.dispatchEvent(new window.KeyboardEvent("keyup", { key, bubbles: true }));
      });
      expect(trigger.getAttribute("aria-expanded")).toBe(key === "Enter" ? "true" : "false");
    }
  });
});
