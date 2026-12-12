import { expect, test } from "vitest";
import type { BotMemory } from "@ownbot/contracts";
import { ApiError } from "../../api/client";
import { memoryErrorText, memoryOriginText, sortMemories, withMemory } from "./memories";

const memory = (id: number, fields: Partial<BotMemory> = {}): BotMemory => ({
  id: `40000000-0000-4000-8000-${String(id).padStart(12, "0")}`, text: `Fact ${id}`, origin: "automatic", inclusion: "essential",
  userControlled: false, site: null, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: `2026-11-0${id}T00:00:00.000Z`, ...fields,
});

test("essential memories come first, each kind newest first; a saved memory replaces its old copy", () => {
  const list = [memory(1, { inclusion: "searchable" }), memory(2), memory(3), memory(4, { inclusion: "searchable" })];
  expect(sortMemories(list).map((entry) => entry.text)).toEqual(["Fact 3", "Fact 2", "Fact 4", "Fact 1"]);
  const changed = withMemory(list, { ...memory(2), inclusion: "searchable", updatedAt: "2026-11-09T00:00:00.000Z" });
  expect(changed.map((entry) => entry.text)).toEqual(["Fact 3", "Fact 2", "Fact 4", "Fact 1"]);
  expect(changed).toHaveLength(4);
  expect(changed[1]!.inclusion).toBe("searchable");
});

test("where a memory came from", () => {
  expect(memoryOriginText(memory(1, { origin: "manual", userControlled: true }))).toBe("Added by you");
  expect(memoryOriginText(memory(1))).toBe("Saved by the bot");
  expect(memoryOriginText(memory(1, { userControlled: true }))).toBe("Saved by the bot, changed by you");
  expect(memoryOriginText(memory(1, { origin: "review" }))).toBe("Saved by a memory review");
});

test("each refusal of the server reads as what the person can do", () => {
  const refused = (status: number, error?: string) => new ApiError("x", status, error ? { error } : null);
  expect(memoryErrorText(refused(409, "memory_limit"), 64)).toBe("This bot keeps at most 64 memories. Delete one or raise the limit.");
  expect(memoryErrorText(refused(409, "memory_duplicate"), 64)).toBe("This bot already remembers that.");
  expect(memoryErrorText(refused(409, "essential_budget"), 64)).toContain("Essential memories are full");
  expect(memoryErrorText(refused(409, "bot_archived"), 64)).toContain("archived");
  expect(memoryErrorText(refused(404, "not_found"), 64)).toContain("no longer exists");
  expect(memoryErrorText(refused(400), 64)).toContain("up to 500 characters");
  expect(memoryErrorText(new Error("network"), 64)).toBe("Could not save the memory. Try again.");
});
