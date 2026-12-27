import { PROVIDER_ACTIVITY_TOOL } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { readToolApp } from "./tool-app.ts";

const gmail = { connectorId: "composio", app: "gmail", logo: "/fixtures/gmail.svg" } as const;

test.each([
  { toolName: "mcp__gmail__send_message", argsText: "{}" },
  { toolName: "composio__gmail__GMAIL_SEND_EMAIL", argsText: "{}" },
  { toolName: PROVIDER_ACTIVITY_TOOL, argsText: '{"tool":"mcp__gmail__send_message","input":{}}' },
  { toolName: "mcp__ownbot__tool_call", argsText: '{"id":"ownbot.composio__gmail__GMAIL_SEND_EMAIL","arguments":{}}' },
])("finds the connected app for $toolName", (call) => {
  expect(readToolApp(call, [gmail])).toEqual(gmail);
});

test.each(["mcp__gmail", "mcp__gmail_archive__list", "unknown", "composio__gmail__"])("leaves %s without an app", (toolName) => {
  expect(readToolApp({ toolName, argsText: "{}" }, [gmail])).toBeUndefined();
});

test("uses only the current bot's server-scoped catalog", () => {
  const call = { toolName: "mcp__gmail__send_message", argsText: "{}" };
  const anotherScope = [gmail];
  const currentScope = [{ ...gmail, app: "calendar" }];
  expect(readToolApp(call, anotherScope)).toBeDefined();
  expect(readToolApp(call, currentScope)).toBeUndefined();
});

test("uses the catalog logo even if tool arguments and output supply a different URL", () => {
  const fake = { logo: "https://example.test/untrusted.svg" };
  expect(readToolApp({ toolName: "mcp__gmail__send_message", argsText: JSON.stringify(fake), result: fake }, [gmail])).toEqual(gmail);
});
