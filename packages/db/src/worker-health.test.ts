import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerIsReady } from "./worker-health.ts";

const { query, end, connect } = vi.hoisted(() => {
  const query = vi.fn<(statement: string) => Promise<{ n: number }[]>>();
  const end = vi.fn<() => Promise<void>>();
  const connect = vi.fn(() => ({ unsafe: query, end }));
  return { query, end, connect };
});

vi.mock("postgres", () => ({ default: connect }));

describe("worker readiness query", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DATABASE_URL", "postgres://ownbot:fake@localhost/ownbot_test");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([[0, false], [1, true]])("maps a ready worker count of %d to %s", async (count, ready) => {
    query.mockResolvedValueOnce([{ n: count }]);
    await expect(workerIsReady()).resolves.toBe(ready);
    expect(connect).toHaveBeenCalledWith(process.env.DATABASE_URL, expect.objectContaining({ max: 1 }));
    expect(query).toHaveBeenCalledWith(expect.stringContaining("ready = true and heartbeat_at > clock_timestamp() - interval '15 seconds'"));
    expect(end).toHaveBeenCalledWith({ timeout: 5 });
  });

  it("closes its connection even when the query fails", async () => {
    const error = new Error("Connection failed");
    query.mockRejectedValueOnce(error);
    await expect(workerIsReady()).rejects.toBe(error);
    expect(end).toHaveBeenCalledOnce();
  });
});
