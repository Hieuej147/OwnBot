import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import { PROVIDER_ACTIVITY_TOOL, RUN_AGENT_TOOL } from "@ownbot/contracts";
import { button, click, mount, type Mounted } from "../bots/connectors/test-dom";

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
  MessagePartPrimitive: { Messages: ({ children }: { children: (value: unknown) => React.ReactNode }) => mocks.nested ? children({ message: { metadata: { custom: { agui: { name: "Researcher" } } }, role: "assistant", content: [{ type: "text", text: "Nested work" }], status: { type: "running" } } }) : null },
  MessagePrimitive: { PartByIndex: () => <div data-slot="trace">Nested work</div> },
}));
vi.mock("@assistant-ui/react-ag-ui", () => ({ useAgUiInterrupts: () => mocks.interrupts, useAgUiSubmitInterruptResponses: () => mocks.submit }));
vi.mock("../../lib/chat/chat-bot", () => ({ useChatBotId: () => "bot" }));
vi.mock("./markdown-text", () => ({ default: () => null }));
vi.mock("../../api/policy-rules", () => ({ allowToolForBot: mocks.save }));

import { toolRenderers } from "./tool-card";
import { PlanPart } from "./plan-card";
import { ToolAppCatalog } from "../../lib/chat/tool-app-catalog";

const Card = toolRenderers.Fallback;
function summary(container: ParentNode) {
  return container.querySelector<HTMLElement>("summary")!;
}
const part = (overrides: Partial<ToolCallMessagePartProps> = {}): ToolCallMessagePartProps => ({
  toolName: "example", toolCallId: "call", args: { query: "hello" }, argsText: '{"query":"hello"}',
  status: { type: "running" }, respondToApproval: vi.fn().mockResolvedValue(undefined), ...overrides,
} as ToolCallMessagePartProps);

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; mocks.interrupts = []; mocks.nested = false; mocks.content = []; vi.clearAllMocks(); });

