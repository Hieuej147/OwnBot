import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerFromServerSchema, UserComputerHelloSchema, UserComputerToServerSchema,
  UserComputerCommandArgsSchema, UserComputerWorkerRequestSchema, UserComputerRequestSchema, UserComputerFrameSchema,
  UserComputerSystemInfoSchema, UserComputerScreenClickSchema, UserComputerSetValueSchema,
  UserComputerUiTreeArgsSchema, usesUserComputerScreenControl,
} from "./user-computer.ts";

const fixtures = (file: string): unknown => JSON.parse(readFileSync(new URL(`../fixtures/user-computer/${file}.json`, import.meta.url), "utf8"));

test("desktop computer fixtures match the shared protocol", () => {
  expect(UserComputerToServerSchema.array().parse(fixtures("to-server"))).toEqual(fixtures("to-server"));
  expect(UserComputerFromServerSchema.array().parse(fixtures("from-server"))).toEqual(fixtures("from-server"));
});

test("rejects unknown message types and request kinds", () => {
  expect(UserComputerToServerSchema.safeParse({ type: "execute" }).success).toBe(false);
  expect(UserComputerFromServerSchema.safeParse({
    type: "request", id: crypto.randomUUID(), request: { type: "files.read" },
  }).success).toBe(false);
});

test("bounds the advertised computer metadata", () => {
  const hello = { type: "hello", name: "x".repeat(80), platform: "x".repeat(32), appVersion: "x".repeat(32), enabled: true };
  expect(UserComputerHelloSchema.safeParse(hello).success).toBe(true);
  expect(UserComputerHelloSchema.safeParse({ ...hello, name: hello.name + "x" }).success).toBe(false);
  expect(UserComputerHelloSchema.safeParse({ ...hello, platform: hello.platform + "x" }).success).toBe(false);
  expect(UserComputerHelloSchema.safeParse({ ...hello, appVersion: "x".repeat(USER_COMPUTER_MAX_MESSAGE_BYTES) }).success).toBe(false);
});

test("rejects unknown keys, invalid UTF-8 scalars, controls, and oversized system facts in hello", () => {
  const [hello] = UserComputerHelloSchema.array().parse((fixtures("to-server") as unknown[]).slice(0, 1));
  const info = UserComputerSystemInfoSchema.parse(hello!.systemInfo);
  for (const systemInfo of [
    { ...info, extra: true },
    { ...info, folders: { ...info.folders, extra: "~/Other" } },
    { ...info, os: "x".repeat(81) },
    { ...info, home: "/" + "x".repeat(512) },
    { ...info, folders: { downloads: "~/" + "x".repeat(511) } },
    { ...info, user: "sample\nuser" },
    { ...info, folders: { downloads: "~/bad\u0085path" } },
    { ...info, desktop: "bad\u202Edesktop" },
    { ...info, shell: "\uD800" },
  ]) {
    expect(UserComputerToServerSchema.safeParse({ ...hello, systemInfo }).success).toBe(false);
  }
});

test("caps the decoded chunk and rejects oversized read ranges in either direction", () => {
  const id = crypto.randomUUID();
  const limit = 256 * 1024;
  for (const bytes of [limit, limit + 1]) {
    const chunk = Buffer.alloc(bytes).toString("base64");
    const data = { type: "data", seq: 0, chunk };
    expect(UserComputerFromServerSchema.safeParse({ ...data, id }).success).toBe(bytes === limit);
    expect(UserComputerToServerSchema.safeParse({ type: "frame", id, frame: data }).success).toBe(bytes === limit);
    expect(UserComputerFromServerSchema.safeParse({
      type: "request", id, request: { type: "files.read", path: "~/file", encoding: "base64", length: bytes },
    }).success).toBe(bytes === limit);
  }
  expect(UserComputerFromServerSchema.safeParse({ type: "data", id, seq: 0, chunk: "xxx_" }).success).toBe(false);
  expect(UserComputerFromServerSchema.safeParse({ type: "request", id, request: { type: "files.execute", path: "~/file" } }).success).toBe(false);
});

