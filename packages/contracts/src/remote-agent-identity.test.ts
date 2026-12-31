import { expect, test } from "vitest";
import { BOT_DESCRIPTION_MAX_LENGTH, BOT_NAME_MAX_LENGTH, CreateBotBodySchema, RemoteAgentTestResultSchema } from "./bots.ts";

const passed = (identity: object) => RemoteAgentTestResultSchema.safeParse({ ok: true, events: ["RUN_STARTED"], identity });

test("a connection test identity is length-limited plain text", () => {
  expect(passed({ name: "Ledger Agent", description: "Tracks expenses.", version: "1.0" }).success).toBe(true);
  expect(passed({ name: "x".repeat(BOT_NAME_MAX_LENGTH + 1) }).success).toBe(false);
  expect(passed({ description: "x".repeat(BOT_DESCRIPTION_MAX_LENGTH + 1) }).success).toBe(false);
  for (const name of ["Ledger\nAgent", "Ledger\u0000", "Ledger\u202eAgent", "Ledger\u0007"]) {
    expect(passed({ name }).success, JSON.stringify(name)).toBe(false);
    expect(passed({ description: name }).success, JSON.stringify(name)).toBe(false);
  }
  // Multilingual text is plain text.
  expect(passed({ name: "Trợ lý kế toán", description: "経費を記録します。" }).success).toBe(true);
  expect(passed({ name: "Ledger", avatar: "https://agent.example/a.png" }).success).toBe(false);
});

test("an identity read from the agent creates a remote bot through the same body rules", () => {
  const runtime = { kind: "agui_remote", endpointUrl: "https://agent.example/" };
  expect(CreateBotBodySchema.safeParse({ name: "Ledger Agent", description: "Tracks expenses.", runtime, skillIds: [] }).success).toBe(true);
  expect(CreateBotBodySchema.safeParse({ name: "x".repeat(BOT_NAME_MAX_LENGTH + 1), runtime }).success).toBe(false);
});
