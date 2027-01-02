import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { GatewayProviderRow, GatewaySignInPanel, PersonalProviderRow, WorkspaceAccessRow } from "./workspace-providers";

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
        dailyTokens: 200, dailyTokenLimit: 500, dailyCostUsd: 0.25, dailyCostLimitUsd: 1,
        concurrentRunLimit: null, resetsAt: "2099-01-01T00:00:00.000Z",
      },
    },
  }));
  const muted = [...html.matchAll(/<(?:span|p) class="text-sm text-muted-foreground">([^<]*)</g)].map(([, text]) => text);
  expect(muted[0]).toBe("Owner&#x27;s API key");
  expect(muted[1]).toMatch(/^2 of 20 runs today · 0 active · 200 of 500 tokens · \$0\.25 of \$1\.00 daily cost · Resets /);
});

test("the Codex connection panel shows the provider link and a copyable device code", () => {
  const html = renderToStaticMarkup(createElement(GatewaySignInPanel, {
    flow: { id: crypto.randomUUID(), state: "connecting", expiresAt: Date.now() + 1000,
      challenge: { kind: "device", url: "https://auth.openai.com/codex/device", code: "FIXTURE-123" } },
    pending: false, submit: () => {},
  }));
  expect(html).toContain('href="https://auth.openai.com/codex/device"');
  expect(html).toContain("FIXTURE-123");
  expect(html).toContain("Copy code");
  expect(html).not.toContain("Claude setup token");
});

test("the Claude challenge opens a password input for setup tokens", () => {
  const html = renderToStaticMarkup(createElement(GatewaySignInPanel, {
    flow: { id: crypto.randomUUID(), state: "connecting", expiresAt: Date.now() + 1000,
      challenge: { kind: "claude_setup_token", publicKey: "Zml4dHVyZQ==" }, nonce: "a".repeat(64) },
    pending: false, submit: () => {},
  }));
  expect(html).toContain("claude setup-token");
  expect(html).toContain('type="password"');
  expect(html).toContain("Connect Claude");
  expect(html).not.toContain("Zml4dHVyZQ==");
});

test.each([
  ["ready", false, "Ready", "Disconnect"],
  ["connecting", true, "Connecting", "Resume sign-in"],
  ["needs_reconnect", true, "Needs reconnect", "Connect"],
  ["not_connected", true, "Not connected", "Connect"],
] as const)("gateway status %s shows the account action", (state, canConnect, label, action) => {
  const html = renderToStaticMarkup(createElement(GatewayProviderRow, {
    provider: { id: "claude", name: "Claude", access: "own_sign_in", gatewaySignIn: { state, canConnect } },
    changed: async () => {},
  }));
  expect(html).toContain(label);
  expect(html).toContain(action);
  expect(html).not.toContain("Claude setup token");
  if (!canConnect) expect(html).not.toContain("Reconnect");
});

test.each([
  ["kimi", "Kimi"],
  ["mistral", "Mistral Vibe"],
] as const)("%s shows Connect, status, Reconnect and Disconnect", (id, name) => {
  const render = (state: "ready" | "needs_reconnect") => renderToStaticMarkup(createElement(GatewayProviderRow, {
    provider: { id, name, access: state === "ready" ? "own_sign_in" : "unavailable", gatewaySignIn: { state, canConnect: true } },
    changed: async () => {},
  }));
  expect(render("needs_reconnect")).toContain(">Connect</button>");
  const ready = render("ready");
  expect(ready).toContain(">Ready</span>");
  expect(ready).toContain(">Reconnect</button>");
  expect(ready).toContain(">Disconnect</button>");
});

test("the Kimi panel shows the provider link and a copyable code", () => {
  const html = renderToStaticMarkup(createElement(GatewaySignInPanel, {
    flow: { id: crypto.randomUUID(), state: "connecting", expiresAt: Date.now() + 1000,
      challenge: { kind: "device", url: "https://www.kimi.com/code/device?user_code=FIXTURE-456", code: "FIXTURE-456" } },
    pending: false, submit: () => {},
  }));
  expect(html).toContain("Open Kimi sign-in");
  expect(html).toContain('href="https://www.kimi.com/code/device?user_code=FIXTURE-456"');
  expect(html).toContain("Copy code");
});

test("the Vibe panel asks for an API key in a password field", () => {
  const html = renderToStaticMarkup(createElement(GatewaySignInPanel, {
    flow: { id: crypto.randomUUID(), state: "connecting", expiresAt: Date.now() + 1000,
      challenge: { kind: "mistral_api_key", publicKey: "Zml4dHVyZQ==" }, nonce: "a".repeat(64) },
    pending: false, submit: () => {},
  }));
  expect(html).toContain("MISTRAL_API_KEY");
  expect(html).toContain('type="password"');
  expect(html).toContain("Connect Vibe");
  expect(html).not.toContain("Zml4dHVyZQ==");
});

test("the same gateway key form accepts a named Pi key", () => {
  const html = renderToStaticMarkup(createElement(GatewaySignInPanel, {
    flow: { id: crypto.randomUUID(), state: "connecting", expiresAt: Date.now() + 1000,
      challenge: { kind: "api_key", publicKey: "Zml4dHVyZQ==" }, nonce: "a".repeat(64) },
    provider: "pi", pending: false, submit: () => {},
  }));
  expect(html).toContain("NAME=value");
  expect(html).toContain('type="password"');
  expect(html).toContain("Connect Pi");
});
