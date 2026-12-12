import { describe, expect, test } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import {
  ACTIVITY_CHUNK_MAX_BYTES,
  ACTIVITY_MAX_DELTAS,
  ACTIVITY_OUTPUT_MAX_BYTES,
  type SandboxCommandActivity,
  SandboxCommandActivitySchema,
  applySandboxCommandPatch,
  utf8Bytes,
} from "@ownbot/contracts";
import { type ScheduleFlush, startCommandActivity } from "./activity.ts";
import { REDACTED, createStreamRedactor, redactSecrets } from "./redact-stream.ts";

type Frame = BaseEvent & Record<string, unknown>;

/** A flush schedule the test fires by hand: nothing is sent by time unless the test says so. */
function manualFlush(): { schedule: ScheduleFlush; fire(): void; armed(): number } {
  const queue: Array<() => void> = [];
  return {
    schedule: (flush) => {
      queue.push(flush);
      return () => {
        const index = queue.indexOf(flush);
        if (index >= 0) queue.splice(index, 1);
      };
    },
    fire: () => queue.splice(0).forEach((flush) => flush()),
    armed: () => queue.length,
  };
}

async function open(secrets: string[] = []) {
  const frames: Frame[] = [];
  const clock = manualFlush();
  const activity = await startCommandActivity({
    toolCallId: "call_1",
    messageId: "activity-1",
    secrets,
    sink: async (frame) => void frames.push(frame as Frame),
    scheduleFlush: clock.schedule,
  });
  return { frames, clock, activity };
}

/** The activity a client gets: the snapshot's content with each delta applied in order. */
function fold(frames: Frame[]): SandboxCommandActivity {
  const [snapshot, ...deltas] = frames;
  expect(snapshot).toMatchObject({ type: "ACTIVITY_SNAPSHOT", messageId: "activity-1", activityType: "sandbox.command", replace: true });
  let content = SandboxCommandActivitySchema.parse(snapshot!.content);
  for (const delta of deltas) {
    expect(delta).toMatchObject({ type: "ACTIVITY_DELTA", messageId: "activity-1", activityType: "sandbox.command" });
    const next = applySandboxCommandPatch(content, delta.patch);
    expect(next).not.toBeNull();
    content = next!;
  }
  return content;
}

const outputText = (content: SandboxCommandActivity, stream?: "stdout" | "stderr") =>
  content.chunks.filter((chunk) => stream === undefined || chunk.stream === stream).map((chunk) => chunk.text).join("");

