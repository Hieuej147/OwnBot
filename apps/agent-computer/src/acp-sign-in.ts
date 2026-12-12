// Signs in ACP agents whose CLIs lack a sign-in command, including Devin, Mistral and Antigravity.
// The supervisor runs this helper in a TTY of the provider's account computer, like a CLI login:
//   node acp-sign-in.ts <methodId> <cli> [args...]
// It starts the agent, sends ACP `initialize` and `authenticate` with that method, and prints each
// page the agent opens in a browser (its `xdg-open`/`open`/BROWSER write to a file here instead).
// A browser sign-in that ends on the agent's loopback callback cannot reach this computer from the
// user's browser: the user pastes the address it ended on, and a line that is such an address is
// requested here, on the computer's own loopback. Exits 0 once the agent accepted the sign-in.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const HOME = process.env.HOME ?? "/opt/ownbot/provider-home";
/** In the home volume (the rootfs is read-only and /tmp is noexec); `.ownbot-*` is OwnBot's own. */
const OPENER = join(HOME, ".ownbot-opener");
const PAGE = join(OPENER, "page");
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The address of a pasted line when it is a loopback callback, else undefined. */
export function loopbackCallback(line: string): URL | undefined {
  const url = URL.parse(line.trim());
  if (!url || url.protocol !== "http:" || url.username || url.password || !LOOPBACK.has(url.hostname)) return undefined;
  return url;
}

/** The pages written to the opener file after `seen` of them, without blank lines. */
export function newPages(text: string, seen: number): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean).slice(seen);
}

function main(argv: string[]): void {
  const [methodId, cli, ...args] = argv;
  if (!methodId || !cli) {
    process.stderr.write("usage: acp-sign-in <methodId> <cli> [args...]\n");
    process.exit(2);
  }
  rmSync(OPENER, { recursive: true, force: true });
  mkdirSync(OPENER, { recursive: true, mode: 0o700 });
  const script = `#!/bin/sh\nprintf '%s\\n' "$1" >> '${PAGE}'\n`;
  for (const name of ["xdg-open", "open", "sensible-browser", "www-browser"]) writeFileSync(join(OPENER, name), script, { mode: 0o700 });

  const child = spawn(cli, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, PATH: `${OPENER}:${process.env.PATH ?? "/usr/bin:/bin"}`, BROWSER: join(OPENER, "xdg-open") },
  });
  const finish = (code: number, message?: string) => {
    if (message) process.stdout.write(`${message}\n`);
    clearInterval(poll);
    rmSync(OPENER, { recursive: true, force: true });
    child.kill("SIGKILL");
    process.exit(code);
  };
  child.once("error", () => finish(1, "The agent could not be started."));
  child.once("exit", () => finish(1, "The agent stopped before the sign-in finished."));
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  let seen = 0;
  const poll = setInterval(() => {
    let text = "";
    try { text = readFileSync(PAGE, "utf8"); } catch { return; }
    const pages = newPages(text, seen);
    seen += pages.length;
    for (const page of pages) process.stdout.write(`Open this page to sign in: ${page}\n`);
  }, 250);

  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: { id?: unknown; method?: unknown; result?: { authMethods?: Array<{ id?: unknown }> }; error?: { message?: unknown } };
    try { message = JSON.parse(line); } catch { return; }
    // A request of the agent gets a refusal: this client answers none.
    if (typeof message.method === "string" && message.id !== undefined) {
      send({ id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (message.error !== undefined && (message.id === 1 || message.id === 2)) {
      finish(1, `The sign-in failed: ${typeof message.error.message === "string" ? message.error.message.slice(0, 200) : "no reason given"}`);
    } else if (message.id === 1) {
      if (!message.result?.authMethods?.some((method) => method.id === methodId)) finish(3, "The agent does not offer this sign-in.");
      else send({ id: 2, method: "authenticate", params: { methodId } });
    } else if (message.id === 2) {
      finish(0, "Signed in.");
    }
  });
  send({
    id: 1, method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "ownbot", version: "1" } },
  });

  createInterface({ input: process.stdin }).on("line", (line) => {
    const callback = loopbackCallback(line);
    if (!callback) return;
    fetch(callback, { redirect: "manual", signal: AbortSignal.timeout(30_000) })
      .then(() => process.stdout.write("Sent the sign-in back to the agent.\n"))
      .catch(() => process.stdout.write("The agent did not take that address.\n"));
  });
}

if (import.meta.main) main(process.argv.slice(2));
