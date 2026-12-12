import { describe, expect, test } from "vitest";
import { alwaysAllow, alwaysAllowRule, composioToolLabel, mcpToolLabel, secretRequestSummary, storedToolError, toolCardState, toolResultText, type ToolCardInput } from "./tool-card";

const NOW = Date.parse("2026-10-19T12:00:00.000Z");
const LATER = "2026-10-20T12:00:00.000Z";
const EARLIER = "2026-10-19T11:59:59.000Z";

const state = (input: Partial<ToolCardInput>) =>
  toolCardState({ status: { type: "complete" }, now: NOW, ...input });

describe("toolCardState", () => {
  test("a call whose arguments stream or whose tool runs is running", () => {
    expect(state({ status: { type: "running" } })).toBe("running");
    // Approved: the resumed run executes it; the result arrives on this card.
    expect(state({ approval: { approved: true } })).toBe("running");
  });

  test("an approval nobody answered waits, until its interrupt is past expiresAt", () => {
    const waiting = { approval: {}, status: { type: "requires-action" } } as const;
    expect(state({ ...waiting, expiresAt: LATER })).toBe("waiting");
    expect(state({ ...waiting, expiresAt: EARLIER })).toBe("expired");
    expect(state({ ...waiting, expiresAt: new Date(NOW).toISOString() })).toBe("expired");
    expect(state({ ...waiting })).toBe("waiting");
    expect(state({ approval: { resolution: "expired" } })).toBe("expired");
  });

  test("live, the settled approval tells rejected and cancelled, whatever result followed", () => {
    expect(state({ approval: { approved: false } })).toBe("rejected");
    expect(state({ approval: { approved: false }, result: "The user rejected this action.", isError: false })).toBe("rejected");
    expect(state({ approval: { resolution: "cancelled" }, result: "The user cancelled this action." })).toBe("cancelled");
  });

  test("after a reload, the stored error code does", () => {
    expect(state({ result: "The user rejected this action.", isError: true, artifact: { error: "rejected" } })).toBe("rejected");
    expect(state({ result: "The user cancelled this action.", isError: true, artifact: { error: "cancelled" } })).toBe("cancelled");
    expect(state({ result: "tool failed", isError: true, artifact: { error: "failed" } })).toBe("failed");
    expect(state({ result: "invalid arguments", isError: true, artifact: { error: "invalid_arguments" } })).toBe("failed");
  });

  test("live, the error code noted for the result makes it failed, though react-ag-ui says isError false", () => {
    expect(state({ result: "tool failed", isError: false, liveError: "failed" })).toBe("failed");
    expect(state({ result: "refused", isError: false, liveError: "refused" })).toBe("failed");
    expect(state({ result: '{"iso":"2026', isError: false, liveError: "truncated" })).toBe("done");
    expect(state({ result: { title: "x" }, isError: false })).toBe("done");
  });

  test("a result is done, a truncated one too", () => {
    expect(state({ result: { title: "Kế hoạch 🚀" } })).toBe("done");
    expect(state({ result: { title: "x" }, approval: { approved: true } })).toBe("done");
    expect(state({ result: '{"iso":"2026', isError: true, artifact: { error: "truncated" } })).toBe("done");
  });

  test("a run waiting on an interrupt this card cannot answer still reads as waiting", () => {
    expect(state({ status: { type: "requires-action" } })).toBe("waiting");
  });

  test("no result once the run is over: did not run", () => {
    expect(state({ status: { type: "complete" } })).toBe("stopped");
    expect(state({ status: { type: "incomplete" } })).toBe("stopped");
  });
});

describe("storedToolError and toolResultText", () => {
  test("reads only a string error from the artifact", () => {
    expect(storedToolError({ error: "rejected" })).toBe("rejected");
    expect(storedToolError({ error: 1 })).toBeUndefined();
    expect(storedToolError(null)).toBeUndefined();
    expect(storedToolError("rejected")).toBeUndefined();
  });

  test("shows a string as is and anything else as JSON text, markup included as text", () => {
    expect(toolResultText("<b>hi</b>")).toBe("<b>hi</b>");
    expect(toolResultText({ iso: "2026-10-19T12:00:00Z", timeZone: "UTC" })).toBe(
      '{\n  "iso": "2026-10-19T12:00:00Z",\n  "timeZone": "UTC"\n}',
    );
    expect(toolResultText(null)).toBe("null");
    expect(toolResultText(undefined)).toBe("undefined");
  });
});