test("command arguments are bounded and desktop consent metadata is host-only", () => {
  const args = { command: "printf sample", cwd: "~", timeoutSeconds: 3600, env: { LANG: "C" } };
  const request = { type: "command.run", ...args };
  expect(UserComputerCommandArgsSchema.parse({ command: args.command })).toEqual({ command: args.command });
  expect(UserComputerWorkerRequestSchema.parse(request)).toEqual(request);
  expect(UserComputerRequestSchema.safeParse(request).success).toBe(false);
  expect(UserComputerRequestSchema.safeParse({ ...request, confirm: true, botName: "Sample bot" }).success).toBe(true);
  for (const input of [
    { timeoutSeconds: 0 }, { timeoutSeconds: 3601 }, { timeoutSeconds: 1.5 },
    { command: "" }, { command: " " }, { command: "\uD800" }, { command: "x".repeat(4097) }, { cwd: "~/bad\0" },
    { env: { "BAD-NAME": "sample" } }, { env: { TOKEN: "sample" } }, { env: { A: "x".repeat(1025) } },
    { env: { SAMPLE_URL: "https://demo:sample-pass@example.test" } },
    { env: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`ARG${i}`, "sample"])) },
    { botName: "A bot" }, { confirm: false }, { unknown: true },
  ]) {
    expect(UserComputerCommandArgsSchema.safeParse({ ...args, ...input }).success, JSON.stringify(input)).toBe(false);
    expect(UserComputerWorkerRequestSchema.safeParse({ ...request, ...input }).success, JSON.stringify(input)).toBe(false);
  }
  expect(UserComputerRequestSchema.safeParse({ ...request, confirm: true, botName: "Sample bot", extra: 1 }).success).toBe(false);
});

test("command frames reject unknown fields and out-of-range data", () => {
  for (const frame of [
    { type: "stdout", seq: -1, chunk: "a" },
    { type: "stdout", seq: 1, chunk: "x".repeat(16 * 1024 + 1) },
    { type: "stderr", seq: 1, chunk: "" },
    { type: "exit", code: 256, truncated: false, durationMs: 1 },
    { type: "exit", code: null, signal: 65, truncated: false, durationMs: 1 },
    { type: "exit", code: 0, truncated: false, durationMs: -1 },
    { type: "exit", code: 0, truncated: false, durationMs: 1, stdout: "sample" },
    { type: "denied", reason: "sample" },
    { type: "cancelled", exitCode: 4 },
  ]) expect(UserComputerFrameSchema.safeParse(frame).success, frame.type).toBe(false);
});

test("validates desktop parity request bounds and keeps process ownership host-only", () => {
  const processId = "33333333-3333-4333-8333-333333333333";
  const owner = { userId: processId, botId: processId };
  expect(UserComputerRequestSchema.safeParse({ type: "command.output", processId, owner }).success).toBe(true);
  expect(UserComputerWorkerRequestSchema.safeParse({ type: "command.output", processId, owner }).success).toBe(false);
  for (const request of [
    { type: "files.read", path: "~", startLine: 0 },
    { type: "files.read", path: "~", lineCount: 2001 },
    { type: "files.read", path: "~", startLine: 1, encoding: "base64" },
    { type: "files.read", path: "~", startLine: 1, offset: 0 },
    { type: "files.edit", path: "~", edits: [] },
    { type: "files.edit", path: "~", edits: [{ oldString: "", newString: "x" }] },
    { type: "files.edit", path: "~", edits: [{ oldString: "x", newString: "y", unknown: false }] },
    { type: "files.edit", path: "~", edits: [{ oldString: "x", newString: "y".repeat(48 * 1024) }] },
    { type: "files.apply_patch", patch: "x".repeat(48 * 1024 + 1) },
    { type: "files.find", pattern: "*", maxResults: 0 },
    { type: "files.search", pattern: "x", maxResults: 1001 },
    { type: "files.search", pattern: "x", contextAfter: 21 },
    { type: "files.search", pattern: "x", outputMode: "raw" },
    { type: "files.delete", path: "~/sample", recursive: "true" },
    { type: "files.move", path: "~/sample", target: "~/bad\0" },
    { type: "command.output", processId, since: -1 },
    { type: "command.stop", processId: "123" },
    { type: "files.chmod", path: "~/sample" },
  ]) expect(UserComputerWorkerRequestSchema.safeParse(request).success, request.type).toBe(false);

  expect(UserComputerRequestSchema.safeParse({
    type: "command.run", command: "printf sample", background: true, confirm: true, botName: "Sample bot",
  }).success).toBe(false);
  expect(UserComputerFrameSchema.safeParse({ type: "files.move", bytes: 5, contents: "sample" }).success).toBe(false);
  expect(UserComputerFrameSchema.safeParse({ type: "files.search", count: -1, nextCursor: null, entries: [] }).success).toBe(false);
  expect(UserComputerFrameSchema.safeParse({ type: "command.unknown", processId }).success).toBe(false);
});

