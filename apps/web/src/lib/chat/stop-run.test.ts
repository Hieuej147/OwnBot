import { describe, expect, test, vi } from "vitest";
import { configureApiClient } from "../../api/client.ts";
import { stopRun } from "./stop-run.js";

describe("stopRun", () => {
  test("calls the explicit stop endpoint", async () => {
    const fetchMock = vi.fn(async () => Response.json({ status: "stopping" }, { status: 202 }));

    await stopRun("thread-1", "run-1", fetchMock);

    expect(fetchMock).toHaveBeenCalledWith("/api/threads/thread-1/runs/run-1/stop", { method: "POST" });
  });

  test("the default transport keeps the configured base URL and request headers", async () => {
    const fetchMock = vi.fn(async (_input: string | Request | URL, _init?: RequestInit) => Response.json({ status: "stopping" }, { status: 202 }));
    const previous = configureApiClient({ baseUrl: "https://ownbot.example/prefix", fetch: fetchMock, headerProvider: () => ({ authorization: "Bearer test-only" }) });
    try {
      await stopRun("thread-1", "run-1");
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://ownbot.example/prefix/api/threads/thread-1/runs/run-1/stop");
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer test-only");
    } finally {
      configureApiClient(previous);
    }
  });

  test("treats an already-ended run as a successful stop", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 409 }));

    await expect(stopRun("thread-1", "run-1", fetchMock)).resolves.toBeUndefined();
  });
});
