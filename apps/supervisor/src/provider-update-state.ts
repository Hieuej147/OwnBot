import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ProviderIdSchema, type ProviderId } from "../../../packages/contracts/src/providers.ts";
import { ProviderSettingSchema, type ProviderSetting } from "../../../packages/contracts/src/provider-settings.ts";
import { readReleaseCoordinates, readUpstreamRelease, type ReleaseCoordinates, type UpstreamRelease } from "./provider-upstream.ts";

interface Check {
  triedAt: number;
  retryAt?: number;
  checkedAt?: number;
  error?: true;
  unverified?: true;
  candidate?: UpstreamRelease;
}

interface UpdateState {
  enabled?: boolean;
  checks: Partial<Record<ProviderId, Check>>;
  runtimes?: Partial<Record<ProviderId, RuntimeSelection>>;
}

export type InstallStage = NonNullable<ProviderSetting["installTask"]>["stage"];
export interface RuntimeSelection {
  active?: ReleaseCoordinates;
  previous?: ReleaseCoordinates;
  retained?: Array<{ release: ReleaseCoordinates; since: number }>;
  skipped?: string[];
  staging?: ReleaseCoordinates;
  failed?: InstallStage;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid provider update state");
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Invalid provider update time");
  return value;
}

function optional<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

function keyed<T>(value: unknown, parse: (id: ProviderId, entry: Record<string, unknown>) => T): Partial<Record<ProviderId, T>> {
  const result: Partial<Record<ProviderId, T>> = {};
  for (const [key, entry] of Object.entries(optional(() => object(value)) ?? {})) {
    const id = ProviderIdSchema.safeParse(key);
    if (!id.success) continue;
    const decoded = optional(() => parse(id.data, object(entry)));
    if (decoded !== undefined) result[id.data] = decoded;
  }
  return result;
}

const stageSchema = ProviderSettingSchema.shape.installTask.unwrap().shape.stage;

function decode(input: unknown): UpdateState {
  const value = object(input);
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
    checks: keyed(value.checks, (id, check) => ({
      triedAt: timestamp(check.triedAt),
      retryAt: check.retryAt === undefined ? undefined : timestamp(check.retryAt),
      checkedAt: check.checkedAt === undefined ? undefined : timestamp(check.checkedAt),
      error: check.error === true ? true : undefined,
      unverified: check.unverified === true ? true : undefined,
      candidate: check.candidate === undefined ? undefined : readUpstreamRelease(id, check.candidate),
    })),
    runtimes: value.runtimes === undefined ? undefined : keyed(value.runtimes, (id, selection) => ({
      active: optional(() => readReleaseCoordinates(id, selection.active)),
      previous: optional(() => readReleaseCoordinates(id, selection.previous)),
      staging: optional(() => readReleaseCoordinates(id, selection.staging)),
      retained: Array.isArray(selection.retained) ? selection.retained.flatMap((entry: unknown) => {
        const decoded = optional(() => {
          const item = object(entry);
          return { release: readReleaseCoordinates(id, item.release), since: timestamp(item.since) };
        });
        return decoded ? [decoded] : [];
      }) : undefined,
      skipped: Array.isArray(selection.skipped) ? selection.skipped.filter((version): version is string =>
        typeof version === "string" && version.length <= 80 && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(version)) : undefined,
      failed: stageSchema.safeParse(selection.failed).data,
    })),
  };
}

export function createUpdateState(file?: string) {
  let value: UpdateState = { checks: {} };
  if (file) {
    try {
      const contents = readFileSync(file, "utf8");
      try {
        value = decode(JSON.parse(contents));
      } catch {
        // Start from the lock pins if the journal itself is unreadable.
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return {
    read: () => value,
    write(update: (state: UpdateState) => UpdateState) {
      const next = decode(update(value));
      if (file) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temporary, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
          renameSync(temporary, file);
        } finally {
          rmSync(temporary, { force: true });
        }
      }
      value = next;
    },
  };
}

export type UpdateStateStore = ReturnType<typeof createUpdateState>;
