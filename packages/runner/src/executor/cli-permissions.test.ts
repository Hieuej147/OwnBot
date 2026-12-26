import { expect, test, vi } from "vitest";
import { PROVIDER_PERMISSION_MAX_BYTES, SandboxRequestError, SandboxUnavailableError, type AuditRecord } from "@ownbot/adapter-kit";
import { defaultPolicy } from "@ownbot/contracts";
import { createActionGateway } from "../gateway/gateway.ts";
import { cliPermissions } from "./cli-permissions.ts";
import type { SandboxLifecycle } from "../sandbox/lifecycle.ts";

const scope = { userId: "user", botId: "bot", threadId: "thread", runId: "run", initiator: "person" as const };

test.each([
  ["claude", "TodoWrite", { todos: [] }, "allow"],
  ["claude", "Task", { subagent_type: "Explore" }, "allow"],
  ["claude", "Agent", { isolation: "worktree" }, "ask"],
  ["claude", "Agent", { isolation: "remote" }, "ask"],
  ["claude", "Agent", { subagent_type: "custom" }, "ask"],
  ["claude", "Agent", { mode: "acceptEdits" }, "ask"],
  ["claude", "Task", { resume: "old-agent" }, "ask"],
  ["claude", "ExitPlanMode", {}, "ask"],
  ["claude", "TaskFuture", {}, "ask"],
  ["pi", "TodoWrite", {}, "ask"],
] as const)("%s %s applies the session catalog to its exact spelling and input", async (provider, tool, input, decision) => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "" }));
  const gateway = createActionGateway({ policies: { load: async () => defaultPolicy() }, audit: { append }, mode: "always_allow" });
  const push = vi.fn();
  const access = cliPermissions({ provider, db: undefined!, scope, lease: undefined, gateway, push, signal: new AbortController().signal });
  const result = await access.permission({ requestId: "one", tool, input });
  expect(result.allowed).toBe(decision === "allow");
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ action: "run_agent_tool", decision }));
  if (decision === "allow") {
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ target: { provider, providerTool: tool } }));
    expect(result.toolCallId).toBeUndefined();
    expect(push).not.toHaveBeenCalled();
  }
});

test.each([
  { tool: "MultiEdit", input: { file_path: "/workspace/code.ts" }, action: "write_file", target: { path: "code.ts" } },
  { tool: "NotebookEdit", input: { notebook_path: "/workspace/lab.ipynb" }, action: "write_file", target: { path: "lab.ipynb" } },
  { tool: "NotebookRead", input: { notebook_path: "/workspace/lab.ipynb" }, action: "read_file", target: { path: "lab.ipynb" } },
  { tool: "LS", input: { path: "/workspace" }, action: "list_files", target: { path: "." } },
  { tool: "Read", input: { file_path: "note.txt" }, cwd: "/workspace/subagent", action: "read_file", target: { path: "subagent/note.txt" } },
  { tool: "WebFetch", input: { url: "https://EXAMPLE.com./page" }, action: "fetch_url", target: { host: "example.com" } },
  { tool: "google_web_search", input: { query: "weather" }, action: "web_search", target: {} },
])("$tool uses the native permission policy and a canonical audit target", async ({ tool, input, cwd, action, target }) => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "audit" }));
  const policy = defaultPolicy({ personalRules: [{ id: "allow", label: "Allow workspace edits", effect: "allow", botId: null, match: { tools: ["write_file"] } }] });
  const gateway = createActionGateway({ policies: { load: async () => policy }, audit: { append }, mode: "always_allow" });
  const verifyNativePath = vi.fn(async () => {});
  const lifecycle = { verifyNativePath } as unknown as SandboxLifecycle;
  const access = cliPermissions({ provider: "claude", db: undefined!, scope, lease: undefined, gateway, push: vi.fn(),
    signal: new AbortController().signal, sandbox: { lifecycle, provider: "claude" } });
  expect(await access.permission({ requestId: "one", tool, input, cwd })).toMatchObject({ allowed: true });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ action, target, decision: "allow" }));
  if ("path" in target) {
    expect(verifyNativePath).toHaveBeenCalledExactlyOnceWith(scope, target.path, action === "write_file", expect.any(AbortSignal));
  } else {
    expect(verifyNativePath).not.toHaveBeenCalled();
  }
});

