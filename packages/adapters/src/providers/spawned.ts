import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ProviderLaunch, ProviderProcess } from "@ownbot/adapter-kit";

/**
 * A child-process lookalike for SDKs that spawn their CLI synchronously (Claude Agent SDK
 * spawnClaudeCodeProcess): stdin is held until the sandboxed CLI opens, stdout streams from it,
 * and exit/error are emitted once. Only the arguments travel: the worker's environment never does.
 */
export function spawnedProvider(launch: ProviderLaunch, args: string[], signal: AbortSignal, onFailure: (error: unknown) => void) {
  const events = new EventEmitter();
  const stdout = new PassThrough();
  let opened: ProviderProcess | undefined;
  let exitCode: number | null = null;
  let killed = false;
  let finished = false;
  const ready = launch(args, signal);
  const finish = (code: number | null, error?: Error) => {
    if (finished) return;
    finished = true;
    exitCode = code;
    stdout.end();
    if (error) events.emit("error", error);
    events.emit("exit", code, killed ? "SIGTERM" : null);
  };
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      ready.then((process) => process.write(chunk)).then(() => callback(), (error: Error) => { onFailure(error); callback(error); });
    },
    final(callback) {
      ready.then((process) => process.end()).then(() => callback(), () => callback());
    },
  });
  stdin.on("error", () => {});
  ready.then(async (process) => {
    opened = process;
    if (killed) process.kill();
    let lost = false;
    try {
      for await (const chunk of process.stdout) if (!stdout.write(chunk)) await new Promise((resolve) => stdout.once("drain", resolve));
    } catch (error) {
      onFailure(error);
      lost = true;
    }
    const code = await process.exited;
    // A lost channel has no exit code; the SDK treats a null code without a signal as a clean exit and waits forever.
    finish(code === null && lost && !killed ? 1 : code);
  }, (error: unknown) => {
    onFailure(error);
    finish(null, error instanceof Error ? error : new Error("provider launch failed"));
  });
  return {
    stdin,
    stdout,
    get killed() { return killed; },
    get exitCode() { return exitCode; },
    kill() {
      killed = true;
      opened?.kill();
      return true;
    },
    on: (event: string, listener: Parameters<EventEmitter["on"]>[1]) => { events.on(event, listener); },
    once: (event: string, listener: Parameters<EventEmitter["on"]>[1]) => { events.once(event, listener); },
    off: (event: string, listener: Parameters<EventEmitter["on"]>[1]) => { events.off(event, listener); },
  };
}
