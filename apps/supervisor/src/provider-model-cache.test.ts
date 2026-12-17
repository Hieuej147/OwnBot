import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { ProviderModels } from "../../../packages/contracts/src/provider-settings.ts";
import { createProviderModelCache } from "./provider-model-cache.ts";

const models: ProviderModels = { models: [{ id: "example", name: "Example model", efforts: ["low"] }] };
const entry = { version: "1.0.0", fetchedAt: 1000, models };

function cacheFile(...path: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "ownbot-model-cache-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, ...path, "provider-models.json");
}

test.each(["{", "null", "[]", "123"])("starts empty when the cache contains %s", (contents) => {
  const file = cacheFile();
  writeFileSync(file, contents);
  const cache = createProviderModelCache(file, () => 1000);
  expect(cache.get("claude")).toBeUndefined();
  cache.set("claude", entry.version, models);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ claude: entry });
});

test("loads valid entries and drops unknown providers and invalid data", () => {
  const file = cacheFile();
  writeFileSync(file, JSON.stringify({
    claude: entry,
    codex: { ...entry, fetchedAt: -1 },
    opencode: { ...entry, models: { models: [{ ...models.models[0], account: "fake-account" }] } },
    grok: { ...entry, login: "fake-login-output" },
    unknown: entry,
  }));
  const cache = createProviderModelCache(file, () => 1000);
  expect(cache.get("claude")).toEqual(entry);
  expect(cache.get("codex")).toBeUndefined();
  expect(cache.get("opencode")).toBeUndefined();
  expect(cache.get("grok")).toBeUndefined();
  cache.set("codex", entry.version, models);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ claude: entry, codex: entry });
  cache.delete("codex");
  expect(createProviderModelCache(file).get("claude")).toEqual(entry);
});

test("creates a private state directory and file on the first write", () => {
  const file = cacheFile("state");
  const cache = createProviderModelCache(file, () => 1000);
  expect(cache.get("claude")).toBeUndefined();
  cache.set("claude", entry.version, models);
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
