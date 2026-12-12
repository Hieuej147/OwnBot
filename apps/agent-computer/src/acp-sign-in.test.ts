import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { loopbackCallback, newPages } from "./acp-sign-in.ts";

const script = fileURLToPath(new URL("./acp-sign-in.ts", import.meta.url));
const agent = fileURLToPath(new URL("./fixtures/acp-sign-in-agent.mjs", import.meta.url));

test("only a plain http loopback address is taken as the sign-in callback", () => {
  expect(loopbackCallback(" http://127.0.0.1:4567/callback?code=x ")?.port).toBe("4567");
  expect(loopbackCallback("http://localhost/callback")?.hostname).toBe("localhost");
  for (const line of ["https://127.0.0.1/callback", "http://example.com/callback", "http://user:pw@127.0.0.1/", "a-device-code", "http://10.0.0.1/"]) {
    expect(loopbackCallback(line)).toBeUndefined();
  }
  expect(newPages("https://a\n\nhttps://b\n", 1)).toEqual(["https://b"]);
});

test("an ACP sign-in shows the page the agent opens and hands the pasted callback back to the agent", async () => {
  const home = mkdtempSync(join(tmpdir(), "ownbot-acp-sign-in-"));
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, "browser-auth", process.execPath, agent], {
    env: { PATH: process.env.PATH ?? "", HOME: home }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const exit = new Promise<number | null>((resolve) => child.once("close", resolve));
  const lines: string[] = [];
  for await (const line of createInterface({ input: child.stdout })) {
    lines.push(line);
    const page = line.match(/^Open this page to sign in: (\S+)$/)?.[1];
    if (page) {
      const port = new URL(page).searchParams.get("port");
      // What the user pastes: the address the browser ended on, and something that is not one.
      child.stdin.write("not an address\n");
      child.stdin.write(`http://127.0.0.1:${port}/callback?code=ok\n`);
    }
  }
  expect(await exit).toBe(0);
  expect(lines[0]).toBe("Open this page to sign in: https://auth.example.test/sign-in?port=" + new URL(lines[0]!.split(": ")[1]!).searchParams.get("port"));
  expect(lines).toContain("Signed in.");
  expect(stderr).toContain("refused: -32601");
  // The opener folder is OwnBot's own and is gone afterwards.
  expect(existsSync(join(home, ".ownbot-opener"))).toBe(false);
});

test("an agent that does not offer the method is reported", async () => {
  const home = mkdtempSync(join(tmpdir(), "ownbot-acp-sign-in-"));
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, "devin-browser", process.execPath, agent], {
    env: { PATH: process.env.PATH ?? "", HOME: home }, stdio: ["pipe", "pipe", "ignore"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  expect(await new Promise((resolve) => child.once("close", resolve))).toBe(3);
  expect(stdout).toBe("The agent does not offer this sign-in.\n");
});
