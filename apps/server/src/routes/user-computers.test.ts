import { USER_COMPUTER_INTERNAL_PATH, type UserComputerFrame } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { signUserComputerRequest, USER_COMPUTER_SIGNATURE_HEADER } from "../../../../packages/contracts/src/user-computer.node.ts";
import { internalUserComputerRoutes } from "./user-computers.ts";

const key = "test-key-for-computer-requests-only";
const now = 1_797_940_800_000;
const body = () => JSON.stringify({
  nonce: crypto.randomUUID(),
  scope: { userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID() },
  computerId: crypto.randomUUID(),
  request: { type: "ping" },
});

test("internal HMAC binds the body and path and rejects stale and replayed requests", async () => {
  const app = internalUserComputerRoutes({
    async * dispatch() { yield { type: "ping", ok: true, at: now }; },
  }, key, () => now);
  app.onError((_error, c) => c.json({ error: "not_found" }, 404));
  const data = body();
  const sign = (path: string, signedBody: string, time = now) => signUserComputerRequest(key, path, signedBody, time);
  const post = (signature?: string) => app.request(USER_COMPUTER_INTERNAL_PATH, {
    method: "POST", body: data, ...(signature ? { headers: { [USER_COMPUTER_SIGNATURE_HEADER]: signature } } : {}),
  });
  for (const signature of [undefined, "invalid", sign("/other", data), sign(USER_COMPUTER_INTERNAL_PATH, body()),
    sign(USER_COMPUTER_INTERNAL_PATH, data, now - 30_001), sign(USER_COMPUTER_INTERNAL_PATH, data, now + 5_001)]) {
    expect((await post(signature)).status).toBe(404);
  }
  const valid = sign(USER_COMPUTER_INTERNAL_PATH, data, now - 30_000);
  const response = await post(valid);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(JSON.stringify({ type: "ping", ok: true, at: now }) + "\n");
  expect((await post(valid)).status).toBe(404);
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

test("NDJSON delivers command approval while dispatch is active and cancellation reaches dispatch", async () => {
  const reached = barrier();
  const waiting = barrier();
  const cancelled = barrier();
  const app = internalUserComputerRoutes({
    async * dispatch(_scope, _computerId, _request, signal): AsyncGenerator<UserComputerFrame> {
      const abort = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      reached.release();
      yield { type: "command.waiting", seq: 0 };
      waiting.release();
      await abort;
      cancelled.release();
    },
  }, key, () => now);
  const data = JSON.stringify({ ...JSON.parse(body()), request: { type: "command.run", command: "printf sample" } });
  const response = await app.request(USER_COMPUTER_INTERNAL_PATH, {
    method: "POST", body: data,
    headers: { [USER_COMPUTER_SIGNATURE_HEADER]: signUserComputerRequest(key, USER_COMPUTER_INTERNAL_PATH, data, now) },
  });
  await reached.promise;
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(JSON.stringify({ type: "command.waiting", seq: 0 }) + "\n");
  // Pull the iterator past its yield before cancelling it.
  const next = reader.read();
  await waiting.promise;
  await reader.cancel();
  await next;
  await cancelled.promise;
});

test("validates the signed download header before forwarding an incrementally streamed body", async () => {
  const received = barrier();
  const sha256 = "a".repeat(64);
  const data = JSON.stringify({ ...JSON.parse(body()), request: {
    type: "files.download", path: "~/sample.bin", mode: "create", bytes: 1, sha256,
  } });
  const app = internalUserComputerRoutes({
    async * dispatch(_scope, _computerId, request, signal, input) {
      expect(request).toMatchObject({ type: "files.download", sha256 });
      let byteCount = 0;
      for await (const frame of input!(signal)) {
        if (frame.type === "end") break;
        expect(frame).toEqual({ type: "data", seq: 0, chunk: "AA==" });
        byteCount += Buffer.from(frame.chunk, "base64").length;
        received.release();
      }
      yield { type: "done", bytes: byteCount, sha256 } as const;
    },
  }, key, () => now);
  const encoder = new TextEncoder();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const requestBody = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const pending = app.request(USER_COMPUTER_INTERNAL_PATH, {
    method: "POST", body: requestBody, duplex: "half", headers: {
      "content-type": "application/x-ndjson",
      [USER_COMPUTER_SIGNATURE_HEADER]: signUserComputerRequest(key, USER_COMPUTER_INTERNAL_PATH, data, now),
    },
  } as RequestInit & { duplex: "half" });
  stream.enqueue(encoder.encode(data + "\n" + '{"type":"data",'));
  stream.enqueue(encoder.encode('"seq":0,"chunk":"AA=="}\n'));
  await received.promise;
  stream.enqueue(encoder.encode('{"type":"end"}\n'));
  stream.close();
  expect(await (await pending).text()).toBe(JSON.stringify({ type: "done", bytes: 1, sha256 }) + "\n");
});

test("a signed worker command cannot set desktop consent metadata", async () => {
  const app = internalUserComputerRoutes({
    async * dispatch() { throw new Error("Invalid worker request reached dispatch"); },
  }, key, () => now);
  app.onError((_error, c) => c.json({ error: "not_found" }, 404));
  const data = JSON.stringify({ ...JSON.parse(body()), request: {
    type: "command.run", command: "printf sample", confirm: false,
  } });
  const response = await app.request(USER_COMPUTER_INTERNAL_PATH, {
    method: "POST", body: data,
    headers: { [USER_COMPUTER_SIGNATURE_HEADER]: signUserComputerRequest(key, USER_COMPUTER_INTERNAL_PATH, data, now) },
  });
  expect(response.status).toBe(404);
});
