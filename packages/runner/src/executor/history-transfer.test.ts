import { expect, test } from "vitest";
import { buildHistoryTransfer } from "./history-transfer.ts";

test("history transfer is empty without visible prior messages", () => {
  expect(buildHistoryTransfer([], ["read_file"])).toBe("");
  expect(buildHistoryTransfer([{ id: "tool", role: "tool", text: "tool output" }])).toBe("");
  expect(buildHistoryTransfer([{ id: "setup", role: "user", text: "First-run setup", setup: true }])).toBe("");
});

test("history transfer keeps both ends of a large message and redacts secrets", () => {
  const packet = buildHistoryTransfer([
    { id: "large", role: "user", text: `Opening Bearer confidential-value ${"🚀".repeat(13_001)} Final request` },
    { id: "reply", role: "assistant", text: "Latest reply" },
  ]);
  expect(packet).toContain('user (messageId "large"):\nOpening Bearer [redacted]');
  expect(packet).toContain("Final request");
  expect(packet).toContain("Latest reply");
  expect(packet).not.toContain("confidential-value");
  expect(Buffer.from(packet).toString()).toBe(packet);
});

test("history transfer budgets include section headings, separators and IDs", () => {
  const packet = buildHistoryTransfer(
    Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, role: "user", text: `${i} ${"a".repeat(900)}` })),
    Array.from({ length: 100 }, (_, i) => `Call ${i} ${"s".repeat(100)}`),
  );
  const older = packet.indexOf("\n\nOlder excerpts");
  const recent = packet.indexOf("\n\nRecent messages");
  const steps = packet.indexOf("\n\nWorking steps");
  expect(older).toBeGreaterThan(0);
  expect(older).toBeLessThanOrEqual(2_000);
  expect(recent - older).toBeGreaterThan(3_500);
  expect(recent - older).toBeLessThanOrEqual(4_000);
  expect(steps - recent).toBeGreaterThan(23_000);
  expect(steps - recent).toBeLessThanOrEqual(24_000);
  expect(packet.length - steps).toBeGreaterThan(1_500);
  expect(packet.length - steps).toBeLessThanOrEqual(2_000);
  expect(packet.length).toBeLessThanOrEqual(32_000);
  expect(packet).toContain('messageId "m99"');
  expect(packet).toContain("Call 99");
  expect(packet).not.toContain('messageId "m0"');
});
