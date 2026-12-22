import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { backgroundJobKey, HostDeviceCreatedSchema, UserComputerFromServerSchema } from "@ownbot/contracts";
import { createBot, jobOutbox } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { parseRunInput } from "@ownbot/runner/agui/run-input.ts";
import { createApp, createAppAuth } from "@ownbot/server";
import { createComputerSockets } from "../../../apps/server/src/http/user-computer-socket.ts";
import { computerSocketFixture } from "../../../apps/server/src/http/user-computer.test-helper.ts";
import { createHttpUserComputerGateway } from "../../../apps/worker/src/user-computer-gateway.ts";
import { asUser, scriptedRuntime, seedActor } from "./harness.ts";
import { TEST_AUTH_SECRET } from "./test-auth-env.ts";

export const SAMPLE_PATH = "~/sample.txt";
export const SAMPLE_TEXT = "Sample text from the paired computer.";

export async function desktopFileChatFixture(databaseUrl: string, origin: string) {
  // A separate database keeps the harness's main worker from claiming this scripted run.
  const scratch = await createScratchDatabase(databaseUrl);
  const { db } = scratch.handle;
  let socket: Awaited<ReturnType<typeof computerSocketFixture>> | undefined;
  try {
    await migrate(db, { migrationsFolder });
    const userId = await seedActor(db);
    const bot = await createBot(db, { userId, name: "Desktop file demo", provider: null });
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
      onRunExecutorReady(deps) {
        executor = { ...deps, host: { async start() {}, async stop() {}, completion: Promise.resolve() } };
      },
    });
    const headers = { ...asUser(userId), origin, "content-type": "application/json" };
    const device = HostDeviceCreatedSchema.parse(await (await app.request("/api/me/devices", {
      method: "POST", headers, body: JSON.stringify({ name: "Fake desktop" }),
    })).json());
    socket = await computerSocketFixture(db, app, computerSockets, auth, origin);
    const desktop = await socket.hello(device.key, { files: true });
    if (!("type" in desktop.result) || desktop.result.type !== "hello-ack") throw new Error("Desktop did not pair");
    const requests: string[] = [];
    desktop.ws.on("message", (raw) => {
      const command = UserComputerFromServerSchema.parse(JSON.parse(String(raw)));
      if (command.type !== "request") return;
      const type = command.request.type;
      requests.push(type);
      const frame = type === "files.list"
        ? { type, count: 1, truncated: false, entries: [{ name: "sample.txt", kind: "file", size: Buffer.byteLength(SAMPLE_TEXT), modifiedAt: null }] }
        : type === "files.read" ? { type, data: SAMPLE_TEXT, bytes: Buffer.byteLength(SAMPLE_TEXT), eof: true }
        : { type: "error", code: "invalid_data" };
      desktop.ws.send(JSON.stringify({ type: "frame", id: command.id, frame }));
    });
    const grant = await app.request(`/api/bots/${bot.id}/user-computer-grant`, {
      method: "PUT", headers, body: '{"enabled":true}',
    });
    if (grant.status !== 200 || !executor) throw new Error("Desktop test grant or worker is unavailable");
    const { handlers } = createRunWorker({ ...executor, userComputers: createHttpUserComputerGateway(socket.url, internalKey) });
    runtime.next(async (input, emit) => {
      const scope = { threadId: input.threadId, runId: input.runId };
      const messageId = crypto.randomUUID();
      await emit({ type: "run.started", payload: scope });
      await emit({ type: "thread.message.created", payload: { ...scope, messageId, role: "assistant" } });
      for (const [toolName, args] of [
        ["my_computer_list_files", { path: "~" }],
        ["my_computer_read_file", { path: SAMPLE_PATH, encoding: "text" }],
      ] as const) {
        const tool = input.tools?.tools.find(({ name }) => name === toolName);
        if (!tool) throw new Error(`The scripted model was not offered ${toolName}`);
        const toolCallId = crypto.randomUUID();
        await emit({ type: "tool.call.started", payload: { ...scope, toolCallId, toolName, parentMessageId: messageId } });
        await emit({ type: "tool.call.args", payload: { ...scope, toolCallId, delta: JSON.stringify(args) } });
        await emit({ type: "tool.call.ended", payload: { ...scope, toolCallId } });
        const result = await tool.execute(args, { toolCallId });
        await emit({ type: "tool.call.result", payload: {
          ...scope, messageId: crypto.randomUUID(), toolCallId, content: JSON.stringify(result),
        } });
      }
      await emit({ type: "thread.message.ended", payload: { ...scope, messageId } });
      await emit({ type: "run.completed", payload: scope });
    });
    return {
      bot, requests, cookie: asUser(userId).cookie!,
      async request(request: Request) {
        const run = request.method === "POST" && new URL(request.url).pathname === `/api/agents/${bot.id}/runs`
          ? parseRunInput(await request.clone().json()) : undefined;
        const response = await app.request(request);
        if (run && response.ok) {
          const scope = { userId, threadId: run.threadId, runId: run.runId };
          const key = backgroundJobKey({ name: "run.continue", payload: scope });
          const [job] = await db.select({ revision: jobOutbox.revision }).from(jobOutbox)
            .where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
          if (!job) throw new Error("The API did not admit the scripted run");
          await handlers["run.continue"](scope, { userId, key, revision: job.revision });
        }
        return response;
      },
      async close() {
        try { await socket?.close(); } finally { await scratch.drop(); }
      },
    };
  } catch (error) {
    try { await socket?.close(); } finally { await scratch.drop(); }
    throw error;
  }
}
