import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { inspectProviderRelease } from "./provider-lock.ts";
import { createProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { compareProviderVersions } from "./provider-versions.ts";
import { blockedVersion, createUpdateChecks } from "./provider-update-checks.ts";
import { createUpdateState } from "./provider-update-state.ts";
import type { ProviderId } from "../../../packages/contracts/src/providers.ts";
import blocklist from "../provider-blocklist.json" with { type: "json" };

const pin = inspectProviderRelease("codex")!;

function newerPin(version: string) {
  const { x64, arm64 } = pin.artifacts;
  return { ...pin, version, artifacts: {
    x64: { ...x64, url: x64.url.replaceAll(pin.version, version) },
    arm64: { ...arm64, url: arm64.url.replaceAll(pin.version, version) },
  } };
}

async function withStateFile(run: (file: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "ownbot-cli-state-"));
  try {
    await run(join(directory, "state.json"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

test("writes only release coordinates and applies the current template to a persisted update", () => withStateFile(async (file) => {
  const update = newerPin("999.0.0");
  const runtime = createProviderRuntimeCatalog(async () => true, [pin], { store: createUpdateState(file) });
  await runtime.install(update, pin, async () => {});
  expect(JSON.parse(readFileSync(file, "utf8")).runtimes.codex.active).toEqual({ version: update.version, artifacts: update.artifacts });

  const current = { ...pin, isolation: { mounts: [{ targets: ["/workspace/.managed"] }] }, home: ["CURRENT=1"] };
  const restarted = createProviderRuntimeCatalog(async () => true, [current], { store: createUpdateState(file) });
  expect(await restarted.resolveInstalled("codex")).toEqual({ ...update, isolation: current.isolation, home: current.home });
  expect(await restarted.resolveInstalled("codex", update.version)).toMatchObject({ isolation: current.isolation });
}));

test("ignores legacy isolation, commands, environment and hosts", () => withStateFile(async (file) => {
  const update = newerPin("999.0.0");
  writeFileSync(file, JSON.stringify({ checks: {}, runtimes: { codex: { active: {
    ...update, isolation: { mounts: [] }, home: ["UNTRUSTED=1"], entry: "other", hosts: ["example.com"],
  } } } }));
  const runtime = createProviderRuntimeCatalog(async () => true, [pin], { store: createUpdateState(file) });
  expect(await runtime.resolveInstalled("codex")).toEqual(update);
}));

test.each(["corrupt", "blocklisted", "untrusted artifact"])("uses the pin for %s state", (kind) => withStateFile(async (file) => {
  const active = newerPin("999.0.0");
  if (kind === "untrusted artifact") active.artifacts.x64.url += "?access_token=unsafe";
  const runtimes = { codex: { active, previous: newerPin("998.0.0") } };
  writeFileSync(file, kind === "corrupt" ? "{" : JSON.stringify({ checks: {}, runtimes }));
  if (kind === "blocklisted") Object.assign(blocklist, { codex: [active.version] });
  try {
    const runtime = createProviderRuntimeCatalog(async () => true, [pin], { store: createUpdateState(file) });
    expect(await runtime.resolveInstalled("codex")).toEqual(pin);
    expect(await runtime.resolveInstalled("codex", active.version)).toBeUndefined();
  } finally {
    if (kind === "blocklisted") Reflect.deleteProperty(blocklist, "codex");
  }
}));

test("a stale release leaves valid journal entries readable and writable", () => withStateFile(async (file) => {
  const active = newerPin("999.0.0");
  const stale = { ...newerPin("998.0.0"), artifacts: { x64: { url: "https://example.com/old.tgz" } } };
  const pi = inspectProviderRelease("pi")!;
  writeFileSync(file, JSON.stringify({ enabled: false, checks: {
    codex: { triedAt: 4, checkedAt: 5, candidate: active }, pi: { triedAt: 4, candidate: stale },
  }, runtimes: {
    codex: { active, previous: stale, staging: stale, retained: [{ release: stale, since: 1 }, { release: pin, since: 2 }] },
    pi: { active: stale, skipped: ["999.0.0"] }, unknown: { active: stale },
  } }));
  const store = createUpdateState(file);
  const catalog = createProviderRuntimeCatalog(async () => true, [pin, pi], { store });
  expect(await catalog.resolveInstalled("codex")).toEqual(active);
  expect(await catalog.resolveInstalled("pi")).toEqual(pi);
  expect(store.read()).toMatchObject({ enabled: false, checks: { codex: { checkedAt: 5 } }, runtimes: {
    codex: { retained: [{ release: { version: pin.version }, since: 2 }] }, pi: { skipped: ["999.0.0"] },
  } });
  expect(store.read().runtimes?.codex?.previous).toBeUndefined();
  expect(store.read().runtimes?.codex?.staging).toBeUndefined();
  expect(store.read().checks.pi).toBeUndefined();
  expect(Object.keys(store.read().runtimes ?? {})).toEqual(["codex", "pi"]);
  store.write((state) => ({ ...state, checks: { ...state.checks, pi: { triedAt: 6 } } }));
  expect(createUpdateState(file).read()).toMatchObject({ enabled: false, checks: { codex: { checkedAt: 5 }, pi: { triedAt: 6 } } });
}));

test("publisher checks default on for installed runtimes and allow manual checks before installation", async () => {
  const store = createUpdateState();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ tag_name: "old" })));
  const checks = createUpdateChecks(store, async (id) => id === "deepseek", fetch);
  expect(checks.enabled()).toBe(true);
  await checks.schedule();
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(["https://api.github.com/repos/earendil-works/pi/releases/latest"]);
  await checks.check("codex");
  expect(fetch.mock.calls.map(([url]) => String(url))).toContain("https://api.github.com/repos/openai/codex/releases/latest");
  checks.configure(false);
  expect(store.read().enabled).toBe(false);
  expect(checks.check("codex")).toBeUndefined();
  await checks.schedule();
  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each([
  ["2.1.9", "2.1.10", -1],
  ["0.161.0", "0.160.98", 1],
  ["1.2.3-rc.2", "1.2.3-rc.10", -1],
  ["1.2.3-rc.10", "1.2.3", -1],
  ["2026.09.28-64d2043", "2026.10.01-7cd1234", -1],
  ["1.4.4-R5419.1", "1.4.4-R5419.2", -1],
  ["1.2.3+build.2", "1.2.3+build.9", 0],
] as const)("compares locked versions %s and %s", (left, right, order) => {
  expect(compareProviderVersions(left, right)).toBe(order);
});

test("offers a newer lock pin only when a verified installation can be updated", async () => {
  const old = inspectProviderRelease("codex")!;
  const latest = { ...old, version: "999.0.0" };
  const verified = new Set<string>();
  const runtime = createProviderRuntimeCatalog(async ({ version }) => verified.has(version), [old, latest]);

  expect(await runtime.state("codex")).toMatchObject({ latest, active: undefined, updateVersion: undefined });
  verified.add(old.version);
  expect(await runtime.state("codex")).toMatchObject({ latest, active: old, updateVersion: latest.version });
  expect(await runtime.resolveInstalled("codex", latest.version)).toBeUndefined();
  verified.add(latest.version);
  expect(await runtime.state("codex")).toMatchObject({ latest, active: latest, updateVersion: undefined });
  expect(await runtime.resolveInstalled("codex", old.version)).toEqual(old);
  expect(await runtime.resolveInstalled("claude", old.version)).toBeUndefined();
});

test("checks are shared for Pi, throttled, and retain their last success after a failure", async () => {
  const { version, artifacts } = inspectProviderRelease("pi")!;
  const candidate = { version: "999.0.0", artifacts: {
    x64: { ...artifacts.x64, url: artifacts.x64.url.replaceAll(version, "999.0.0") },
    arm64: { ...artifacts.arm64, url: artifacts.arm64.url.replaceAll(version, "999.0.0") },
  }, notesUrl: "https://github.com/earendil-works/pi/releases/tag/v999.0.0" };
  const store = createUpdateState();
  store.write((state) => ({ ...state, enabled: true, checks: { pi: { triedAt: 0, checkedAt: 0, candidate } } }));
  let now = 1;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "7200" } }));
  const checks = createUpdateChecks(store, async (id) => id === "pi", fetch, () => now);
  await checks.schedule();
  expect(fetch).not.toHaveBeenCalled();
  const check = checks.check("pi");
  expect(checks.check("openrouter")).toBe(check);
  await check;
  expect(checks.status("inception")).toMatchObject({ candidate, info: { checkedAt: 0, failed: true } });
  expect(checks.check("pi")).toBeUndefined();
  now += 7200_000;
  checks.configure(false);
  expect(checks.check("pi")).toBeUndefined();
  expect(checks.status("inception").candidate).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(blockedVersion("inception", candidate.version, { pi: [candidate.version] })).toBe(true);
});

