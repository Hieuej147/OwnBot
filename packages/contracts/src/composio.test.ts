import { describe, expect, test } from "vitest";
import { ComposioToolkitSlugSchema, isConnectorToolName } from "./composio.ts";
import { BeginConnectBodySchema } from "./connections.ts";
import { PolicyRuleMatchSchema } from "./policy.ts";

describe("Composio contracts", () => {
  test.each(["gmail", "github", "google-drive", "slack_v2"])("%s is a toolkit", (slug) => {
    expect(ComposioToolkitSlugSchema.safeParse(slug).success).toBe(true);
  });

  test.each(["composio", "composio_search", "composio-x", "GMAIL", "a__b", "a_", "", "x".repeat(25)])("%s is not a toolkit", (slug) => {
    expect(ComposioToolkitSlugSchema.safeParse(slug).success).toBe(false);
  });

  test("begin takes the connector and app alone: the user and the account never come from a client", () => {
    expect(BeginConnectBodySchema.safeParse({ connectorId: "composio", app: "gmail" }).success).toBe(true);
    expect(BeginConnectBodySchema.safeParse({ connectorId: "composio", app: "gmail", userId: "u" }).success).toBe(false);
    expect(BeginConnectBodySchema.safeParse({ connectorId: "composio", app: "gmail", connectedAccountId: "ca" }).success).toBe(false);
    expect(BeginConnectBodySchema.safeParse({ connectorId: "composio", app: "composio_search" }).success).toBe(false);
    expect(BeginConnectBodySchema.safeParse({ connectorId: "pipedream", app: "gmail" }).success).toBe(false);
  });

  test("a connector tool is an MCP or a Composio tool", () => {
    expect(isConnectorToolName("mcp__docs__search")).toBe(true);
    expect(isConnectorToolName("composio__gmail__GMAIL_SEND")).toBe(true);
    expect(isConnectorToolName("fetch_url")).toBe(false);
  });

  test("a policy rule on toolkits takes only what a toolkit can be", () => {
    expect(PolicyRuleMatchSchema.safeParse({ composioToolkits: ["gmail"] }).success).toBe(true);
    expect(PolicyRuleMatchSchema.safeParse({ composioToolkits: ["composio"] }).success).toBe(false);
  });
});