test.each([
  { provider: "claude", tool: "Read", input: { file_path: "/workspace/link" }, error: new SandboxRequestError("path_refused") },
  { provider: "pi", tool: "Write", input: { file_path: "link/new.txt" }, error: new SandboxRequestError("path_refused") },
  { provider: "opencode", tool: "Edit", input: { file_path: "link" }, error: new SandboxUnavailableError() },
  { provider: "codex", tool: "Edit", input: { file_path: "link" }, error: undefined },
] as const)("$provider $tool fails closed when the computer cannot verify the path", async ({ provider, tool, input, error }) => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "audit" }));
  const gateway = createActionGateway({ policies: { load: async () => defaultPolicy() }, audit: { append }, mode: "always_allow" });
  const lifecycle = { verifyNativePath: vi.fn().mockRejectedValue(error) } as unknown as SandboxLifecycle;
  const access = cliPermissions({ provider, db: undefined!, scope, lease: undefined, gateway, push: vi.fn(),
    signal: new AbortController().signal, ...(error ? { sandbox: { lifecycle, provider } } : {}) });
  expect(await access.permission({ requestId: "one", tool, input })).toMatchObject({ allowed: false, reason: "blocked_by_rule" });
  expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: tool === "Read" ? "read_file" : "write_file", decision: "deny", decisionSource: "safety", carriedOut: false,
  }));
});

test("Codex checks a move destination before granting the file change", async () => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "audit" }));
  const gateway = createActionGateway({ policies: { load: async () => defaultPolicy() }, audit: { append }, mode: "always_allow" });
  const verifyNativePath = vi.fn<SandboxLifecycle["verifyNativePath"]>()
    .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new SandboxRequestError("path_refused"));
  const lifecycle = { verifyNativePath } as unknown as SandboxLifecycle;
  const access = cliPermissions({ provider: "codex", db: undefined!, scope, lease: undefined, gateway, push: vi.fn(),
    signal: new AbortController().signal, sandbox: { lifecycle, provider: "codex" } });
  const input = { file_path: "/workspace/plain", kind: { type: "update", move_path: "/workspace/link/dest" } };
  expect(await access.permission({ requestId: "move", tool: "Edit", input })).toMatchObject({ allowed: false, reason: "blocked_by_rule" });
  expect(verifyNativePath.mock.calls.map(([, path]) => path)).toEqual(["plain", "link/dest"]);
  expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "write_file", decision: "deny", decisionSource: "safety", carriedOut: false,
  }));
});

test.each(["http://127.0.0.1", "http://169.254.169.254", "file:///workspace/notes"])("a native fetch cannot be approved for %s", async (url) => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "audit" }));
  const load = vi.fn(async () => defaultPolicy({ personalRules: [{ id: "allow", label: "Test rule", effect: "allow", botId: null, match: { tools: ["fetch_url"] } }] }));
  const gateway = createActionGateway({ policies: { load }, audit: { append }, mode: "always_allow" });
  const push = vi.fn();
  const access = cliPermissions({ provider: "claude", db: undefined!, scope, lease: undefined, gateway, push, signal: new AbortController().signal });
  expect(await access.permission({ requestId: "one", tool: "WebFetch", input: { url } })).toEqual({ allowed: false, reason: "unknown_tool" });
  expect(load).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ action: "fetch_url", decision: "deny" }));
});