describe("alwaysAllow", () => {
  test("an external agent's approval cannot create an OwnBot allow rule", () => {
    expect(alwaysAllowRule({ name: "run_command", arguments: '{"command":"ls"}' }, { remoteApproval: true })).toBeUndefined();
  });

  test("saves the rule, then approves the call", async () => {
    const order: string[] = [];
    const outcome = await alwaysAllow({
      saveRule: async () => void order.push("save"),
      approve: async () => void order.push("approve"),
    });
    expect(outcome).toBe("done");
    expect(order).toEqual(["save", "approve"]);
  });

  test("a rule that could not be saved approves nothing", async () => {
    let approved = false;
    const outcome = await alwaysAllow({
      saveRule: () => Promise.reject(new Error("POST failed: 500")),
      approve: async () => {
        approved = true;
      },
    });
    expect(outcome).toBe("not_saved");
    expect(approved).toBe(false);
  });

  test("a saved rule whose answer was not sent says so", async () => {
    const outcome = await alwaysAllow({
      saveRule: async () => {},
      approve: () => Promise.reject(new Error("offline")),
    });
    expect(outcome).toBe("not_sent");
  });
});

describe("composioToolLabel", () => {
  const short = "composio__github__GITHUB_ACTIVITY_LIS_a1b2c3";
  const slug = "GITHUB_ACTIVITY_LIST_REPOSITORIES_STARRED";

  test("splits the name when nothing else is known", () => {
    expect(composioToolLabel("composio__gmail__GMAIL_SEND")).toEqual({ toolkit: "gmail", tool: "GMAIL_SEND" });
    expect(composioToolLabel(short, { result: "cut json" })).toEqual({ toolkit: "github", tool: "GITHUB_ACTIVITY_LIS_a1b2c3" });
  });

  test("shows the original slug from the approval or the result", () => {
    expect(composioToolLabel(short, { approvalMetadata: { ownbot: { originalToolName: slug } } })).toEqual({ toolkit: "github", tool: slug });
    expect(composioToolLabel(short, { result: { tool: slug, data: {} } })).toEqual({ toolkit: "github", tool: slug });
  });

  test.each(["get_current_time", "mcp__docs__x", "composio__gmail", "composio____x", "composio__gmail__"])("%s is not a Composio tool", (name) => {
    expect(composioToolLabel(name)).toBeUndefined();
  });
});

describe("mcpToolLabel", () => {
  test("splits an MCP name at the end of its slug; the tool may hold more of the separator", () => {
    expect(mcpToolLabel("mcp__docs__search")).toEqual({ server: "docs", tool: "search" });
    expect(mcpToolLabel("mcp__a_b-c__do__it")).toEqual({ server: "a_b-c", tool: "do__it" });
  });

  test.each(["get_current_time", "mcp__docs", "mcp____x", "mcp__docs__", "connectors_execute_tool"])("%s is not an MCP tool name", (name) => {
    expect(mcpToolLabel(name)).toBeUndefined();
  });
});

test("the approval for a saved key shows everything the bot will send", () => {
  const call = { name: "inventory", method: "POST", url: "https://api.example.test/items" };
  expect(secretRequestSummary(JSON.stringify(call))).toBe("inventory\nPOST https://api.example.test/items");
  expect(secretRequestSummary(JSON.stringify({ ...call, headers: { "x-team": "north" }, body: { type: "json", value: { count: 2 } } })))
    .toBe('inventory\nPOST https://api.example.test/items\nx-team: north\n\n{\n  "count": 2\n}');
  expect(secretRequestSummary(JSON.stringify({ ...call, body: { type: "text", value: "Remove item 4" } }))).toContain("Remove item 4");
  expect(secretRequestSummary("{")).toBeUndefined();
});
