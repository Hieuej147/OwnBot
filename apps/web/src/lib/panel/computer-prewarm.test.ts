import { describe, expect, test, vi } from "vitest";
import { PREWARM_INTERVAL_MS, createComputerPrewarm } from "./computer-prewarm";

describe("computer prewarm", () => {
  test("asks once per bot within the interval and again after it", () => {
    let time = 1_000;
    const request = vi.fn(async () => {});
    const prewarm = createComputerPrewarm(request, () => time);

    prewarm("bot-a");
    prewarm("bot-a");
    prewarm("bot-b");
    expect(request.mock.calls).toEqual([["bot-a"], ["bot-b"]]);

    time += PREWARM_INTERVAL_MS - 1;
    prewarm("bot-a");
    expect(request).toHaveBeenCalledTimes(2);

    time += 1;
    prewarm("bot-a");
    expect(request.mock.calls.at(-1)).toEqual(["bot-a"]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  test("a failed request stays silent and still counts toward the interval", async () => {
    const request = vi.fn(async () => { throw new Error("offline"); });
    const prewarm = createComputerPrewarm(request, () => 5_000);
    prewarm("bot-a");
    await Promise.resolve();
    prewarm("bot-a");
    expect(request).toHaveBeenCalledOnce();
  });
});
