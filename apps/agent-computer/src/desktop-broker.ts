import { execFile, spawn } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { DESKTOP_BODY_LIMIT, DESKTOP_TIMEOUT_MS, DesktopEnvelopeSchema, desktopRoute } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { createDesktopBrowser } from "./desktop-browser.ts";
import { browserWorkspace } from "./browser-workspace.ts";
import { createDesktopOperations } from "./desktop-operations.ts";
import { readBody } from "./server.ts";
import { DESKTOP_SOCKET, openTeachInput, verifyDesktopOperation } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { SCREENSHOT_MAX_BYTES } from "../../../packages/contracts/src/sandbox-owner.ts";
import { sameSecret } from "./authority.ts";
import { readBootstrapKeys } from "./bootstrap-key.ts";
import { hardenProcess, loadGuard } from "./guard.ts";
import { CaptureCommandSchema, DesktopTeachInputSchema, TEACH_PROTECTED_INPUT_BYTES } from "../../../packages/contracts/src/teach-task.ts";
import { createTeachingCapture, watchTeachingBrowser, watchTeachingDesktop } from "./teach-capture.ts";

const run = promisify(execFile);
const session = join(dirname(DESKTOP_SOCKET), "session");

async function waitForScreen(): Promise<void> {
  const deadline = Date.now() + 12_000;
  for (;;) {
    try {
      await run("/usr/local/bin/ownbot-desktop-ready", { timeout: 5_000 });
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error("Desktop did not become ready");
      await delay(150);
    }
  }
}