describe("command activity", () => {
  test("a snapshot opens it running; output waits for the flush; the end comes in one last delta", async () => {
    const { frames, clock, activity } = await open();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.content).toEqual({ toolCallId: "call_1", status: "running", chunks: [] });

    await activity.output("stdout", "hello ");
    await activity.output("stdout", "world\n");
    await activity.output("stderr", "warn\n");
    expect(frames).toHaveLength(1);
    expect(clock.armed()).toBe(1);
    clock.fire();
    await Promise.resolve();
    expect(frames).toHaveLength(2);
    expect(frames[1]!.patch).toEqual([
      { op: "add", path: "/chunks/-", value: { stream: "stdout", text: "hello world\n" } },
      { op: "add", path: "/chunks/-", value: { stream: "stderr", text: "warn\n" } },
    ]);

    expect(await activity.finish({ status: "completed", exitCode: 0 })).toEqual({ truncated: false });
    expect(frames).toHaveLength(3);
    expect(fold(frames)).toEqual({
      toolCallId: "call_1", status: "completed", exitCode: 0, truncated: false,
      chunks: [{ stream: "stdout", text: "hello world\n" }, { stream: "stderr", text: "warn\n" }],
    });
    // Nothing after the end.
    await activity.output("stdout", "late");
    expect(await activity.finish({ status: "failed", exitCode: 1 })).toEqual({ truncated: false });
    expect(frames).toHaveLength(3);
  });

  test("a full chunk is sent at once, never over ACTIVITY_CHUNK_MAX_BYTES, cut at code points", async () => {
    const { frames, activity } = await open();
    const text = "ồ".repeat(ACTIVITY_CHUNK_MAX_BYTES); // 3 bytes each
    await activity.output("stdout", text);
    await activity.finish({ status: "completed", exitCode: 0 });
    for (const delta of frames.slice(1)) {
      for (const op of delta.patch as Array<{ path: string; value: { text?: string } }>) {
        if (op.path === "/chunks/-") expect(utf8Bytes(op.value.text!)).toBeLessThanOrEqual(ACTIVITY_CHUNK_MAX_BYTES);
      }
    }
    const content = fold(frames);
    expect(outputText(content)).toBe(text.slice(0, outputText(content).length));
    expect(outputText(content)).not.toContain("�");
  });

  test("output past ACTIVITY_OUTPUT_MAX_BYTES is dropped and the end says truncated", async () => {
    const { frames, activity } = await open();
    for (let i = 0; i < 40; i += 1) await activity.output(i % 2 ? "stderr" : "stdout", "x".repeat(4096));
    expect(await activity.finish({ status: "completed", exitCode: 0 })).toEqual({ truncated: true });
    const content = fold(frames);
    expect(content.truncated).toBe(true);
    expect(content.chunks.reduce((sum, chunk) => sum + utf8Bytes(chunk.text), 0)).toBe(ACTIVITY_OUTPUT_MAX_BYTES);
    expect(SandboxCommandActivitySchema.safeParse(content).success).toBe(true);
  });

  test(`at most ${ACTIVITY_MAX_DELTAS} deltas: once the others are used, output waits for the last`, async () => {
    const { frames, clock, activity } = await open();
    for (let i = 0; i < 200; i += 1) {
      await activity.output("stdout", `line ${i}\n`);
      clock.fire();
      await Promise.resolve();
    }
    await activity.finish({ status: "completed", exitCode: 0 });
    const deltas = frames.filter((frame) => frame.type === "ACTIVITY_DELTA");
    expect(deltas).toHaveLength(ACTIVITY_MAX_DELTAS);
    const content = fold(frames);
    expect(outputText(content)).toBe(Array.from({ length: 200 }, (_, i) => `line ${i}\n`).join(""));
    expect(content.truncated).toBe(false);
  });

  test("many switches of stream stay within the chunk bound", async () => {
    const { frames, activity } = await open();
    for (let i = 0; i < 1000; i += 1) await activity.output(i % 2 ? "stderr" : "stdout", "a");
    const { truncated } = await activity.finish({ status: "completed", exitCode: 0 });
    const content = fold(frames);
    expect(truncated).toBe(true);
    expect(SandboxCommandActivitySchema.safeParse(content).success).toBe(true);
  });

  test("a known secret is redacted, also when it is split across chunks and streams flush at different times", async () => {
    const secret = "tok_0123456789abcdef";
    const { frames, clock, activity } = await open([secret]);
    await activity.output("stdout", "before tok_0123");
    clock.fire();
    await Promise.resolve();
    await activity.output("stdout", "456789abcdef after\n");
    await activity.output("stderr", `${secret}`);
    await activity.finish({ status: "failed", exitCode: 2 });
    const content = fold(frames);
    expect(JSON.stringify(frames)).not.toContain(secret);
    expect(JSON.stringify(frames)).not.toContain("tok_0123456789");
    expect(outputText(content, "stdout")).toBe(`before ${REDACTED} after\n`);
    expect(outputText(content, "stderr")).toBe(REDACTED);
    expect(content).toMatchObject({ status: "failed", exitCode: 2 });
  });
});

describe("stream redactor", () => {
  test("every split of a text gives the whole redaction", () => {
    const secrets = ["abcdef", "cde", "xyz123"];
    const text = "1abcdef2 xyz123 abcde cde 🙂 abcdef";
    const whole = redactSecrets(text, secrets);
    for (let a = 0; a <= text.length; a += 1) {
      for (let b = a; b <= text.length; b += 3) {
        const redactor = createStreamRedactor(secrets);
        const out = redactor.push(text.slice(0, a)) + redactor.push(text.slice(a, b)) + redactor.push(text.slice(b)) + redactor.end();
        expect(out).toBe(whole);
      }
    }
  });

  test("never cuts a surrogate pair", () => {
    const redactor = createStreamRedactor(["abc"]);
    const first = redactor.push("x🙂");
    expect(first.endsWith("\ud83d")).toBe(false);
    expect(first + redactor.end()).toBe("x🙂");
  });
});
