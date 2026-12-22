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

test("caps the decoded chunk and rejects oversized read ranges in either direction", () => {
  const id = crypto.randomUUID();
  const limit = 256 * 1024;
  for (const bytes of [limit, limit + 1]) {
    const chunk = Buffer.alloc(bytes).toString("base64");
    const data = { type: "data", seq: 0, chunk };
    expect(UserComputerFromServerSchema.safeParse({ ...data, id }).success).toBe(bytes === limit);
    expect(UserComputerToServerSchema.safeParse({ type: "frame", id, frame: data }).success).toBe(bytes === limit);
    expect(UserComputerFromServerSchema.safeParse({
      type: "request", id, request: { type: "files.read", path: "~/file", encoding: "base64", length: bytes },
    }).success).toBe(bytes === limit);
  }
  expect(UserComputerFromServerSchema.safeParse({ type: "data", id, seq: 0, chunk: "xxx_" }).success).toBe(false);
  expect(UserComputerFromServerSchema.safeParse({ type: "request", id, request: { type: "files.execute", path: "~/file" } }).success).toBe(false);
});
