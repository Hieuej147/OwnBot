import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  USER_COMPUTER_MAX_MESSAGE_BYTES, UserComputerFromServerSchema, UserComputerHelloSchema, UserComputerToServerSchema,
} from "./user-computer.ts";

const fixtures = (file: string): unknown => JSON.parse(readFileSync(new URL(`../fixtures/user-computer/${file}.json`, import.meta.url), "utf8"));

test("desktop computer fixtures match the shared protocol", () => {
  expect(UserComputerToServerSchema.array().parse(fixtures("to-server"))).toEqual(fixtures("to-server"));
  expect(UserComputerFromServerSchema.array().parse(fixtures("from-server"))).toEqual(fixtures("from-server"));
});

test("rejects unknown message types and request kinds", () => {
  expect(UserComputerToServerSchema.safeParse({ type: "execute" }).success).toBe(false);
  expect(UserComputerFromServerSchema.safeParse({
    type: "request", id: crypto.randomUUID(), request: { type: "files.read" },
  }).success).toBe(false);
});

test("bounds the advertised computer metadata", () => {
  const hello = { type: "hello", name: "x".repeat(80), platform: "x".repeat(32), appVersion: "x".repeat(32), enabled: true };
  expect(UserComputerHelloSchema.safeParse(hello).success).toBe(true);
  expect(UserComputerHelloSchema.safeParse({ ...hello, name: hello.name + "x" }).success).toBe(false);
  expect(UserComputerHelloSchema.safeParse({ ...hello, platform: hello.platform + "x" }).success).toBe(false);
  expect(UserComputerHelloSchema.safeParse({ ...hello, appVersion: "x".repeat(USER_COMPUTER_MAX_MESSAGE_BYTES) }).success).toBe(false);
});
