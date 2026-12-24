import { FakeArtifactStore } from "@ownbot/adapters";
import { cliToolResult } from "@ownbot/runner/tools/governed.ts";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { backgroundJobKey, HostDeviceCreatedSchema, USER_COMPUTER_COMMAND_TOOL, UserComputerFromServerSchema, type UserComputerFrame } from "@ownbot/contracts";
import { artifacts, createBot, jobOutbox } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { parseRunInput } from "@ownbot/runner/agui/run-input.ts";
import { createApp, createAppAuth } from "@ownbot/server";
import { createComputerSockets } from "../../../apps/server/src/http/user-computer-socket.ts";
import { computerSocketFixture } from "../../../apps/server/src/http/user-computer.test-helper.ts";
import { createHttpUserComputerGateway } from "../../../apps/worker/src/user-computer-gateway.ts";
import { asUser, scriptedRuntime, seedActor, signInAs } from "./harness.ts";
import { TEST_AUTH_SECRET } from "./test-auth-env.ts";

export const SAMPLE_PATH = "~/sample.txt";
export const SAMPLE_TEXT = "Sample text from the paired computer.";

export const SAMPLE_COMMAND = "printf 'Desktop command output'";
export const SAMPLE_DIFF = "--- ~/sample.txt\n+++ ~/sample.txt\n@@ -1 +1 @@\n-Sample text from the paired computer.\n+Updated sample text.";
export const SAMPLE_OUTPUT = "Desktop command output";
export const SAMPLE_SCREEN_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPwSJjwHwAEZAI4x/b4VQAAAABJRU5ErkJggg==";
export const SAMPLE_WINDOWS = [
  { id: "11111111-1111-4111-8111-111111111111", title: "Sample Notes", app: "org.kde.kate", monitor: "eDP-1", active: true, minimized: false },
  { id: "22222222-2222-4222-8222-222222222222", title: "Sample Calendar", app: "org.kde.kalendar", monitor: "DP-1", active: false, minimized: true },
];

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

