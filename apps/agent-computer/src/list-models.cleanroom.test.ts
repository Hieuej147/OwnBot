import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { ProviderModelsSchema } from "../../../packages/contracts/src/provider-settings.ts";

const run = promisify(execFile);
const helper = fileURLToPath(new URL("./list-models.ts", import.meta.url));
const fakeCodex = `
const { createReadStream, writeSync } = require("node:fs");
const lines = require("node:readline").createInterface({ input: createReadStream("", { fd: 0, autoClose: false }) });
let ready = false;
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  if (method === "initialize") reply({});
  else if (method === "initialized") ready = true;
  else if (method === "model/list" && ready && params.includeHidden === true && params.limit > 0) {
    if (params.cursor === undefined) {
      reply({ data: [{ model: " page-model ", hidden: true, isDefault: true }], nextCursor: "cursor-b" });
    } else if (params.cursor === "cursor-b") {
      reply({ data: [{ model: "page-model", displayName: "Page Model", supportedReasoningEfforts: [
        { reasoningEffort: "medium" }, { reasoningEffort: "made-up" },
      ], defaultReasoningEffort: "medium" }, { id: "id-fallback" }], nextCursor: process.argv[1] === "loop" ? "cursor-b" : null });
    } else process.exit(2);
  } else process.exit(2);
});
`;

const discover = (scenario: string) => run("/bin/bash", [
  "-o", "pipefail", "-c", '"$@" | /bin/cat', "ownbot", process.execPath, helper, "codex", process.execPath, "-e", fakeCodex, scenario,
], { env: {}, timeout: 6000 });

test("Codex discovery consolidates a complete catalog and refuses a cyclic catalog", async () => {
  const { stdout } = await discover("complete");
  expect(ProviderModelsSchema.parse(JSON.parse(stdout))).toEqual({ models: [
    { id: "page-model", name: "Page Model", efforts: ["medium"], defaultEffort: "medium", isDefault: true },
    { id: "id-fallback", name: "id-fallback", efforts: [] },
  ] });
  await expect(discover("loop")).rejects.toMatchObject({ code: 1, stdout: "" });
});