describe("Tool lines", () => {
  it("uses the connected app logo and restores the plug on image failure", async () => {
    const tool = part({ toolName: "mcp__gmail__send_message" });
    const logo = "/fixtures/gmail.svg";
    mounted = await mount(<ToolAppCatalog.Provider value={[{ connectorId: "composio", app: "gmail", logo }]}>
      <Card {...tool} />
    </ToolAppCatalog.Provider>);
    const line = summary(mounted.container);
    const image = line.querySelector("img")!;
    expect(image.getAttribute("src")).toBe(logo);
    expect(image.getAttribute("alt")).toBe("");
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(line.querySelector('[data-tool-icon="plug"]')).toBeNull();
    await act(() => { image.dispatchEvent(new window.Event("error")); });
    expect(line.querySelector("img")).toBeNull();
    expect(line.querySelector('[data-tool-icon="plug"]')).not.toBeNull();
  });

  it("hides a provider activity card that was superseded by a permission", async () => {
    mounted = await mount(<Card {...part({ toolName: PROVIDER_ACTIVITY_TOOL, result: "", artifact: { error: "provider_permission_requested" } })} />);
    expect(mounted.container.querySelector('[data-tool]')).toBeNull();
  });
  it("hides a Claude TodoWrite step, which the plan card shows", async () => {
    mounted = await mount(<Card {...part({ toolName: PROVIDER_ACTIVITY_TOOL, args: { tool: "TodoWrite", input: { todos: [] } }, result: "" })} />);
    expect(mounted.container.querySelector("[data-tool]")).toBeNull();
  });
  it("shows a plan with its progress, and nothing for a malformed plan", async () => {
    mounted = await mount(<PlanPart running data={{ steps: [{ title: "Gom số liệu", status: "completed" }, { title: "Bỏ qua", status: "cancelled" }, { title: "Viết", status: "in_progress" }] }} />);
    expect(mounted.container.querySelector("[data-plan-progress]")?.textContent).toBe("1 of 2 done");
    expect([...mounted.container.querySelectorAll("[data-plan-step]")].map((step) => step.getAttribute("data-plan-step"))).toEqual(["completed", "cancelled", "in_progress"]);
    await mounted.rerender(<PlanPart running={false} data={{ steps: [{ title: "x", status: "blocked" }] }} />);
    expect(mounted.container.querySelector("[data-plan]")).toBeNull();
  });
  it("shows an action and icon with input detail and a shimmer while running", async () => {
    const search = part({ toolName: "web_search" });
    mounted = await mount(<Card {...search} />);
    expect(summary(mounted.container).textContent).toBe("▸Searched the webhello");
    expect(summary(mounted.container).querySelector('[data-tool-icon="search"]')).not.toBeNull();
    expect(summary(mounted.container).querySelector(".tool-line-running")).not.toBeNull();
    await mounted.rerender(<Card {...search} result="bad" isError />);
    expect(summary(mounted.container).textContent).toContain("Searched the web, didn't work");
    expect(summary(mounted.container).querySelector(".tool-line-running")).toBeNull();
    await mounted.rerender(<Card {...search} result={'"Refused. Policy blocks this query."'} />);
    expect(summary(mounted.container).textContent).toContain("Blocked: Searched the web");
    expect(summary(mounted.container).textContent).not.toContain("Policy blocks this query.");
  });

  it("keeps input, result and copy buttons behind a native disclosure", async () => {
    mounted = await mount(<Card {...part({ result: '<img src=x onerror="alert(1)">' })} />);
    const details = mounted.container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(summary(details).textContent).toBe("▸example");
    await click(summary(details));
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('{"query":"hello"}');
    expect(details.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(button(details, "Copy input")).toBeTruthy();
    expect(button(details, "Copy result")).toBeTruthy();
    expect(details.querySelector("img")).toBeNull();
  });

  it("shows the app controls read on the person's computer as plain text", async () => {
    const name = "<img src=x>";
    const result = { nodes: [{ element: "a".repeat(32), role: "button", name, depth: 0,
      value: "Sample value", bounds: null, states: [], actions: ["click"] }] };
    mounted = await mount(<Card {...part({ toolName: "my_computer_ui_tree", args: {}, argsText: "{}", result })} />);
    const card = mounted.container.querySelector('[data-tool="my_computer_ui_tree"]')!;
    expect(summary(card).textContent).toBe("▸Read app controls");
    await click(summary(card));
    expect(card.querySelector("li")?.textContent).toBe(`${name} (button)`);
    expect(card.querySelector("img")).toBeNull();
    expect(card.textContent).not.toContain("Sample value");
  });

  it("keeps visual validation details inside the failed step", async () => {
    const result = { code: "invalid_arguments", retriesLeft: 2, issues: [{ message: "Use a documented template." }] };
    mounted = await mount(<Card {...part({ toolName: "ui_show", result: JSON.stringify(result), artifact: { error: result.code }, isError: true })} />);
    const step = mounted.container.querySelector('[data-tool="ui_show"]')!;
    expect(summary(step).textContent).toBe("▸Showed a visual, didn't work");
    expect([...step.children].some((child) => child.tagName === "P")).toBe(false);
    await click(summary(step));
    expect(step.hasAttribute("open")).toBe(true);
    expect(step.textContent).toContain("Use a documented template.");
  });

  it("only links safe search results", async () => {
    mounted = await mount(<Card {...part({ toolName: "web_search", result: { results: [
      { title: "Safe", url: "https://example.com/path", snippet: "Found" },
      { title: "Script", url: "javascript:alert(1)", snippet: "Bad" },
      { title: "Credentials", url: "https://user:pass@example.com/", snippet: "Bad" },
    ] } })} />);
    await click(summary(mounted.container));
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
    await click(summary(mounted.container));
    expect(mounted.container.textContent).toContain("A <strong>plain-text</strong> answer.");
    const links = mounted.container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/source");
  });

  it("keeps nested subagent work inside a robot line", async () => {
    mocks.nested = true;
    mounted = await mount(<Card {...part({ messages: [{}] } as unknown as Partial<ToolCallMessagePartProps>)} />);
    const subagent = mounted.container.querySelector('[data-subagent="Researcher"]')!;
    expect(subagent.hasAttribute("open")).toBe(false);
    expect(summary(subagent).querySelector('[data-tool-icon="robot"]')).not.toBeNull();
    await click(summary(subagent));
    expect(subagent?.querySelector('[data-slot="trace"]')?.textContent).toContain("Nested work");
  });

  it("answers approval and rejection and saves always allow", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    mocks.save.mockResolvedValue(undefined);
    const waiting = part({ approval: { id: "approval", prompt: "Allow?" }, respondToApproval: respond } as Partial<ToolCallMessagePartProps>);
    mounted = await mount(<Card {...waiting} />);
    expect(mounted.container.querySelector('section[data-state="waiting"]')).not.toBeNull();
    await click(button(mounted.container, "Approve"));
    await click(button(mounted.container, "Reject"));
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
    mounted = await mount(<Card {...part({
      toolName: RUN_AGENT_TOOL, args: providerTool, argsText: JSON.stringify(providerTool),
      approval: { id: "approval", prompt: "Allow?" },
    })} />);
    expect(mounted.container.querySelector("section")?.textContent).toContain("Searched for tools");
    await click(button(mounted.container, "Always allow"));
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith("bot", RUN_AGENT_TOOL, "approval", providerTool);
  });

  it("replaces a running line with an actionable approval card", async () => {
    mounted = await mount(<Card {...part()} />);
    expect(mounted.container.querySelector("details")?.open).toBe(false);
    await mounted.rerender(<Card {...part({ approval: { id: "approval", prompt: "Allow?" } })} />);
    expect(button(mounted.container, "Approve").closest('section[data-state="waiting"]')).not.toBeNull();
  });

  it("shows the call's command output as text behind the disclosure, scoped to the call", async () => {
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
    expect(mounted.container.querySelector("details")?.open).toBe(false);
    await click(summary(mounted.container));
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

});
