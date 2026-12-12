import { describe, expect, test } from "vitest";
import { isScreenAsset, SCREEN_TTL_MS } from "./sandbox-screen.ts";
import { signScreenToken, verifyScreenToken, type ScreenClaims } from "./screen-token.node.ts";

const key = "x".repeat(40);
const now = 1_800_000_000_000;
const scope = {
  botId: "11111111-1111-4111-8111-111111111111",
  userId: "22222222-2222-4222-8222-222222222222",
  generation: 12, ownerKey: "b".repeat(64),
  sessionId: "33333333-3333-4333-8333-333333333333",
  expiresAt: now + SCREEN_TTL_MS,
};
const relay = { ...scope, purpose: "relay", mode: "view", instance: "a".repeat(64) } satisfies ScreenClaims;

describe("screen capabilities", () => {
  test("authenticates the full claims and enforces expiry and the maximum lifetime", () => {
    const token = signScreenToken(key, relay);
    expect(verifyScreenToken(key, token, now)).toEqual(relay);
    expect(verifyScreenToken(key, token, now + SCREEN_TTL_MS - 1)).toEqual(relay);
    expect(verifyScreenToken(key, token, now + SCREEN_TTL_MS)).toBeNull();
    expect(verifyScreenToken(key, token, now - 1)).toBeNull();
    expect(verifyScreenToken("y".repeat(40), token, now)).toBeNull();
    const mac = token.split(".")[1];
    for (const claim of [{ generation: 13 }, { mode: "control" }, { botId: scope.userId }, { instance: "e".repeat(64) }]) {
      const changed = Buffer.from(JSON.stringify({ ...relay, ...claim })).toString("base64url");
      expect(verifyScreenToken(key, `${changed}.${mac}`, now)).toBeNull();
    }
    expect(verifyScreenToken(key, "invalid", now)).toBeNull();
  });

  test("permits only the noVNC embed and module paths", () => {
    for (const asset of ["embed.html", "mobile-keyboard.js", "core/input/keyboard.js", "vendor/pako/lib/zlib/inflate.js"]) {
      expect(isScreenAsset(asset), asset).toBe(true);
    }
    for (const asset of ["vnc.html", "websockify", "../embed.html", "core/../embed.html", "core/%2e%2e/foo.js", "core/.//foo.js", "http://host/embed.html"]) {
      expect(isScreenAsset(asset), asset).toBe(false);
    }
  });
});
