import { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi, type TestContext } from "vitest";
import { createDesktopBrowser } from "./desktop-browser.ts";
import { createDesktopOperations } from "./desktop-operations.ts";

test("the desktop broker restores the browser session without adding a startup URL", () => {
  const broker = readFileSync(new URL("./desktop-broker.ts", import.meta.url), "utf8");
  const launcher = readFileSync(new URL("../desktop/ownbot-browser", import.meta.url), "utf8");
  expect(launcher).toContain("--restore-last-session");
  expect(broker).toContain('spawn("/usr/local/bin/ownbot-browser", [],');
});

function chromium() {
  const stderr = new PassThrough();
  const input = new PassThrough();
  const output = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stderr, stdio: [null, null, stderr, input, output] });
  const methods: string[] = [];
  const downloadBehaviors: string[] = [];
  const exit = (code: number | null = 1, signal: NodeJS.Signals | null = null) => {
    stderr.end();
    child.emit("exit", code, signal);
  };
  vi.spyOn(child, "kill").mockImplementation(() => { exit(null, "SIGTERM"); return true; });
  input.on("data", (chunk: Buffer) => {
    const { id, method, params } = JSON.parse(chunk.toString().slice(0, -1));
    methods.push(method);
    if (method === "Browser.setDownloadBehavior") downloadBehaviors.push(params.behavior);
    if (method === "Browser.close") return exit(0);
    if (method === "Test.pending") return;
    const result = method === "Target.getTargets" ? { targetInfos: [] } : {};
    output.write(`${JSON.stringify({ id, result })}\0`);
  });
  return { child, stderr, methods, downloadBehaviors, exit };
}

