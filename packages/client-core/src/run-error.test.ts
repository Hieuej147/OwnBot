import { describe, expect, it } from "vitest";
import {
  IDLE_TIMEOUT_RUN_ERROR_MESSAGE,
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
import { describeRunError } from "./run-error.ts";

describe("describeRunError", () => {
  it.each(Object.values(REMOTE_MODEL_ERROR_MESSAGES))("describes the external model failure %s", (message) => {
    const description = describeRunError(message);
    expect(description.title).toMatch(/^External/);
    expect(description.hint).toContain("whoever runs");
    if (message === REMOTE_MODEL_ERROR_MESSAGES.model_rate_limited) {
      expect(description).toMatchObject({ kind: "rate-limit", hint: expect.stringContaining("request limit") });
    }
  });
  it("shows the fixed busy message in both clients", () => {
    const { title, hint } = describeRunError(SANDBOX_BUSY_RUN_ERROR_MESSAGE);
    expect(`${title} ${hint}`).toBe(SANDBOX_BUSY_RUN_ERROR_MESSAGE);
  });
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
    // A run is interrupted by a host restart, a shutdown, or a worker that stopped renewing its lease while the server kept running.
    expect(INTERRUPTED_RUN_ERROR_MESSAGE).toBe("The run was interrupted because the host restarted or stopped responding.");
    expect(describeRunError(INTERRUPTED_RUN_ERROR_MESSAGE)).toEqual({
      kind: "unknown",
      title: "Interrupted",
      hint: "The host restarted or stopped responding before the run finished. Try again.",
    });
  });

  it("maps the fixed timeout message to a fixed description", () => {
    expect(describeRunError(TIMEOUT_RUN_ERROR_MESSAGE)).toEqual({
      kind: "timeout",
      title: "Run timed out",
      hint: "The run reached its time limit. Try again.",
    });
  });

  it("shows when a run timed out from inactivity", () => {
    expect(describeRunError(IDLE_TIMEOUT_RUN_ERROR_MESSAGE)).toMatchObject({ kind: "timeout", title: "Run stopped after no activity" });
  });

  it.each([
    [REMOTE_RUN_ERROR_MESSAGE, "External agent failed", "unavailable"],
    [REFUSED_RUN_ERROR_MESSAGE, "External agent not allowed", "forbidden"],
  ])("maps the fixed message of a remote-agent code to a fixed description: %j", (message, title, kind) => {
    const description = describeRunError(message);
    expect(description).toMatchObject({ title, kind });
    expect(description.hint).not.toBe(message);
  });

  it.each([
    [PROVIDER_RUN_ERROR_MESSAGES.computerDisconnected, "Bot computer disconnected", "Try again."],
    [REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE, "External agent disconnected", "Try again."],
    [REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE, "External agent unreachable", "Check that the agent is running and that the host can reach it over the network."],
  ])("gives a specific title and hint for %j", (message, title, hint) => {
    expect(describeRunError(message)).toEqual({ kind: "network", title, hint });
  });

  it.each([
    [PROVIDER_RUN_ERROR_MESSAGES.dailyTokenLimit, "Daily token limit reached"],
    [PROVIDER_RUN_ERROR_MESSAGES.dailyCostLimitUsd, "Daily cost limit reached"],
  ])("names the daily quota the host owner set: %j", (message, title) => {
    const description = describeRunError(message);
    expect(description).toMatchObject({ title, kind: "rate-limit" });
    expect(description.hint).toContain("midnight UTC");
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

  it("explains a provider the member can no longer use, from the run or from admission", () => {
    for (const message of [PROVIDER_RUN_ERROR_MESSAGES.botProviderUnavailable, 'HTTP 409: {"error":"provider_unavailable"}']) {
      expect(describeRunError(message)).toMatchObject({ kind: "unavailable", title: "Provider no longer available" });
    }
  });

  it("tells a member why a provider that needs its own tools could not start", () => {
    expect(describeRunError(PROVIDER_RUN_ERROR_MESSAGES.nativeToolsRequired)).toMatchObject({
      kind: "unavailable", title: "Provider tools not allowed", hint: expect.stringContaining("Native tools for members"),
    });
  });

  it("prefers the specific status over a generic 5xx match", () => {
    expect(describeRunError("provider error: 429 server error").title).toBe("Rate limited");
  });
});
