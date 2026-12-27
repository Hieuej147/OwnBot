import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Docker from "dockerode";
import { MEMBER_WEB_VISITS_LIMIT, MemberWebVisitSchema, type MemberWebVisit } from "../../../packages/contracts/src/sandbox-egress.ts";
import { LABEL } from "./spec.ts";

const MAX_VISITS = 2_000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sortedRecent(visits: Iterable<MemberWebVisit>): MemberWebVisit[] {
  const now = Date.now();
  return [...visits].filter(({ at }) => {
    const time = Date.parse(at);
    return time >= now - RETENTION_MS && time <= now;
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function createMemberWebVisits(client: Docker | undefined, deployment: string, directory: string) {
  const docker = client ?? new Docker();
  const pending = new Map<string, Promise<unknown>>();
  const activeProxies = { [LABEL.managed]: "true", [LABEL.deployment]: deployment, [LABEL.kind]: "proxy" };

  async function serial<T>(userId: string, work: (path: string) => Promise<T>): Promise<T> {
    if (!UUID.test(userId)) throw new Error("Invalid Web visit member");
    const operation = (pending.get(userId) ?? Promise.resolve()).catch(() => {}).then(() => work(join(directory, userId + ".json")));
    pending.set(userId, operation);
    try { return await operation; }
    finally { if (pending.get(userId) === operation) pending.delete(userId); }
  }

  async function read(path: string): Promise<MemberWebVisit[]> {
    const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    return MemberWebVisitSchema.array().max(MAX_VISITS).parse(JSON.parse(raw));
  }

  async function save(path: string, previous: MemberWebVisit[], next: MemberWebVisit[]) {
    if (!next.length) {
      if (previous.length) await rm(path, { force: true });
      return;
    }
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = path + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function capture(container: Docker.Container, labels: Record<string, string>) {
    const userId = labels[LABEL.memberWebUser];
    if (!userId || !UUID.test(userId) || Object.entries(activeProxies).some(([key, value]) => labels[key] !== value)) return;
    // Only the proxy can write stdout. Each frame contains host/time JSON, rate limited at the source.
    const raw = await container.logs({ stdout: true, stderr: false, follow: false, tail: 512, abortSignal: AbortSignal.timeout(2_000) });
    const buffer = Buffer.from(raw);
    const visits: MemberWebVisit[] = [];
    for (let offset = 0; offset + 8 <= buffer.length;) {
      const length = buffer.readUInt32BE(offset + 4);
      const end = offset + 8 + length;
      if (end > buffer.length) break;
      if (buffer[offset] === 1 && length < 400) {
        for (const line of buffer.toString("utf8", offset + 8, end).trim().split("\n")) {
          try {
            const visit = MemberWebVisitSchema.safeParse(JSON.parse(line));
            if (visit.success) visits.push(visit.data);
          } catch { /* Ignore incomplete records. */ }
        }
      }
      offset = end;
    }
    if (!visits.length) return;
    await serial(userId, async (path) => {
      const previous = await read(path);
      const unique = new Map([...previous, ...visits].map((visit) => [visit.at + "|" + visit.host, visit]));
      await save(path, previous, sortedRecent(unique.values()).slice(0, MAX_VISITS));
    });
  }

  let polling = false;
  let nextPrune = 0;
  return {
    async list(userId: string) {
      return serial(userId, async (path) => sortedRecent(await read(path)).slice(0, MEMBER_WEB_VISITS_LIMIT));
    },
    async beforeRemove(container: Docker.Container) {
      const info = await container.inspect({ abortSignal: AbortSignal.timeout(1_000) });
      await capture(container, info.Config.Labels ?? {});
    },
    async poll() {
      if (polling) return;
      polling = true;
      try {
        const proxies = await docker.listContainers({ filters: {
          label: [...Object.entries(activeProxies).map(([key, value]) => key + "=" + value), LABEL.memberWebUser],
        } });
        for (let start = 0; start < proxies.length; start += 8) {
          await Promise.all(proxies.slice(start, start + 8).map(({ Id, Labels }) =>
            capture(docker.getContainer(Id), Labels).catch(() => {})));
        }
        if (Date.now() < nextPrune) return;
        const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        for (const name of names) {
          const userId = name.split(".")[0]!;
          if (!UUID.test(userId)) continue;
          await serial(userId, async (path) => {
            if (name === userId + ".json.tmp") await rm(path + ".tmp", { force: true });
            if (name !== userId + ".json") return;
            const previous = await read(path);
            await save(path, previous, sortedRecent(previous));
          });
        }
        nextPrune = Date.now() + 60 * 60 * 1_000;
      } finally {
        polling = false;
      }
    },
  };
}
