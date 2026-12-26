import { expect, test } from "vitest";
import { browserStepDetails, browserSummary, groupBrowserSteps } from "./browser-activity.ts";
import { readToolName } from "./tool-name.ts";
import { asText, forDisplay } from "./tool-result.ts";
import { formatElapsed, traceDuration } from "./trace-timing.ts";

test.each([
  ["my_custom_tool", { label: "my_custom_tool" }],
  ["mcp__notes__searchNotes", { label: "Search notes" }],
  ["mcp__routines__create_routine", { label: "Create routine" }],
  ["mcp__posts__post_message", { label: "Post message", detail: "posts" }],
  ["mcp__google-drive__list_google_drive_items", { label: "List google drive items" }],
  ["mcp__google_drive__list_google_shared_drive_items", { label: "List google shared drive items", detail: "google_drive" }],
  ["mcp__notes__read_notebooks", { label: "Read notebooks", detail: "notes" }],
])("humanises %s using entire words after the verb", (name, expected) => {
  expect(readToolName(name)).toEqual(expected);
});

test("unwraps JSON strings and preserves Markdown plus metadata", () => {
  const markdown = "# Result\n\nA \"quoted\" value.";
  expect(asText(JSON.stringify(markdown))).toBe(markdown);
  expect(asText('  "unclosed')).toBe('  "unclosed');
  expect(forDisplay(JSON.stringify({ short: "# Small", body: markdown, count: 1 })))
    .toBe(`${markdown}\n\n\`\`\`json\n{\n  "short": "# Small",\n  "count": 1\n}\n\`\`\``);
  expect(forDisplay(JSON.stringify({ body: markdown }))).toBe(markdown);
  expect(forDisplay('[{"ok":true}]')).toBe('\`\`\`json\n[\n  {\n    "ok": true\n  }\n]\n\`\`\`');
  expect(forDisplay("  {incomplete")).toBe("{incomplete");
});

test("folds adjacent browser calls and counts successful navigations and issues", () => {
  const steps = [
    { toolName: "browser_navigate", argsText: '{"url":"https://example.test/a"}', result: '{"ok":true,"url":"https://example.test/b","title":"New page"}' },
    { toolName: "computer_click", argsText: "{}", result: 'Error: click failed' },
    { toolName: "browser_act", argsText: "{}", approval: { approved: undefined } },
    { toolName: "browser_snapshot", argsText: "{}" },
  ];
  const grouped = groupBrowserSteps(steps, (step) => browserStepDetails(step));
  expect(grouped.map(({ kind }) => kind)).toEqual(["browser", "step", "browser"]);
  expect(browserStepDetails(steps[0]!)?.href).toBe("https://example.test/b");
  const details = steps.flatMap((step) => browserStepDetails(step) ?? []);
  expect(browserSummary(details, true)).toEqual({ label: "Browsing…", detail: "1 issue", running: true });
  expect(browserSummary(details, false)).toEqual({ label: "Browsed 1 page", detail: "1 issue", running: false });
  expect(browserSummary(details.slice(1), false).label).toBe("Browser activity");
  expect(browserStepDetails({ toolName: "browser_navigate", argsText: '{"url":"javascript:alert(1)"}' })?.href).toBeUndefined();
  expect(groupBrowserSteps(steps.slice(0, 2), browserStepDetails, (step) => step === steps[1])).toHaveLength(2);
});

test("formats elapsed time and uses recorded tool and reasoning timing", () => {
  expect(formatElapsed(61_200)).toBe("1m 01s");
  expect(traceDuration({ startedAt: 1000, completedAt: 1850 }, false, 99_000)).toBe("1s");
  expect(traceDuration({ startedAt: 1000 }, true, 3600)).toBe("3s");
  expect(traceDuration({ startedAt: 1000 }, true, 900)).toBe("0s");
  expect(traceDuration({ startedAt: 1000 }, false, 3600)).toBeUndefined();
  expect(traceDuration(undefined, false, 3600)).toBeUndefined();
});
