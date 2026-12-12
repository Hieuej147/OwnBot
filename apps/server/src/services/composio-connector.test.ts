import { describe, expect, test, vi } from "vitest";
import { ComposioRequestError } from "@ownbot/adapters";
import { createToolkitCatalog } from "./composio-connector.ts";

const signal = new AbortController().signal;

describe("composio toolkit catalog", () => {
  test("lists only allowed toolkits with Composio's name and an https logo, cached", async () => {
    let time = 0;
    const describeToolkits = vi.fn(async () => [
      { slug: "GITHUB", name: "GitHub", logo: "https://logos.example/github.svg" },
      { slug: "gmail", name: "Gmail", logo: "http://logos.example/gmail.svg" },
      { slug: "notion", name: "Notion", logo: "https://user:pass@logos.example/notion.svg" },
      { slug: "unlisted", name: "Unlisted", logo: null },
    ]);
    const catalog = createToolkitCatalog({ toolkits: new Set(["gmail", "github", "notion", "slack"]), describe: describeToolkits, now: () => time });
    const items = await catalog(signal);
    expect(items).toEqual([
      { slug: "github", name: "GitHub", logo: "https://logos.example/github.svg" },
      { slug: "gmail", name: "Gmail", logo: null },
      { slug: "notion", name: "Notion", logo: null },
      { slug: "slack", name: "slack", logo: null },
    ]);
    expect(describeToolkits).toHaveBeenCalledWith({ slugs: ["github", "gmail", "notion", "slack"], signal });
    time = 59 * 60 * 1000;
    expect(await catalog(signal)).toBe(items);
    time = 61 * 60 * 1000;
    await catalog(signal);
    expect(describeToolkits).toHaveBeenCalledTimes(2);
  });

  test("lists slugs without logos when Composio cannot be reached, and asks again next time", async () => {
    const describeToolkits = vi.fn()
      .mockRejectedValueOnce(new ComposioRequestError("unavailable", { errorName: "Error" }))
      .mockResolvedValueOnce([{ slug: "gmail", name: "Gmail", logo: "https://logos.example/gmail.svg" }]);
    const catalog = createToolkitCatalog({ toolkits: new Set(["gmail"]), describe: describeToolkits, now: () => 0 });
    expect(await catalog(signal)).toEqual([{ slug: "gmail", name: "gmail", logo: null }]);
    expect(await catalog(signal)).toEqual([{ slug: "gmail", name: "Gmail", logo: "https://logos.example/gmail.svg" }]);
  });

  test("an unexpected error is not swallowed", async () => {
    const catalog = createToolkitCatalog({ toolkits: new Set(["gmail"]), describe: async () => { throw new TypeError("bug"); } });
    await expect(catalog(signal)).rejects.toThrow("bug");
  });
});
