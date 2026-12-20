import { describe, expect, test } from "vitest";
import { EventType, type BaseEvent } from "@ag-ui/core";
import {
  IDLE_TIMEOUT_RUN_ERROR_MESSAGE,
  INTERNAL_RUN_ERROR_MESSAGE,
  INTERRUPTED_RUN_ERROR_MESSAGE,
  REFUSED_RUN_ERROR_MESSAGE,
  REMOTE_RUN_ERROR_MESSAGE,
  REMOTE_MODEL_ERROR_MESSAGES,
  REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE,
  REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE,
  PROVIDER_RUN_ERROR_MESSAGES,
  SANDBOX_BUSY_RUN_ERROR_MESSAGE,
  TIMEOUT_RUN_ERROR_MESSAGE,
} from "@ownbot/contracts";
import { loggedMessageLinked, loggedRunStarted, toWireEvent } from "./event-log.ts";
import { runErrorFrame } from "./mapper.ts";

describe("toWireEvent", () => {
  test("RUN_STARTED goes out without the stored input", () => {
    const frame = { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent;
    const stored = loggedRunStarted(frame, {
      threadId: "t",
      runId: "r",
      messages: [{ id: "u1", role: "user", content: "hi" }],
    });

    expect(stored.payload).toMatchObject({ input: { messages: [{ id: "u1" }] } });
    expect(toWireEvent(stored)).toEqual(frame);
  });

  test("OwnBot events are stored only, never sent", () => {
    const stored = loggedMessageLinked("r", { id: "a1", parentId: "u1" });

    expect(stored).toEqual({
      runId: "r",
      type: "ownbot.message.linked",
      payload: { type: "ownbot.message.linked", messageId: "a1", parentId: "u1" },
    });
    expect(toWireEvent(stored)).toBeNull();
  });

  test("provider state (REASONING_ENCRYPTED_VALUE) is stored only, never sent: live, replayed or attached", () => {
    const payload = {
      type: EventType.REASONING_ENCRYPTED_VALUE,
      subtype: "tool-call",
      entityId: "c1",
      encryptedValue: "opaque",
      metadata: { ownbot: { source: { kind: "remote", origin: "https://agent.example" } } },
    };
    expect(toWireEvent({ type: payload.type, payload })).toBeNull();
  });

  test("rows from before the AG-UI log are not sent", () => {
    for (const type of ["run.started", "thread.message.created", "thread.progress", "run.cancelled"]) {
      expect(toWireEvent({ type, payload: { threadId: "t", runId: "r" } })).toBeNull();
    }
  });

  test("a stored internal RUN_ERROR is sent with the fixed message, whatever the row holds", () => {
    // Rows written before the fixed message kept the raw error text.
    const legacy = { type: EventType.RUN_ERROR, message: "Failed query: x\nparams: SENTINEL-row", code: "internal" };
    const noCode = { type: EventType.RUN_ERROR, message: "SENTINEL-row" };

    expect(toWireEvent({ type: legacy.type, payload: legacy })).toEqual({
      type: EventType.RUN_ERROR,
      message: INTERNAL_RUN_ERROR_MESSAGE,
      code: "internal",
    });
    expect(toWireEvent({ type: noCode.type, payload: noCode })).toEqual({
      type: EventType.RUN_ERROR,
      message: INTERNAL_RUN_ERROR_MESSAGE,
    });
  });

  test("a stored interrupted RUN_ERROR is sent with the fixed interrupted message, whatever the row holds", () => {
    const row = { type: EventType.RUN_ERROR, message: "SENTINEL-row", code: "interrupted" };

    expect(toWireEvent({ type: row.type, payload: row })).toEqual({
      type: EventType.RUN_ERROR,
      message: INTERRUPTED_RUN_ERROR_MESSAGE,
      code: "interrupted",
    });
  });

  test("a stored timeout RUN_ERROR is sent with the fixed timeout message, whatever the row holds", () => {
    const row = { type: EventType.RUN_ERROR, message: "SENTINEL-row", code: "timeout" };

    expect(toWireEvent({ type: row.type, payload: row })).toEqual({
      type: EventType.RUN_ERROR,
      message: TIMEOUT_RUN_ERROR_MESSAGE,
      code: "timeout",
    });
  });

  test("a stored idle timeout keeps its distinct fixed message on replay", () => {
    const row = { type: EventType.RUN_ERROR, message: IDLE_TIMEOUT_RUN_ERROR_MESSAGE, code: "timeout" };
    expect(toWireEvent({ type: row.type, payload: row })).toEqual(row);
  });

  test.each([
    ["remote", REMOTE_RUN_ERROR_MESSAGE],
    ["provider", PROVIDER_RUN_ERROR_MESSAGES.other],
    ["refused", REFUSED_RUN_ERROR_MESSAGE],
    ["sandbox_busy", SANDBOX_BUSY_RUN_ERROR_MESSAGE],
  ])("a stored %s RUN_ERROR is sent with its fixed message, whatever the row holds", (code, message) => {
    const row = { type: EventType.RUN_ERROR, message: "SENTINEL-remote-said", code };
    expect(toWireEvent({ type: row.type, payload: row })).toEqual({ type: EventType.RUN_ERROR, message, code });
    expect(runErrorFrame(code as "remote" | "provider" | "refused" | "sandbox_busy", "SENTINEL-cause")).toEqual({ type: EventType.RUN_ERROR, message, code });
  });

  test("known provider and remote failures and cancellation keep their message", () => {
    for (const frame of [
      { type: EventType.RUN_ERROR, message: PROVIDER_RUN_ERROR_MESSAGES.computerDisconnected, code: "provider" },
      { type: EventType.RUN_ERROR, message: REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE, code: "remote" },
      { type: EventType.RUN_ERROR, message: REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE, code: "remote" },
      ...Object.values(REMOTE_MODEL_ERROR_MESSAGES).map((message) => ({ type: EventType.RUN_ERROR, message, code: "remote" })),
      { type: EventType.RUN_ERROR, message: "cancelled by user", code: "cancelled" },
    ]) {
      expect(toWireEvent({ type: frame.type, payload: frame })).toEqual(frame);
    }
  });

  test("any other AG-UI frame is sent as stored", () => {
    const frame = { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "a1", delta: "hi" };
    expect(toWireEvent({ type: frame.type, payload: frame })).toEqual(frame);
  });
});
