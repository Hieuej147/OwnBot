import { expect, test } from "vitest";
import { holdsCredential, PROVIDER_ACTIVITY_TOOL, redactCliOutput, stepLabel } from "./step-label.ts";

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

test("redacts values of secret-named keys", () => {
  expect(redactCliOutput('{"access_token": "abc", "x-api-key": \'def\', "Authorization":"ghi", "token": "jkl"}'))
    .toBe('{"access_token": "[redacted]", "x-api-key": \'[redacted]\', "Authorization":"[redacted]", "token": "[redacted]"}');
  expect(redactCliOutput("db.password=hunter2&refreshToken=r1; client-secret: s3")).toBe("db.password=[redacted]&refreshToken=[redacted]; client-secret: [redacted]");
  expect(redactCliOutput('{"note": "retry with access_token=abc"}')).toBe('{"note": "retry with access_token=[redacted]"}');
});

test("keeps data an agent needs, such as page cursors and token counts", () => {
  const text = '{"nextPageToken": "CiAKGjBpNDd2", "page_token": "p2", "syncToken": "s9", "tokenizer": "bpe", "tokens": 3, "output_tokens": 12}';
  expect(redactCliOutput(text)).toBe(text);
  expect(holdsCredential('{"page_token": "CiAKGjBpNDd2Nmp"}')).toBe(false);
  expect(holdsCredential('{"api_key": "abcdefgh123"}')).toBe(true);
});

test("redacts long base64url text in linear time", () => {
  // Gmail message parts carry base64url bodies; a quadratic key scan blocked the worker for more than 30 s.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const body = Array.from({ length: 100_000 }, (_, index) => alphabet[(index * 7919) % 64]).join("");
  const text = JSON.stringify({ data: body, access_token: "abc" });
  const started = performance.now();
  expect(redactCliOutput(text)).toBe(JSON.stringify({ data: body, access_token: "[redacted]" }));
  // Linear work takes a few milliseconds; the quadratic scan took about 12 s at this size.
  expect(performance.now() - started).toBeLessThan(1_000);
}, 60_000);

test("checks long inline images for credentials in linear time", () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const image = Array.from({ length: 100_000 }, (_, index) => alphabet[(index * 7919) % 64]).join("");
  const started = performance.now();
  expect(holdsCredential(`<img src="data:image/png;base64,${image}">`)).toBe(false);
  expect(performance.now() - started).toBeLessThan(1_000);
}, 60_000);
