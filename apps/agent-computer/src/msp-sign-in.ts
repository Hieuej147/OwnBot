// The supervisor uses this command in the provider account computer. It starts a separate MSP
// process with shell and write access disabled by default and removes META_API_KEY from its environment.
// In login mode it prints the verification page and code, then returns the provider's grant status.
// In --status mode its exit status reports whether the account requires credentials.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: unknown } };

/** What to print for a loginStart answer, or undefined when it is not a usable https page and code. */
export function devicePrompt(result: Record<string, unknown> | undefined): string | undefined {
  const url = typeof result?.verificationUrl === "string" ? URL.parse(result.verificationUrl) : null;
  const code = typeof result?.userCode === "string" ? result.userCode : "";
  if (!url || url.protocol !== "https:" || !/^[A-Za-z0-9-]{4,32}$/.test(code)) return undefined;
  return `Open ${url.href} and enter the code.\nDevice code: ${code}`;
}

/** Reports whether MSP allows the account to proceed without new credentials. */
export function signedIn(result: Record<string, unknown> | undefined): boolean {
  return result !== undefined && (result.state !== "loggedOut" || result.credentialRequired === false);
}

function main(argv: string[]): void {
  const status = argv[0] === "--status";
  const [cli, ...args] = status ? argv.slice(1) : argv;
  if (!cli) {
    process.stderr.write("usage: msp-sign-in <muse> [serve args...]\n");
    process.exit(2);
  }
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase() === "META_API_KEY") delete env[name];
  const child = spawn(cli, args.length ? args : ["serve", "--disable-shell", "--disable-write"], { stdio: ["pipe", "pipe", "inherit"], env });
  const finish = (code: number, message?: string) => {
    if (message) process.stdout.write(`${message}\n`);
    child.kill("SIGKILL");
    process.exit(code);
  };
  child.once("error", () => finish(1, "Muse could not be started."));
  child.once("exit", () => finish(1, "Muse stopped before the sign-in finished."));
  const send = (frame: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);

  createInterface({ input: child.stdout }).on("line", (line) => {
    let frame: Frame;
    try { frame = JSON.parse(line) as Frame; } catch { return; }
    if (frame.method !== undefined && frame.id !== undefined) {
      send({ id: frame.id, error: { code: -32601, message: "Method not found" } });
    } else if (frame.method === "account/loginCompleted") {
      const outcome = frame.params?.outcome;
      const reason = typeof frame.params?.message === "string" ? `: ${frame.params.message.slice(0, 200)}` : ".";
      finish(outcome === "granted" ? 0 : 1, outcome === "granted" ? "Signed in." : `The sign-in was not granted${reason}`);
    } else if (frame.error !== undefined && (frame.id === 1 || frame.id === 2)) {
      finish(1, `The sign-in failed: ${typeof frame.error.message === "string" ? frame.error.message.slice(0, 200) : "no reason given"}`);
    } else if (frame.id === 1) {
      send({ method: "initialized" });
      send(status ? { id: 2, method: "account/read", params: {} } : { id: 2, method: "account/loginStart", params: { type: "deviceCode" } });
    } else if (frame.id === 2 && status) {
      finish(signedIn(frame.result) ? 0 : 1);
    } else if (frame.id === 2) {
      const prompt = devicePrompt(frame.result);
      if (!prompt) finish(1, "Muse gave no sign-in page.");
      else process.stdout.write(`${prompt}\n`);
    }
  });
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "ownbot", version: "1" }, capabilities: { experimentalApi: true } } });
}

if (import.meta.main) main(process.argv.slice(2));
