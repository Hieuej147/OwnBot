import { expect, test } from "vitest";
import { personalProviderRow } from "./personal-provider-row.ts";

const usage = {
  provider: "codex", mode: "owner_subscription", dailyRuns: 1, dailyRunLimit: 5, activeRuns: 0,
  concurrentRunLimit: null, resetsAt: "2099-01-01T00:00:00.000Z",
} as const;

test("an owner grant shows until the member's own account is ready", () => {
  const granted = personalProviderRow({ id: "codex", name: "Codex", access: "owner_subscription", personal: "signed_out", ownerUsage: usage });
  expect(granted).toMatchObject({ granted: true, status: "Owner-shared sign-in", connectLabel: "Use my own account" });
  expect(granted.usage).toMatch(/^1 of 5 runs today/);
  expect(personalProviderRow({ id: "codex", name: "Codex", access: "owner_subscription", personal: "signed_out" }, "connecting"))
    .toMatchObject({ granted: false, status: "Signing in", usage: undefined });
  expect(personalProviderRow({ id: "codex", name: "Codex", access: "own_sign_in", personal: "ready" }))
    .toMatchObject({ connected: true, granted: false, status: "Signed in" });
  expect(personalProviderRow({ id: "codex", name: "Codex", access: "unavailable", personal: "signed_out" }))
    .toMatchObject({ granted: false, status: "Signed out", connectLabel: "Connect account" });
});
