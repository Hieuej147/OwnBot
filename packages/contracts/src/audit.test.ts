import { expect, test } from "vitest";
import { AuditQuerySchema, auditOutcome } from "./audit.ts";
test("audit query caps pages and rejects duplicate and unknown filters", () => {
  expect(AuditQuerySchema.parse({ limit: ["100"], tool: ["rename_thread"] })).toMatchObject({ limit: 100, tool: "rename_thread" });
  for (const query of [{ limit: "101" }, { limit: "0" }, { limit: "NaN" }, { outcome: "success" }, { tool: ["a", "b"] }, { userId: "other" }]) expect(AuditQuerySchema.safeParse(query).success).toBe(false);
});
test("audit outcomes distinguish permission from a recorded failure", () => {
  expect(auditOutcome({ eventType: "action.decided", decision: "allow", errorName: null })).toBe("allowed");
  expect(auditOutcome({ eventType: "action.decided", decision: "ask", errorName: null })).toBe("asked");
  expect(auditOutcome({ eventType: "action.rejected", decision: "deny", errorName: null })).toBe("denied");
  expect(auditOutcome({ eventType: "action.failed", decision: "allow", errorName: null })).toBe("failed");
  expect(auditOutcome({ eventType: "mcp.connection_tested", decision: "allow", errorName: "Error" })).toBe("failed");
  expect(auditOutcome({ eventType: "action.observed", decision: "observed", errorName: null })).toBe("observed");
});
