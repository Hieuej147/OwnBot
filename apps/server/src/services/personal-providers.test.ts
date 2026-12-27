import { expect, test } from "vitest";
import { PersonalProviderAnswerSchema } from "@ownbot/contracts";
import { matchesPersonalProviderNonce } from "./personal-providers.ts";

test("a personal login answer needs the current unused nonce", () => {
  const nonce = "a".repeat(64);
  expect(matchesPersonalProviderNonce({ answeredAt: null }, nonce, nonce)).toBe(true);
  expect(matchesPersonalProviderNonce({ answeredAt: null }, nonce, "b".repeat(64))).toBe(false);
  expect(matchesPersonalProviderNonce({ answeredAt: new Date(0) }, nonce, nonce)).toBe(false);
  expect(PersonalProviderAnswerSchema.safeParse({ nonce, code: "answer\rnext command" }).success).toBe(false);
});
