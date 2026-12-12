import { drizzle } from "drizzle-orm/pg-proxy";
import { expect, test, vi } from "vitest";
import type { Db } from "../client.ts";
import { adoptAccountTimezone } from "./schedules.ts";

test("time zone adoption updates only the requesting account while its zone is unset", async () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const query = vi.fn(async (_sql: string, _params: unknown[], method: "all" | "execute") => ({
    rows: method === "all" ? [["UTC"]] : [],
  }));
  const db = drizzle(query) as unknown as Db;

  expect(await adoptAccountTimezone(db, userId, "Asia/Ho_Chi_Minh")).toBe("UTC");
  expect(query).toHaveBeenNthCalledWith(
    1,
    'update "users" set "timezone" = $1 where ("users"."id" = $2 and "users"."timezone" is null)',
    ["Asia/Ho_Chi_Minh", userId],
    "execute",
    expect.anything(),
  );
  expect(query).toHaveBeenNthCalledWith(
    2,
    'select "timezone" from "users" where "users"."id" = $1',
    [userId],
    "all",
    expect.anything(),
  );
});