test("validates screenshot coordinates, input actions and host-only session fields", () => {
  const request = { type: "screen.input", action: { kind: "click", x: 1567, y: 0, double: true } };
  const metadata = { runId: crypto.randomUUID(), botName: "Sample bot", confirm: true };
  expect(UserComputerWorkerRequestSchema.parse(request)).toEqual(request);
  expect(UserComputerWorkerRequestSchema.safeParse({ ...request, ...metadata }).success).toBe(false);
  expect(UserComputerRequestSchema.safeParse({ ...request, ...metadata }).success).toBe(true);
  for (const action of [
    { kind: "click", x: 1568, y: 0 },
    { kind: "click", x: 1, y: -1 },
    { kind: "move_pointer", x: 1.5, y: 1 },
    { kind: "scroll", x: 0, y: 0, dx: 2001, dy: 0 },
    { kind: "drag", from: { x: 0, y: 1, extra: true }, to: { x: 1, y: 1 } },
    { kind: "type", text: "x".repeat(4097) },
    { kind: "type", text: "\uD800" },
    { kind: "type", text: "\0" },
    { kind: "key", keys: [] },
    { kind: "key", keys: ["ctrl+ctrl+s"] },
    { kind: "key", keys: ["s+ctrl"] },
    { kind: "key", keys: ["ctrl+F13"] },
    { kind: "key", keys: ["ctrl+s\n"] },
  ]) expect(UserComputerWorkerRequestSchema.safeParse({ ...request, action }).success).toBe(false);
  expect(UserComputerWorkerRequestSchema.safeParse({ ...request, action: { kind: "key", keys: ["ctrl+shift+s", "F12"] } }).success).toBe(true);
  expect(UserComputerRequestSchema.safeParse({ ...request, ...metadata, extra: true }).success).toBe(false);
  expect(UserComputerWorkerRequestSchema.safeParse({ type: "screen.capture", interactive: true }).success).toBe(false);
});

test("bounds screenshot frames and accepts only known session reasons", () => {
  const image = { type: "screen.image", width: 1568, height: 882, screenWidth: 1920, screenHeight: 1080, bytes: 1024 };
  expect(UserComputerFrameSchema.safeParse(image).success).toBe(true);
  const region = { bounds: { x: 640, y: 40, width: 640, height: 320 }, fullWidth: 1280, fullHeight: 720 };
  expect(UserComputerFrameSchema.safeParse({ ...image, width: 640, height: 320, region }).success).toBe(true);
  for (const frame of [
    { ...image, width: 1569 }, { ...image, height: 0 }, { ...image, screenWidth: 32769 },
    { ...image, bytes: 12 * 1024 * 1024 + 1 }, { ...image, data: "YWJj" },
    { ...image, region: { ...region, fullWidth: 1279 } },
    { ...image, region: { ...region, bounds: { ...region.bounds, unexpected: true } } },
    { type: "screen.image.chunk", seq: 0, chunk: "not-base64" },
    { type: "screen.image.chunk", seq: -1, chunk: "YWJj" },
    { type: "screen.session", state: "active", reason: "unknown" },
    { type: "screen.session", state: "ended", text: "sample" },
  ]) expect(UserComputerFrameSchema.safeParse(frame).success).toBe(false);
});

