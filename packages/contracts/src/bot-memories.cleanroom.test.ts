import { expect, test } from "vitest";
import { BotMemorySchema, CreateBotMemoryBodySchema, DEFAULT_MEMORY_REVIEW_INTERVAL, MemoryReviewIntervalSchema, UpdateBotMemoryBodySchema, essentialMemoryBytes } from "./bot-memories.ts";

test("memory writes keep intent and normalize site addresses", () => {
  expect(CreateBotMemoryBodySchema.parse({ text: "Mở bản nháp", site: "https://WWW.Example.test/reports", inclusion: "searchable" }))
    .toEqual({ text: "Mở bản nháp", site: "example.test", inclusion: "searchable" });
  expect(UpdateBotMemoryBodySchema.parse({ site: null })).toEqual({ site: null });
  for (const input of [{}, { text: "  " }, { text: "x\0y" }, { site: "relative" }]) {
    expect(UpdateBotMemoryBodySchema.safeParse(input).success).toBe(false);
  }
});

test("reads validate stored metadata independently of the new-entry budget", () => {
  const row = {
    id: crypto.randomUUID(), text: "文".repeat(1024), site: null, origin: "manual", inclusion: "essential",
    userControlled: true, createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z",
  };
  expect(BotMemorySchema.parse(row)).toEqual(row);
  expect(MemoryReviewIntervalSchema.safeParse(DEFAULT_MEMORY_REVIEW_INTERVAL).success).toBe(true);
  expect(MemoryReviewIntervalSchema.safeParse(0).success).toBe(true);
  expect(MemoryReviewIntervalSchema.safeParse(-1).success).toBe(false);
});

test("essential memory accounting includes the serialization cost of Unicode and quotes", () => {
  expect(essentialMemoryBytes(["🌱", '"'])).toBeGreaterThan(essentialMemoryBytes(["a", "b"]));
});
