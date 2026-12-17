import { expect, test } from "vitest";
import { PROVIDER_ACTIVITY_TOOL, stepLabel } from "./step-label.ts";

test("labels host visual and question tools in plain language", () => {
  expect(stepLabel("ui_show", {})).toBe("Show visual");
  expect(stepLabel("ask_user", {})).toBe("Ask a question");
});

test.each([
  ["run_command", { command: "/bin/bash -lc 'ls -la /workspace'" }, "Looking through the folder /workspace…"],
  ["run_command", { command: "find ./docs -name '*.md'" }, "Looking through the folder ./docs…"],
  ["run_command", { command: "sed -n '1,2p' 'docs/user guide.md'" }, "Reading the file user guide.md…"],
  ["run_command", { command: "/bin/bash -lc \"rg 'hello world' docs\"" }, 'Searching for "hello world"…'],
  ["run_command", { command: "npm test" }, "Running the npm command…"],
  ["run_command", { command: "curl https://example.com/private?q=hidden" }, "Visiting example.com…"],
  ["fetch_url", { url: "https://user:pass@example.com/private" }, "Visiting example.com…"],
  [PROVIDER_ACTIVITY_TOOL, { tool: "webSearch", input: { query: "public news" } }, 'Searching the web for "public news"…'],
  [PROVIDER_ACTIVITY_TOOL, { tool: "read", input: { rawInput: {}, path: "/workspace/file.txt" } }, "Reading the file file.txt…"],
  ["run_command", { command: "ls -la" }, "Running the ls command…"],
  ["write_file", { file_path: "/workspace/hello.txt" }, "Writing the file hello.txt…"],
  ["read_file", { path: "/workspace/hello.txt" }, "Reading the file hello.txt…"],
  ["list_files", { pattern: "hello" }, 'Searching for "hello"…'],
  ["run_agent_tool", { provider: "claude", providerTool: "ToolSearch", input: { query: "extensions" } }, "Claude · ToolSearch"],
  ["run_agent_tool", { provider: "opencode", providerTool: "webfetch", input: { url: "https://example.com" } }, "OpenCode · webfetch"],
  ["run_agent_tool", { title: "Open the page" }, "Open the page"],
  [PROVIDER_ACTIVITY_TOOL, { tool: "Write", input: { file_path: "/workspace/hello.txt" } }, "Writing the file hello.txt…"],
  ["unknown", {}, "Working…"],
])("labels %s steps", (tool, args, expected) => {
  expect(stepLabel(tool, args)).toBe(expected);
});

test("redacts credentials and limits quoted fragments to 48 characters", () => {
  expect(stepLabel("web_search", { query: "sk-ant-abcdefghijklmnopq" })).toBe('Searching the web for "[redacted]"…');
  expect(stepLabel("run_command", { command: "rg 'password=very-private'" })).toBe('Searching for "password=[redacted]"…');
  expect(stepLabel("web_search", { query: "x".repeat(60) })).toBe(`Searching the web for "${"x".repeat(47)}…"…`);
});
