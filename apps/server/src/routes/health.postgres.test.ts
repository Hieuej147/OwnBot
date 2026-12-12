import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDb, type DatabaseHandle } from "@ownbot/db";
import { createApp } from "../app.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("GET /health against the real database", () => {
  let handle: DatabaseHandle;

  beforeAll(() => {
    handle = createDb();
  });

  afterAll(async () => {
    if (handle) await handle.close();
  });

  test("returns 200 with status ok and db ok without auth", async () => {
    const app = createApp({ durable: false, db: handle.db });

    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.text()).toBe(JSON.stringify({ status: "ok", db: "ok" }));
  });
});
