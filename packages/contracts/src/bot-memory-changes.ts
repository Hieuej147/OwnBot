import {
  type BotMemoryChange,
  type BotMemoryInclusion,
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  essentialMemoryBytes,
} from "./bot-memories.ts";

/** One memory as the rules see it; `version` is its updated_at (ms), null for one added this turn. */
export interface MemoryState {
  id: string;
  text: string;
  inclusion: BotMemoryInclusion;
  site: string | null;
  userControlled: boolean;
  version: number | null;
}

/**
 * Memory edits take effect when the run completes. `baseVersion` identifies the version
 * the bot edited so a newer change by the person takes precedence.
 */
export type StagedMemoryChange =
  | { action: "add"; memoryId: string; text: string; inclusion?: BotMemoryInclusion | undefined; site?: string | null | undefined }
  | { action: "edit"; memoryId: string; baseVersion: number | null; text?: string | undefined; inclusion?: BotMemoryInclusion | undefined; site?: string | null | undefined }
  | { action: "forget"; memoryId: string; baseVersion: number | null };

/** Why a change did not apply; "applied" when it did. */
export type MemoryChangeStatus = "applied" | "duplicate" | "limit" | "not_found" | "user_controlled" | "changed";

export interface AppliedMemoryChanges {
  /** The memories after the changes, in their original order, added ones last. */
  memories: MemoryState[];
  /** One status per change, in order. */
  statuses: MemoryChangeStatus[];
  /** The net change, in the order the memories were first touched. */
  changes: BotMemoryChange[];
  /** Ids of memories added this turn (still present). */
  added: Set<string>;
  /** Ids of existing memories edited this turn (still present). */
  edited: Set<string>;
  /** Ids of existing memories forgotten this turn. */
  forgotten: Set<string>;
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function fitsEssential(memories: readonly MemoryState[], text: string, replacing?: string): boolean {
  const essential = memories.filter((memory) => memory.inclusion === "essential" && memory.id !== replacing).map((memory) => memory.text);
  return essentialMemoryBytes([...essential, text]) <= ESSENTIAL_MEMORY_BUDGET_BYTES;
}

/**
 * Applies the bot's changes to its memories, by the same rules at the call and at the commit:
 * one text once (ignoring case), at most `limit` memories, essential only within the budget (a new
 * one asking for essential beyond it is searchable instead), never a memory the person controls,
 * and never over the person's newer edit.
 */
export function applyMemoryChanges(current: readonly MemoryState[], staged: readonly StagedMemoryChange[], limit: number): AppliedMemoryChanges {
  let memories = current.map((memory) => ({ ...memory }));
  const statuses: MemoryChangeStatus[] = [];
  const net = new Map<string, BotMemoryChange>();
  const added = new Set<string>();
  const edited = new Set<string>();
  const forgotten = new Set<string>();
  for (const change of staged) {
    if (change.action === "add") {
      const text = change.text.trim();
      if (memories.some((memory) => memory.id === change.memoryId || sameText(memory.text, text))) { statuses.push("duplicate"); continue; }
      if (memories.length >= limit) { statuses.push("limit"); continue; }
      const fits = fitsEssential(memories, text);
      const inclusion = change.inclusion === "searchable" || !fits ? "searchable" : "essential";
      memories.push({ id: change.memoryId, text, inclusion, site: change.site ?? null, userControlled: false, version: null });
      added.add(change.memoryId);
      net.set(change.memoryId, { action: "added", memoryId: change.memoryId, text });
      statuses.push("applied");
      continue;
    }
    const target = memories.find((memory) => memory.id === change.memoryId);
    if (!target) { statuses.push("not_found"); continue; }
    if (target.userControlled) { statuses.push("user_controlled"); continue; }
    if (!added.has(target.id) && target.version !== change.baseVersion) { statuses.push("changed"); continue; }
    if (change.action === "forget") {
      memories = memories.filter((memory) => memory.id !== target.id);
      if (added.delete(target.id)) net.delete(target.id);
      else {
        edited.delete(target.id);
        forgotten.add(target.id);
        net.set(target.id, { action: "forgotten", memoryId: target.id, text: target.text });
      }
      statuses.push("applied");
      continue;
    }
    const text = change.text?.trim() ?? target.text;
    if (memories.some((memory) => memory.id !== target.id && sameText(memory.text, text))) { statuses.push("duplicate"); continue; }
    let inclusion = change.inclusion ?? target.inclusion;
    // A metadata edit can keep an already stored fact at its current inclusion.
    if (inclusion === "essential" && (target.inclusion !== "essential" || text !== target.text)
      && !fitsEssential(memories, text, target.id)) inclusion = "searchable";
    Object.assign(target, { text, inclusion, site: change.site === undefined ? target.site : change.site });
    if (added.has(target.id)) net.set(target.id, { action: "added", memoryId: target.id, text });
    else {
      edited.add(target.id);
      net.set(target.id, { action: "updated", memoryId: target.id, text });
    }
    statuses.push("applied");
  }
  return { memories, statuses, changes: [...net.values()], added, edited, forgotten };
}