test("validates window requests, approval metadata, and bounded text in window frames", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const grant = { runId: crypto.randomUUID(), botName: "Sample bot", confirm: true };
  for (const request of [{ type: "windows.list" }, { type: "windows.activate", id }]) {
    expect(UserComputerWorkerRequestSchema.parse(request)).toEqual(request);
    expect(UserComputerWorkerRequestSchema.safeParse({ ...request, ...grant }).success).toBe(false);
    expect(UserComputerRequestSchema.safeParse(request).success).toBe(false);
    expect(UserComputerRequestSchema.parse({ ...request, ...grant })).toEqual({ ...request, ...grant });
    expect(UserComputerRequestSchema.safeParse({ ...request, ...grant, extra: true }).success).toBe(false);
  }
  expect(UserComputerWorkerRequestSchema.safeParse({ type: "windows.list", monitor: "DP-1" }).success).toBe(false);
  expect(UserComputerWorkerRequestSchema.safeParse({ type: "windows.activate", id: "bad" }).success).toBe(false);
  expect(UserComputerFrameSchema.safeParse({ type: "windows.activate", id }).success).toBe(true);
  const sample = { id, title: "📖".repeat(200), app: "org.kde.kate", monitor: "eDP-1", active: false, minimized: true };
  expect(UserComputerFrameSchema.safeParse({ type: "windows.list", windows: [sample] }).success).toBe(true);
  for (const windows of [
    Array(101).fill(sample), [{ ...sample, title: "📖".repeat(201) }],
    [{ ...sample, title: "sample\u202e" }], [{ ...sample, title: "sample\u0007" }],
    [{ ...sample, unknown: true }],
  ]) expect(UserComputerFrameSchema.safeParse({ type: "windows.list", windows }).success).toBe(false);
});

test("tree reads take a window or a cursor and only the host can supply the run", () => {
  const id = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const cursor = "a".repeat(32);
  for (const args of [{}, { id }, { cursor }]) {
    expect(UserComputerUiTreeArgsSchema.parse(args)).toEqual(args);
    const request = { type: "screen.ui_tree", ...args };
    expect(UserComputerWorkerRequestSchema.parse(request)).toEqual(request);
    expect(UserComputerWorkerRequestSchema.safeParse({ ...request, runId }).success).toBe(false);
    expect(UserComputerRequestSchema.parse({ ...request, runId })).toEqual({ ...request, runId });
    expect(usesUserComputerScreenControl(request)).toBe(false);
  }
  expect(UserComputerUiTreeArgsSchema.safeParse({ id, cursor }).success).toBe(false);
  expect(UserComputerUiTreeArgsSchema.safeParse({ cursor: "0" }).success).toBe(false);
});

test("element input is distinct from coordinate input and uses the screen control grant", () => {
  const target = { element: "a".repeat(32), snapshot: "b".repeat(32) };
  expect(UserComputerScreenClickSchema.parse(target)).toEqual(target);
  for (const invalid of [{ ...target, x: 0, y: 0 }, { element: target.element }, { ...target, double: true }]) {
    expect(UserComputerScreenClickSchema.safeParse(invalid).success).toBe(false);
  }
  expect(UserComputerSetValueSchema.safeParse({ ...target, text: "\0" }).success).toBe(false);
  for (const action of [{ kind: "click_element", ...target }, { kind: "set_value", ...target, text: "" }]) {
    const request = { type: "screen.input", action };
    expect(usesUserComputerScreenControl(request)).toBe(true);
    expect(UserComputerWorkerRequestSchema.parse(request)).toEqual(request);
    expect(UserComputerRequestSchema.safeParse(request).success).toBe(false);
  }
});

test("tree frames bound each page and reject non-sanitized data", () => {
  const node = { element: "a".repeat(32), role: "password text", name: "📖".repeat(200), depth: 32,
    bounds: { x: -1, y: 0, width: 10, height: 15 }, states: ["focused"], actions: [] };
  const frame = { type: "screen.ui_tree", snapshot: "b".repeat(32), nextCursor: "c".repeat(32), truncated: false, nodes: [node] };
  expect(UserComputerFrameSchema.parse(frame)).toEqual(frame);
  expect(UserComputerFrameSchema.safeParse({ ...frame, nodes: Array(201).fill(node) }).success).toBe(false);
  for (const bad of [
    { ...node, depth: 33 }, { ...node, name: "📖".repeat(201) },
    { ...node, value: "sample\u202e" }, { ...node, description: "sample\u0007" },
    { ...node, actions: ["click\u2066"] },
  ]) expect(UserComputerFrameSchema.safeParse({ ...frame, nodes: [bad] }).success).toBe(false);
});
