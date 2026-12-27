import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PersonalProviderRow, WorkspaceAccessRow } from "./workspace-providers";

const usage = {
  provider: "kimi", mode: "owner_subscription", dailyRuns: 1, dailyRunLimit: 5, activeRuns: 0,
  concurrentRunLimit: null, resetsAt: "2099-01-01T00:00:00.000Z",
} as const;

test("a member signed out of their own account sees the owner grant they run on, and can still connect", () => {
  const html = renderToStaticMarkup(createElement(PersonalProviderRow, {
    provider: { id: "kimi", name: "Kimi", access: "owner_subscription", personal: "signed_out", ownerUsage: usage },
    changed: async () => {},
  }));
  expect(html).toContain("Owner&#x27;s subscription");
  expect(html).not.toContain("Signed out");
  expect(html).toMatch(/1 of 5 runs today · 0 active · Resets /);
  expect(html).toContain("Use my own account");
});

test("a member's own ready account wins over an owner grant", () => {
  const html = renderToStaticMarkup(createElement(PersonalProviderRow, {
    provider: { id: "codex", name: "Codex", access: "own_sign_in", personal: "ready" },
    changed: async () => {},
  }));
  expect(html).toContain("Signed in");
  expect(html).toContain("Disconnect");
  expect(html).not.toContain("Owner&#x27;s subscription");
});

test("an owner-shared provider shows its access and today's use as secondary text", () => {
  const html = renderToStaticMarkup(createElement(WorkspaceAccessRow, {
    provider: {
      id: "antigravity", name: "Gemini (Antigravity)", access: "owner_api_key",
      ownerUsage: {
        provider: "antigravity", mode: "owner_api_key", dailyRuns: 2, dailyRunLimit: 20, activeRuns: 0,
        concurrentRunLimit: null, resetsAt: "2099-01-01T00:00:00.000Z",
      },
    },
  }));
  const muted = [...html.matchAll(/<(?:span|p) class="text-sm text-muted-foreground">([^<]*)</g)].map(([, text]) => text);
  expect(muted[0]).toBe("Owner&#x27;s API key");
  expect(muted[1]).toMatch(/^2 of 20 runs today · 0 active · Resets /);
});