async function main(): Promise<void> {
  if (process.getuid?.() !== 1001 || process.getgid?.() !== 1001) throw new Error("Invalid desktop user");
  hardenProcess(loadGuard());
  const [key, closeKey] = await readBootstrapKeys(2);
  if (!key || !closeKey) throw new Error("Missing desktop key");
  const routing = readFileSync(join(session, "screen-targets"), "utf8").split("\n");
  const route = (mode: "view" | "control") => routing
    .map((line) => /^([a-f0-9-]{36}): unix_socket:(.+)$/.exec(line))
    .find((entry) => entry?.[2] === join(session, mode + ".rfb"))?.[1];
  const view = route("view");
  const control = route("control");
  if (!view || !control) throw new Error("Missing screen routes");

  let monitor: ServerResponse | undefined;
  let started = false;
  let ready = false;
  let failing = false;
  const routes = `${JSON.stringify({ view, control })}\n`;
  const browser = createDesktopBrowser({
    // Let the launcher restore the saved session without adding a tab on each launch.
    launch: () => spawn("/usr/local/bin/ownbot-browser", [], {
      env: { ...process.env, OWNBOT_BROWSER_START_WITH_PIPE: "1" },
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    }),
    logPath: join(session, "browser.log"),
    diagnosticsAllowed: () => !operate.isProfileProtected(),
    // The desktop runs in a Docker exec. The computer API owns the container log.
    reportExit: (browserExit) => monitor?.write(`${JSON.stringify({ browserExit })}\n`),
  });
  const stop = () => process.exit(1);
  const fail = () => {
    if (failing) return;
    failing = true;
    browser.stop();
    if (!monitor || monitor.destroyed) return stop();
    setTimeout(stop, 500).unref();
    monitor.end(stop);
  };
  process.once("exit", browser.stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  const operate = createDesktopOperations(browser.getCdp, key);
  const teaching = createTeachingCapture(async (signal, add) => {
    await Promise.all([watchTeachingDesktop(signal, add), browser.getCdp(signal).then((cdp) => watchTeachingBrowser(cdp, signal, add))]);
  }, operate.redact);
  browser.signal.addEventListener("abort", teaching.clear, { once: true });
  let busy = false;
  let fence = -1;
  const used = new Set<string>();

  const server = createServer({ maxHeaderSize: 2048, headersTimeout: 2_000, connectionsCheckingInterval: 1_000 }, async (request, response) => {
    if (request.method === "POST" && request.url === `/close/${process.env.OWNBOT_GENERATION}` &&
        sameSecret(request.headers.authorization ?? "", `Bearer ${closeKey}`)) {
      const clean = await browser.close();
      response.writeHead(clean ? 204 : 503, { connection: "close" }).end();
      return;
    }
    if (!sameSecret(request.headers.authorization ?? "", `Bearer ${key}`)) {
      response.writeHead(401, { connection: "close" }).end();
      return;
    }
    if (request.method === "GET" && request.url === "/ready") {
      if (failing || (monitor && !monitor.destroyed)) {
        response.writeHead(503, { connection: "close" }).end();
        return;
      }
      // The monitor carries browser exit diagnostics and stays open for the broker's lifetime.
      monitor = response;
      response.once("close", () => { if (monitor === response) monitor = undefined; });
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.flushHeaders();
      if (ready) response.write(routes);
      if (!started) {
        started = true;
        void browser.run().catch(fail);
        void waitForScreen().then(() => browser.getCdp(browser.signal)).then(() => {
          ready = true;
          monitor?.write(routes);
        }).catch(() => { if (!browser.signal.aborted) fail(); });
      }
      return;
    }
    if (!ready || browser.signal.aborted) {
      response.writeHead(503, { connection: "close" }).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    if (request.url === "/screenshot") {
      if (busy || teaching.busy) { response.writeHead(503).end(); return; }
      busy = true;
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      try {
        const signal = AbortSignal.any([browser.signal, disconnected.signal, AbortSignal.timeout(4_000)]);
        const result = await operate({ command: "observe" }, signal);
        const frame = "image" in result ? Buffer.from(result.image, "base64") : null;
        if (!frame?.length || frame.length > SCREENSHOT_MAX_BYTES) { response.writeHead(503).end(); return; }
        response.writeHead(200, { "content-type": "image/jpeg", "content-length": frame.length, "cache-control": "no-store" }).end(frame);
      } catch {
        response.writeHead(503).end();
      } finally {
        busy = false;
      }
      return;
    }
    if (request.url === "/teach") {
      const body = CaptureCommandSchema.safeParse(await readBody(request, 512).catch(() => null));
      if (!body.success) { response.writeHead(400).end(); return; }
      const result = busy && body.data.action === "start" ? { status: "busy" } : await teaching.command(body.data);
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(result));
      return;
    }
    if (request.url === "/teach/protected-input") {
      const body = DesktopTeachInputSchema.safeParse(await readBody(request, TEACH_PROTECTED_INPUT_BYTES).catch(() => null));
      if (!body.success) { response.writeHead(400).end(); return; }
      const { id, sealed } = body.data;
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      if (response.destroyed) disconnected.abort();
      const result = await teaching.protectedInput(id, async (recording) => {
        const signal = AbortSignal.any([recording, browser.signal, disconnected.signal, AbortSignal.timeout(5_000)]);
        signal.throwIfAborted();
        const value = openTeachInput(key, id, null, sealed);
        return operate.protectedInput(value, signal);
      });
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(result));
      return;
    }
    const body = DesktopEnvelopeSchema.safeParse(await readBody(request, DESKTOP_BODY_LIMIT).catch(() => null));
    if (browser.signal.aborted || !body.success || request.url !== `/${desktopRoute(body.data.operation)}`) {
      response.writeHead(400).end();
      return;
    }
    const { authority, operation } = body.data;
    const now = Date.now();
    if (authority.botId !== process.env.OWNBOT_BOT_ID || authority.generation !== Number(process.env.OWNBOT_GENERATION) ||
        authority.fence < fence || used.has(authority.operationId) || !verifyDesktopOperation(key, body.data, now)) {
      response.writeHead(403).end();
      return;
    }
    if (authority.fence > fence) used.clear();
    fence = authority.fence;
    if (used.size >= 4096) {
      response.writeHead(403).end();
      return;
    }
    used.add(authority.operationId);
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    if (busy || teaching.busy) {
      response.end(JSON.stringify({ error: "busy" }));
      return;
    }
    busy = true;
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    try {
      const signal = AbortSignal.any([browser.signal, disconnected.signal, AbortSignal.timeout(Math.min(DESKTOP_TIMEOUT_MS, authority.expiresAt - now))]);
      response.end(JSON.stringify(await operate(operation, signal, browserWorkspace(key, body.data))));
    } catch {
      response.end(JSON.stringify({ error: "unavailable" }));
    } finally {
      busy = false;
    }
  });
  server.listen(DESKTOP_SOCKET, () => chmodSync(DESKTOP_SOCKET, 0o666));
}

void main().catch(() => process.exit(1));
