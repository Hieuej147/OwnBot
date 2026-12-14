import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { workerIsReady } = vi.hoisted(() => ({ workerIsReady: vi.fn<() => Promise<boolean>>() }));

vi.mock("@ownbot/db", () => {
  throw new Error("Worker healthcheck must not load the full database package");
});
vi.mock("@ownbot/db/worker-health", () => ({ workerIsReady }));

describe("worker healthcheck", () => {
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.resetModules();
    workerIsReady.mockReset();
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
  });

  it("reports a ready worker without loading the database barrel", async () => {
    workerIsReady.mockResolvedValue(true);
    await import("./healthcheck.ts");
    expect(workerIsReady).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();
  });

  it("exits unsuccessfully when no worker is ready", async () => {
    workerIsReady.mockResolvedValue(false);
    await import("./healthcheck.ts");
    expect(process.exitCode).toBe(1);
  });

  it("exits unsuccessfully when the readiness query fails", async () => {
    workerIsReady.mockRejectedValue(new Error("Connection failed"));
    await import("./healthcheck.ts");
    expect(process.exitCode).toBe(1);
  });
});