test("a failed or interrupted probe cannot activate a release; success, rollback and skip survive restart", async () => {
  const id: ProviderId = "codex";
  const old = inspectProviderRelease(id)!;
  const next = newerPin("999.0.0");
  const third = newerPin("999.1.0");
  const directory = mkdtempSync(join(tmpdir(), "ownbot-cli-state-"));
  const path = join(directory, "state.json");
  const volumes = new Set([old.version]);
  const installed = async ({ version }: typeof old) => volumes.has(version);
  const discard = async ({ version }: typeof old) => { volumes.delete(version); };
  const store = createUpdateState(path);
  store.write((state) => ({ ...state, enabled: true, checks: { codex: { triedAt: 0, candidate: { ...next, notesUrl: "https://github.com/openai/codex/releases" } } } }));
  const catalog = () => {
    const store = createUpdateState(path);
    return createProviderRuntimeCatalog(installed, [old], { store, discard, checks: createUpdateChecks(store, async () => true) });
  };
  try {
    const runtime = catalog();
    const probing = gate();
    const finish = gate();
    const installation = runtime.install(next, old, async (stage) => {
      volumes.add(next.version);
      stage("isolation");
      probing.open();
      await finish.wait;
      throw new Error("probe failed");
    });
    await probing.wait;
    expect(await runtime.resolveInstalled(id)).toEqual(old);
    expect(await runtime.resolveInstalled(id, next.version)).toBeUndefined();
    const concurrent = vi.fn(async () => {});
    expect(await runtime.install(next, old, concurrent)).toBeUndefined();
    expect(concurrent).not.toHaveBeenCalled();
    finish.open();
    expect(await installation).toBe(false);
    expect(await runtime.state(id)).toMatchObject({ active: old, installTask: { stage: "isolation", failed: true } });
    expect(volumes.has(next.version)).toBe(false);
    await runtime.install(next, old, async () => { volumes.add(next.version); });
    expect(await runtime.resolveInstalled(id, old.version)).toEqual(old);
    const restarted = catalog();
    expect(await restarted.resolveInstalled(id)).toEqual(next);
    const checkingThird = gate();
    const finishThird = gate();
    const installingThird = restarted.install(third, next, async (stage) => {
      stage("session");
      checkingThird.open();
      await finishThird.wait;
      throw new Error("probe failed");
    });
    await checkingThird.wait;
    expect(await restarted.rollback(id, old.version)).toBe(false);
    expect(await restarted.resolveInstalled(id)).toEqual(next);
    finishThird.open();
    expect(await installingThird).toBe(false);
    await restarted.rollback(id, old.version);
    expect(await restarted.state(id)).toMatchObject({ active: old, previous: next });
    await restarted.skip(id, next.version);
    const selection = createUpdateState(path);
    expect(selection.read().runtimes?.[id]?.skipped).toEqual([next.version]);
    selection.write((state) => ({ ...state, runtimes: { [id]: { ...state.runtimes?.[id], staging: third } } }));
    volumes.add(third.version);
    const afterCrash = catalog();
    expect(await afterCrash.resolveInstalled(id, third.version)).toBeUndefined();
    await afterCrash.reap();
    expect(await afterCrash.state(id)).toMatchObject({ active: old, installTask: { stage: "interrupted", failed: true } });
    expect(volumes.has(third.version)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