test("a named provider permission uses the saved rule and records its identity", async () => {
  const qualifier = { provider: "claude", providerTool: "TaskFuture" } as const;
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "audit" }));
  const policy = defaultPolicy({ personalRules: [{
    id: "saved-rule", label: "Claude tool", effect: "allow", botId: scope.botId,
    match: { tools: ["run_agent_tool"], providerTool: qualifier },
  }] });
  const gateway = createActionGateway({ policies: { load: async () => policy }, audit: { append }, mode: "always_allow" });
  const push = vi.fn();
  const access = cliPermissions({ provider: "claude", db: undefined!, scope, lease: undefined, gateway, push, signal: new AbortController().signal });

  expect(await access.permission({ requestId: "one", tool: "TaskFuture", input: {} })).toMatchObject({ allowed: true });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({
    action: "run_agent_tool", decision: "allow", ruleId: "saved-rule", target: qualifier,
  }));
  const argsFrame = push.mock.calls.map(([frame]) => frame).find((frame) => frame.type === "TOOL_CALL_ARGS");
  expect(JSON.parse(argsFrame?.delta ?? "{}")).toMatchObject(qualifier);
});

test.each([
  { tool: "WebFetch", input: { method: "POST", url: "https://example.com" } },
  { tool: "run_agent_tool", input: { kind: "network", url: "https://example.com" } },
])("$tool requires approval for an operation that may change a remote resource", async ({ tool, input }) => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "" }));
  const gateway = createActionGateway({ policies: { load: async () => defaultPolicy() }, audit: { append }, mode: "always_allow" });
  const access = cliPermissions({ provider: "claude", db: undefined!, scope, lease: undefined, gateway, push: vi.fn(), signal: new AbortController().signal });
  expect(await access.permission({ requestId: "one", tool, input })).toMatchObject({ allowed: false });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({
    action: "run_agent_tool", intent: "write", decision: "ask",
    target: { host: "example.com", provider: "claude", ...(tool === "WebFetch" ? { providerTool: tool } : {}) },
  }));
});

test("a mapped provider request with no native name cannot inherit a rule for its OwnBot action", async () => {
  const append = vi.fn(async (_row: AuditRecord) => ({ id: "" }));
  const policy = defaultPolicy({ personalRules: [{
    id: "saved-rule", label: "Named web tool", effect: "allow", botId: scope.botId,
    match: { tools: ["run_agent_tool"], providerTool: { provider: "opencode", providerTool: "fetch_url" } },
  }] });
  const gateway = createActionGateway({ policies: { load: async () => policy }, audit: { append }, mode: "always_allow" });
  const access = cliPermissions({
    provider: "opencode", db: undefined!, scope, lease: undefined, gateway, push: vi.fn(), signal: new AbortController().signal,
  });
  const input = { method: "POST", url: "https://example.com" };
  expect(await access.permission({ requestId: "unnamed", tool: "fetch_url", providerTool: null, input }))
    .toMatchObject({ allowed: false });
  expect(append).toHaveBeenCalledWith(expect.objectContaining({
    action: "run_agent_tool", decision: "ask", target: { host: "example.com", provider: "opencode" },
  }));
});

test("an oversized provider permission records a denial without storing arguments", async () => {
  const returning = vi.fn().mockResolvedValue([{ id: "audit" }]);
  const values = vi.fn().mockReturnValue({ returning });
  const db = { transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert: () => ({ values }) }) };
  const push = vi.fn();
  const access = cliPermissions({ provider: "codex", db: db as never, scope, lease: undefined,
    gateway: undefined!, push, signal: new AbortController().signal });
  const command = "x".repeat(PROVIDER_PERMISSION_MAX_BYTES);
  await expect(access.permission({ requestId: "large", tool: "Bash", input: { command } }))
    .resolves.toEqual({ allowed: false, reason: "too_long" });
  expect(values).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "run_command", eventType: "action.decided", decision: "deny",
    decisionSource: "provider_arguments_too_large", carriedOut: false, target: { provider: "codex" },
  }));
  expect(JSON.stringify(values.mock.calls)).not.toContain(command);
  expect(push).not.toHaveBeenCalled();
});
