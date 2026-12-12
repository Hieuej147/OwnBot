import { describe, expect, it, vi } from "vitest";
import {
  INTERRUPTED_RUN_ERROR_MESSAGE,
  REFUSED_RUN_ERROR_MESSAGE,
  REMOTE_RUN_ERROR_MESSAGE,
  TIMEOUT_RUN_ERROR_MESSAGE,
} from "@ownbot/contracts";
import { PROVIDER_RUN_ERROR_MESSAGES } from "@ownbot/contracts";
import { describeRunError } from "./run-error";
import { createRunErrorStore } from "./run-errors";

it("ignores a stopped run but still reports a provider failure", () => {
  const store = createRunErrorStore();
  const changed = vi.fn();
  store.subscribe(changed);
  store.report("thread", Object.assign(new Error("Run cancelled"), { code: "cancelled" }));
  expect(store.get("thread")).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
  store.report("thread", Object.assign(new Error("Provider failed"), { code: "provider" }), "failed");
  expect(store.get("thread")?.title).toBe("Something went wrong");
});

describe("describeRunError", () => {
  it.each([
    ["provider error: 429 rate limited — too many requests, please try again later", "Rate limited"],
    ["HTTP error! status: 429", "Rate limited"],
    ["provider error: 401 unauthorized", "Not authorised"],
    ["provider error: 403 forbidden", "Access denied"],
    ["provider timeout after 120000ms", "Timed out"],
    ["provider error: 503 server error", "Provider unavailable"],
    ["TypeError: Failed to fetch", "Connection problem"],
    ["provider request failed", "Something went wrong"],
  ])("maps %j to %j", (message, title) => {
    expect(describeRunError(message).title).toBe(title);
  });

  it.each([
    ["HTTP error! status: 429", "rate-limit"],
    ["provider error: 401 unauthorized", "unauthorized"],
    ["provider error: 403 forbidden", "forbidden"],
    ["provider timeout after 120000ms", "timeout"],
    ["provider error: 503 server error", "unavailable"],
    ["TypeError: Failed to fetch", "network"],
    ["provider request failed", "unknown"],
  ])("gives %j the kind %j", (message, kind) => {
    expect(describeRunError(message).kind).toBe(kind);
  });

  it("maps the fixed interrupted message to a fixed description", () => {
    expect(describeRunError(INTERRUPTED_RUN_ERROR_MESSAGE)).toEqual({
      kind: "unknown",
      title: "Interrupted",
      hint: "The server restarted before the bot finished. Try again.",
    });
  });

  it("maps the fixed timeout message to a fixed description", () => {
    expect(describeRunError(TIMEOUT_RUN_ERROR_MESSAGE)).toEqual({
      kind: "timeout",
      title: "Run timed out",
      hint: "The run reached its time limit. Try again.",
    });
  });

  it.each([
    [REMOTE_RUN_ERROR_MESSAGE, "External agent failed", "unavailable"],
    [REFUSED_RUN_ERROR_MESSAGE, "External agent not allowed", "forbidden"],
  ])("maps the fixed message of a remote-agent code to a fixed description: %j", (message, title, kind) => {
    const description = describeRunError(message);
    expect(description).toMatchObject({ title, kind });
    expect(description.hint).not.toBe(message);
  });

  it("describes each fixed provider failure of a CLI bot", () => {
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.limit)).toMatchObject({ title: "Usage limit reached", kind: "rate-limit" });
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.signIn)).toMatchObject({ title: "Provider signed out", kind: "unauthorized" });
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.model)).toMatchObject({ title: "Model not available" });
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.rateLimit)).toMatchObject({ title: "Rate limited" });
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.unavailable)).toMatchObject({ kind: "unavailable", title: "Provider unavailable", hint: expect.stringContaining("Try again shortly") });
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.other)).toMatchObject({ title: "Provider failed" });
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.notInstalled)).toMatchObject({ title: "Provider not installed", kind: "unavailable" });
  });

  it("falls back when there is no message", () => {
    expect(describeRunError(undefined).title).toBe("Something went wrong");
    expect(describeRunError("").title).toBe("Something went wrong");
  });

  it("never echoes the raw message", () => {
    const secret = "provider error: 429 key sk-live-abc123 rejected";
    const { title, hint } = describeRunError(secret);
    expect(`${title} ${hint}`).not.toContain("sk-live-abc123");
  });

  it("prefers the specific status over a generic 5xx match", () => {
    expect(describeRunError("provider error: 429 server error").title).toBe("Rate limited");
  });
});