function fixture({ onTestFinished }: TestContext, stderrDrainSignal?: () => AbortSignal, diagnosticsAllowed?: () => boolean) {
  const directory = mkdtempSync(join(tmpdir(), "ownbot-browser-test-"));
  const logPath = join(directory, "browser.log");
  const launches: ReturnType<typeof chromium>[] = [];
  const gates = new EventEmitter();
  const reportExit = vi.fn();
  let time = 0;
  const browser = createDesktopBrowser({
    launch: () => {
      const instance = chromium();
      launches.push(instance);
      return instance.child;
    },
    logPath,
    reportExit,
    stderrDrainSignal,
    diagnosticsAllowed,
    now: () => time,
    wait: (ms, signal) => new Promise<void>((resolve) => {
      const resume = () => {
        signal.removeEventListener("abort", resume);
        resolve();
      };
      signal.addEventListener("abort", resume, { once: true });
      gates.emit("backoff", { ms, resume });
    }),
  });
  onTestFinished(() => {
    browser.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const ready = () => browser.getCdp(new AbortController().signal);
  const crash = async (code: number | null = 1, signal: NodeJS.Signals | null = null) => {
    const entered = once(gates, "backoff");
    launches.at(-1)!.exit(code, signal);
    const [backoff] = await entered;
    return backoff as { ms: number; resume: () => void };
  };
  return { browser, launches, logPath, reportExit, ready, crash, advance: (ms: number) => { time += ms; } };
}

test("keeps a private bounded stderr log and reports a bounded diagnostic tail", async (context) => {
  const { browser, launches, logPath, reportExit, ready, crash } = fixture(context);
  const running = browser.run();
  await ready();
  const stderr = launches[0]!.stderr;
  const old = "[10:20:1204/123456.001:ERROR:old.cc(90)] Check failed\n";
  const detail = "[10:20:1204/123456.002:FATAL:base/memory.cc(10)] Out of memory https://example.test/private-token\n";
  const consoleLine = '[10:20:1204/123456.003:INFO:CONSOLE(1)] "page-secret"\n';
  const output = Buffer.from(`${"x".repeat(80 * 1024)}\n${old}${"y".repeat(3 * 1024)}\n${detail}${consoleLine}`);
  for (let offset = 0; offset < output.length; offset += 13 * 1024) {
    stderr.write(output.subarray(offset, offset + 13 * 1024));
    expect(statSync(logPath).size).toBeLessThanOrEqual(64 * 1024);
  }
  expect(readFileSync(logPath)).toEqual(output.subarray(-64 * 1024));
  expect(statSync(logPath).mode & 0o777).toBe(0o600);
  await crash(null, "SIGSEGV");
  expect(reportExit).toHaveBeenCalledExactlyOnceWith({
    code: null, signal: "SIGSEGV", stderrTail: "FATAL:base/memory.cc:10 Out of memory",
  });
  browser.stop();
  await running;
});

test("drops Chromium stderr after protected input, including across browser restarts", async (context) => {
  let protectedProfile = false;
  const { browser, launches, logPath, reportExit, ready, crash } = fixture(context, undefined, () => !protectedProfile);
  const running = browser.run();
  await ready();
  launches[0]!.stderr.write("Ordinary browser diagnostic\n");
  protectedProfile = true;
  const echo = '[10:20:1204/123456.003:INFO:CONSOLE(1)] "protected-input-sentinel"\n';
  launches[0]!.stderr.write(echo);
  (await crash()).resume();
  await ready();
  launches[1]!.stderr.write(echo);
  await browser.close();
  await running;
  expect(readFileSync(logPath, "utf8")).toBe("Ordinary browser diagnostic\n");
  expect(reportExit.mock.calls.map(([exit]) => exit.stderrTail)).toEqual(["", ""]);
});

test("handles a late stderr error after timing out the drain", async (context) => {
  const drain = new AbortController();
  const gates = new EventEmitter();
  const { browser, launches, ready, reportExit } = fixture(context, () => {
    gates.emit("draining");
    return drain.signal;
  });
  const running = browser.run();
  await ready();
  const { child, stderr } = launches[0]!;
  const closed = new Promise<void>((resolve) => stderr.once("close", resolve));
  const timeout = new DOMException("Stderr drain timed out", "TimeoutError");
  const destroy = stderr.destroy.bind(stderr);
  vi.spyOn(stderr, "destroy").mockImplementationOnce(() => destroy(timeout));
  reportExit.mockImplementation(() => browser.stop());

  // An inherited descriptor can keep stderr open after the Chromium process exits.
  const draining = once(gates, "draining");
  child.emit("exit", 1, null);
  await draining;
  expect(stderr.destroyed).toBe(false);
  drain.abort(timeout);

  await closed;
  await running;
  expect(stderr.errored).toBe(timeout);
  expect(reportExit).toHaveBeenCalledExactlyOnceWith({ code: 1, signal: null, stderrTail: "" });
});

test("relaunches after an unexpected exit and the next tool call uses the new CDP session", async (context) => {
  const { browser, launches, ready, crash } = fixture(context);
  const running = browser.run();
  const cdp = await ready();
  const operate = createDesktopOperations(browser.getCdp, "test-key", "/nonexistent/ownbot-test-marker");
  const snapshot = () => operate({ command: "snapshot" }, new AbortController().signal);
  await expect(snapshot()).resolves.toMatchObject({ error: "unavailable", message: expect.stringContaining("No browser tab") });
  const interrupted = expect(cdp.call("Test.pending")).rejects.toThrow("Browser connection closed");
  const { ms, resume } = await crash(0);
  await interrupted;
  expect(ms).toBe(250);
  const next = snapshot();
  expect(launches).toHaveLength(1);
  resume();
  await expect(next).resolves.toMatchObject({ error: "unavailable", message: expect.stringContaining("No browser tab") });
  expect(launches[1]!.methods).toEqual(["Browser.getVersion", "Browser.setDownloadBehavior", "Target.setDiscoverTargets", "Target.getTargets"]);
  expect(launches[1]!.downloadBehaviors).toEqual(["deny"]);
  await expect(browser.close()).resolves.toBe(true);
  await running;
});

test("gives up after three relaunches within the window", async (context) => {
  const { browser, launches, reportExit, ready, crash } = fixture(context);
  const failed = expect(browser.run()).rejects.toThrow("Browser restart limit reached");
  for (const expected of [250, 500, 1000]) {
    await ready();
    const backoff = await crash();
    expect(backoff.ms).toBe(expected);
    backoff.resume();
  }
  await ready();
  launches[3]!.exit();
  await failed;
  expect(launches).toHaveLength(4);
  expect(reportExit).toHaveBeenCalledTimes(4);
});

test("ages old relaunches out of the crash window", async (context) => {
  const { browser, launches, ready, crash, advance } = fixture(context);
  const running = browser.run();
  for (let i = 0; i < 3; i++) {
    await ready();
    (await crash()).resume();
  }
  await ready();
  advance(60_000);
  expect((await crash()).ms).toBe(250);
  browser.stop();
  await running;
  expect(launches).toHaveLength(4);
});

test("acknowledges intentional close without relaunching", async (context) => {
  const { browser, launches, ready } = fixture(context);
  const running = browser.run();
  await ready();
  await expect(browser.close()).resolves.toBe(true);
  await running;
  expect(launches).toHaveLength(1);
  expect(launches[0]!.methods).toEqual(["Browser.getVersion", "Browser.setDownloadBehavior", "Browser.close"]);
});

test("cancels a scheduled relaunch when the desktop stops", async (context) => {
  const { browser, launches, ready, crash } = fixture(context);
  const running = browser.run();
  await ready();
  await crash();
  browser.stop();
  await running;
  expect(launches).toHaveLength(1);
});
