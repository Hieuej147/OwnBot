import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { WorkspaceAccessRow } from "./workspace-providers";

test("an owner-shared provider shows its access and today's use as secondary text", () => {
  const html = renderToStaticMarkup(createElement(WorkspaceAccessRow, {
    provider: {
      id: "claude", name: "Claude Code", access: "owner_api_key",
      ownerUsage: {
        provider: "claude", mode: "owner_api_key", dailyRuns: 2, dailyRunLimit: 20, activeRuns: 0,
        concurrentRunLimit: null, resetsAt: "2099-01-01T00:00:00.000Z",
      },
    },
  }));
  const muted = [...html.matchAll(/<(?:span|p) class="text-sm text-muted-foreground">([^<]*)</g)].map(([, text]) => text);
  expect(muted[0]).toBe("Owner-shared API key");
  expect(muted[1]).toMatch(/^2 of 20 runs today · 0 active · Resets /);
});