export async function desktopFileChatFixture(databaseUrl: string, origin: string, commandChat = false, fileParity = false, screenChat: boolean | "windows" = false) {
  // A separate database keeps the harness's main worker from claiming this scripted run.
  const scratch = await createScratchDatabase(databaseUrl);
  const { db } = scratch.handle;
  let socket: Awaited<ReturnType<typeof computerSocketFixture>> | undefined;
  try {
    await migrate(db, { migrationsFolder });
    const userId = await seedActor(db);
    if (commandChat) await signInAs(db, userId, "owner");
    const bot = await createBot(db, { userId, name: commandChat ? "Desktop command demo" : "Desktop file demo", provider: null });
    const auth = createAppAuth(db, {
      mode: "providers", baseUrl: origin, trustedOrigins: [origin], secret: TEST_AUTH_SECRET,
      initialAdminEmails: [], allowedEmailDomains: [],
      google: { clientId: "test-desktop-client", clientSecret: "test-desktop-secret" },
    });
    const computerSockets = createComputerSockets(db);
    const runtime = scriptedRuntime();
    const internalKey = "fixture-desktop-file-key";
    let executor: Parameters<typeof createRunWorker>[0] | undefined;
    const app = createApp({
      db, auth, computerSockets, secretsKey: internalKey, runtime: runtime.runtime,
      ...(screenChat && { artifactStore: new FakeArtifactStore() }),
      onRunExecutorReady(deps) {
        executor = { ...deps, host: { async start() {}, async stop() {}, completion: Promise.resolve() } };
      },
    });
    const headers = { ...asUser(userId), origin, "content-type": "application/json" };
    const device = HostDeviceCreatedSchema.parse(await (await app.request("/api/me/devices", {
      method: "POST", headers, body: JSON.stringify({ name: "Fake desktop" }),
    })).json());
    let browserRequest: ((request: Request) => Promise<Response>) | undefined;
    socket = await computerSocketFixture(db, app, computerSockets, auth, origin, commandChat ? async (incoming) => {
      const url = new URL(incoming.url);
      if (url.pathname.startsWith("/internal/")) return app.fetch(incoming);
      const target = new URL(url.pathname + url.search, origin);
      if (url.pathname.startsWith("/api/")) {
        const headers = new Headers(incoming.headers);
        if (headers.get("origin") === url.origin) headers.set("origin", origin);
        const referer = headers.get("referer");
        if (referer?.startsWith(url.origin + "/")) headers.set("referer", origin + referer.slice(url.origin.length));
        return browserRequest!(new Request(new Request(target, incoming), { headers }));
      }
      // Serve the actual browser build on the test listener so SSE can be read as it arrives.
      const web = await fetch(target);
      const headers = new Headers(web.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(web.body, { status: web.status, headers });
    } : undefined);
    const desktop = await socket.hello(device.key, {
      files: true, commands: true, parity: true,
      ...(screenChat && { screen: true as const }),
      ...(screenChat === "windows" && { windows: true as const }),
    });
    if (!("type" in desktop.result) || desktop.result.type !== "hello-ack") throw new Error("Desktop did not pair");
    const requests: string[] = [];
    const approve = barrier();
    const finish = barrier();
    let commandId: string | undefined;
    let captureId: string | undefined;
    let controlId: string | undefined;
    let controlResult: UserComputerFrame;
    let controlOpened = false;
    let watchId: string | undefined;
    const send = (id: string, frame: UserComputerFrame) => {
      if (desktop.ws.readyState === 1) desktop.ws.send(JSON.stringify({ type: "frame", id, frame }));
    };
    desktop.ws.on("message", (raw) => {
      const command = UserComputerFromServerSchema.parse(JSON.parse(String(raw)));
      if (command.type === "ack" && command.id === captureId) {
        send(command.id, { type: "screen.image", width: 1, height: 1, screenWidth: 1, screenHeight: 1,
          bytes: Buffer.from(SAMPLE_SCREEN_PNG, "base64").length });
        return;
      }
      if (command.type === "ack" && command.id === controlId) {
        if (controlOpened || command.seq === 1) {
          controlOpened = true;
          send(command.id, controlResult);
        } else {
          send(command.id, { type: "screen.session", state: "active", opened: true });
        }
        return;
      }
      if (command.type === "ack" && command.id === commandId) {
        if (command.seq === 0) void approve.promise.then(() => send(command.id, { type: "command.started", seq: 1, confirmed: true }));
        if (command.seq === 1) send(command.id, { type: "stdout", seq: 2, chunk: SAMPLE_OUTPUT });
        if (command.seq === 2) void finish.promise.then(() => send(command.id, {
          type: "exit", code: 0, durationMs: 42, truncated: false,
        }));
        return;
      }
      if (command.type !== "request") return;
      const { request } = command;
      const { type } = request;
      requests.push(type);
      if (type === "screen.capture") {
        captureId = command.id;
        send(command.id, { type: "screen.image.chunk", seq: 0, chunk: SAMPLE_SCREEN_PNG });
        return;
      }
      if (type === "screen.input" || type === "windows.list" || type === "windows.activate") {
        controlId = command.id;
        controlResult = type === "screen.input" ? { type }
          : type === "windows.list" ? { type, windows: SAMPLE_WINDOWS }
          : SAMPLE_WINDOWS.some((window) => window.id === request.id)
            ? { type, id: request.id } : { type: "error", code: "window_not_found" };
        send(command.id, { type: "screen.session", state: controlOpened ? "active" : "waiting" });
        return;
      }
      if (type === "screen.watch") {
        watchId = command.id;
        return;
      }
      if (type === "screen.end") {
        const frame = { type: "screen.session", state: "ended", reason: "run_ended" } as const;
        if (watchId) send(watchId, frame);
        send(command.id, frame);
        return;
      }
      if (command.request.type === "command.run") {
        if (!command.request.confirm) {
          send(command.id, { type: "error", code: "invalid_data" });
          return;
        }
        commandId = command.id;
        send(command.id, { type: "command.waiting", seq: 0 });
        return;
      }
      if (type === "files.edit") {
        send(command.id, { type, diff: SAMPLE_DIFF, sha256: "0".repeat(64), bytes: 20 });
        return;
      }
      if (type === "files.search") {
        send(command.id, { type, count: 2, nextCursor: null, entries: [
          { path: SAMPLE_PATH, line: 1, text: "Updated sample text." },
          { path: "~/other.txt", line: 1, text: "Other sample." },
        ] });
        return;
      }
      const frame = type === "files.list"
        ? { type, count: 1, truncated: false, entries: [{ name: "sample.txt", kind: "file", size: Buffer.byteLength(SAMPLE_TEXT), modifiedAt: null }] }
        : type === "files.read" ? { type, data: SAMPLE_TEXT, bytes: Buffer.byteLength(SAMPLE_TEXT), eof: true }
        : { type: "error", code: "invalid_data" };
      desktop.ws.send(JSON.stringify({ type: "frame", id: command.id, frame }));
    });
    if (!commandChat) {
      const grant = await app.request(`/api/bots/${bot.id}/user-computer-grant`, {
        method: "PUT", headers, body: '{"enabled":true}',
      });
      if (grant.status !== 200) throw new Error("Desktop test grant is unavailable");
    }
    if (!executor) throw new Error("Desktop test worker is unavailable");
    const { handlers } = createRunWorker({ ...executor, userComputers: createHttpUserComputerGateway(socket.url, internalKey) });
    runtime.next(async (input, emit) => {
      const scope = { threadId: input.threadId, runId: input.runId };
      const messageId = crypto.randomUUID();
      await emit({ type: "run.started", payload: scope });
      await emit({ type: "thread.message.created", payload: { ...scope, messageId, role: "assistant" } });
      const calls = screenChat === "windows" ? [
        ["my_computer_windows", {}],
        ["tool_call", { id: "my_computer_activate_window", arguments: { id: SAMPLE_WINDOWS[1]!.id } }],
        ["my_computer_screenshot", {}],
      ] as const : screenChat ? [
        ["my_computer_screenshot", {}],
        ["tool_call", { id: "my_computer_click", arguments: { x: 0, y: 0 } }],
      ] as const : commandChat ? [[USER_COMPUTER_COMMAND_TOOL, { command: SAMPLE_COMMAND, cwd: "~" }]] as const : fileParity ? [
        ["tool_call", { id: "my_computer_edit_file", arguments: {
          path: SAMPLE_PATH, edits: [{ oldString: SAMPLE_TEXT, newString: "Updated sample text." }],
        } }],
        ["tool_call", { id: "my_computer_search", arguments: { pattern: "sample", path: "~" } }],
      ] as const : [
        ["my_computer_list_files", { path: "~" }],
        ["my_computer_read_file", { path: SAMPLE_PATH, encoding: "text" }],
      ] as const;
      for (const [toolName, args] of calls) {
        const tool = input.tools?.tools.find(({ name }) => name === toolName);
        if (!tool) throw new Error(`The scripted model was not offered ${toolName}`);
        const toolCallId = crypto.randomUUID();
        await emit({ type: "tool.call.started", payload: { ...scope, toolCallId, toolName, parentMessageId: messageId } });
        await emit({ type: "tool.call.args", payload: { ...scope, toolCallId, delta: JSON.stringify(args) } });
        await emit({ type: "tool.call.ended", payload: { ...scope, toolCallId } });
        const result = await tool.execute(args, { toolCallId });
        const outcome = screenChat ? cliToolResult(toolName, result) : { content: JSON.stringify(result), image: undefined };
        if (toolName === "my_computer_screenshot" && (!("image" in outcome) || outcome.image?.data !== SAMPLE_SCREEN_PNG)) {
          throw new Error("The scripted model did not receive the screenshot");
        }
        await emit({ type: "tool.call.result", payload: {
          ...scope, messageId: crypto.randomUUID(), toolCallId, content: outcome.content,
        } });
      }
      await emit({ type: "thread.message.ended", payload: { ...scope, messageId } });
      await emit({ type: "run.completed", payload: scope });
    });
    let running: Promise<void> | undefined;
    let runError: unknown;
    browserRequest = async (request: Request) => {
      const run = request.method === "POST" && new URL(request.url).pathname === `/api/agents/${bot.id}/runs`
        ? parseRunInput(await request.clone().json()) : undefined;
      const response = await app.request(request);
      if (run && response.ok) {
        const scope = { userId, threadId: run.threadId, runId: run.runId };
        const key = backgroundJobKey({ name: "run.continue", payload: scope });
        const [job] = await db.select({ revision: jobOutbox.revision }).from(jobOutbox)
          .where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
        if (!job) throw new Error("The API did not admit the scripted run");
        running = Promise.resolve(handlers["run.continue"](scope, { userId, key, revision: job.revision }))
          .then(() => undefined).catch((error: unknown) => { runError = error; });
        if (!commandChat) await running;
      }
      return response;
    };
    return {
      bot, requests, cookie: asUser(userId).cookie!, url: socket.url,
      /** The files the run stored for this person. */
      storedFiles: async () => (await db.select({ name: artifacts.name }).from(artifacts).where(eq(artifacts.userId, userId))).map(({ name }) => name),
      approve: approve.release, finish: finish.release, request: browserRequest,
      async close() {
        approve.release();
        finish.release();
        try {
          await running;
          if (runError) throw runError;
        } finally {
          try { await socket?.close(); } finally { await scratch.drop(); }
        }
      },
    };
  } catch (error) {
    try { await socket?.close(); } finally { await scratch.drop(); }
    throw error;
  }
}
