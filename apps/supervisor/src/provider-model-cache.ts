import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ProviderIdSchema, type ProviderId } from "../../../packages/contracts/src/providers.ts";
import { ProviderModelsSchema, ProviderSettingSchema, type ProviderModels } from "../../../packages/contracts/src/provider-settings.ts";

export const MODEL_CATALOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Supervisor has no zod of its own, so the entry is built from the contract schemas.
const EntrySchema = ProviderModelsSchema.extend({
  version: ProviderSettingSchema.shape.versions.element.min(1),
  fetchedAt: ProviderSettingSchema.shape.update.unwrap().shape.checkedAt.unwrap().int().nonnegative(),
  models: ProviderModelsSchema,
  offline: ProviderModelsSchema.shape.models.element.shape.isDefault,
}).strict();
type Entry = ReturnType<typeof EntrySchema.parse>;
type Entries = Partial<Record<ProviderId, Entry>>;

function load(file: string): Entries {
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let input: unknown;
  try { input = JSON.parse(contents); } catch { return {}; }
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};

  const entries: Entries = {};
  for (const [key, value] of Object.entries(input)) {
    const id = ProviderIdSchema.safeParse(key);
    if (!id.success) continue;
    const entry = EntrySchema.safeParse(value);
    if (entry.success) entries[id.data] = entry.data;
  }
  return entries;
}

export function createProviderModelCache(file?: string, now: () => number = Date.now) {
  let entries: Entries = file ? load(file) : {};

  function write(next: Entries) {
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
    entries = next;
  }

  return {
    get: (id: ProviderId) => entries[id],
    fresh(id: ProviderId, version: string, offline = false): ProviderModels | undefined {
      const entry = entries[id];
      if (!entry || entry.version !== version || (entry.offline ?? false) !== offline) return;
      const age = now() - entry.fetchedAt;
      if (age >= 0 && age < MODEL_CATALOG_MAX_AGE_MS) return entry.models;
    },
    set(id: ProviderId, version: string, models: ProviderModels, offline = false) {
      const entry = EntrySchema.parse({ version, fetchedAt: now(), models, ...(offline ? { offline } : {}) });
      write({ ...entries, [id]: entry });
    },
    delete(id: ProviderId) {
      if (!entries[id]) return;
      const next = { ...entries };
      delete next[id];
      write(next);
    },
  };
}
