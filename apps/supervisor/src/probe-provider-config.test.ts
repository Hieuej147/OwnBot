import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const probe = readFileSync(new URL("../scripts/probe-provider-config.mjs", import.meta.url), "utf8");
const cli = `
import { createInterface } from "node:readline";
let authenticated = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const response = { jsonrpc: "2.0", id };
  if (method === "initialize") {
    response.result = { protocolVersion: 1, authMethods: [{ id: "gemini-api-key" }] };
  } else if (method === "authenticate") {
    authenticated = params.methodId === "gemini-api-key" && process.env.GEMINI_API_KEY === "ownbot-offline-probe"
      && process.env.PROBE_FIXTURE_REJECT_AUTH !== "1";
    if (authenticated) response.result = {};
    else response.error = { code: -32000 };
  } else if (method === "session/new") {
    if (authenticated && params.mcpServers.length === 0) {
      response.result = { sessionId: "probe", modes: { currentModeId: "default" } };
    } else {
      response.error = { code: -32000 };
    }
  }
  console.log(JSON.stringify(response));
}
`;

function runProbe(mode: "isolation" | "protocol", environment: string[] = []) {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", probe, JSON.stringify({
    id: "antigravity", entry: process.execPath, args: ["--input-type=module", "-e", cli],
    environment: [`HOME=${process.cwd()}`, ...environment], mode, protocol: "acp",
  })], { encoding: "utf8", timeout: 5_000 });
  return JSON.parse(output);
}

test.each(["isolation", "protocol"] as const)("the offline Antigravity %s probe opens an authenticated ACP session", (mode) => {
  expect(runProbe(mode)).toMatchObject({ sessionCreated: true, mode: "default", stateConfigChanged: false });
});

test("the Antigravity probe leaves an authentication refusal unresolved", () => {
  const result = runProbe("isolation", ["PROBE_FIXTURE_REJECT_AUTH=1"]);
  expect(result).toMatchObject({ unresolved: -32000 });
  expect(result).not.toHaveProperty("sessionCreated");
});
