import { describe, expect, test } from "vitest";
import {
  type Transcript,
  exportFilename,
  transcriptJson,
  transcriptMarkdown,
} from "./thread-export.ts";

const THREAD_ID = "0b6c1f9e-1111-4222-8333-944445555666";

function transcript(overrides: Partial<Transcript["thread"]> = {}, texts: string[] = []): Transcript {
  return {
    exportedAt: new Date("2026-10-14T12:00:00.000Z"),
    bot: { id: "bot-1", name: "Trợ lý *chính*" },
    thread: {
      id: THREAD_ID,
      title: "Thời tiết",
      createdAt: new Date("2026-10-14T09:00:00.000Z"),
      archivedAt: null,
      ...overrides,
    },
    messages: texts.map((text, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      text,
      createdAt: new Date(Date.UTC(2026, 9, 14, 10, index)),
    })),
  };
}

/**
 * Just enough of CommonMark's fenced code block rules (spec 4.5) to check the structure: the
 * lines outside any fence, the lines inside each fence, and whether a fence was left open.
 */
function scanFences(markdown: string) {
  const outside: string[] = [];
  const blocks: string[] = [];
  let fence: { char: string; length: number } | undefined;
  let current: string[] = [];
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1]!.startsWith("`") && open[2]!.includes("`"))) {
        fence = { char: open[1]![0]!, length: open[1]!.length };
        current = [];
      } else {
        outside.push(line);
      }
      continue;
    }
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
      blocks.push(current.join("\n"));
      fence = undefined;
    } else {
      current.push(line);
    }
  }
  return { outside, blocks, unclosed: fence !== undefined };
}

describe("transcriptMarkdown", () => {
  test("header with title, bot and times, then one section per message in order", () => {
    const markdown = transcriptMarkdown(transcript({}, ["Xin chào", "Chào bạn!"]));
    expect(markdown).toBe(
      [
        "# Thời tiết",
        "",
        "- Bot: Trợ lý \\*chính\\*",
        `- Thread: ${THREAD_ID}`,
        "- Created: 2026-10-14T09:00:00.000Z",
        "- Exported: 2026-10-14T12:00:00.000Z",
        "- Messages: 2",
        "",
        "## User · 2026-10-14T10:00:00.000Z",
        "",
        "```",
        "Xin chào",
        "```",
        "",
        "## Assistant · 2026-10-14T10:01:00.000Z",
        "",
        "```",
        "Chào bạn!",
        "```",
        "",
      ].join("\n"),
    );
  });

  test("message Markdown, backticks and HTML cannot break the structure", () => {
    const texts = [
      "```js\nconsole.log(1)\n```",
      "````\nfour backticks\n````",
      "unclosed ```\n```python\nnever closed",
      "# Not a heading\n## Nor this\n- nor a list",
      "<script>alert(1)</script>\n<!-- comment",
      "~~~\ntilde fence\n~~~",
      "a`b``c```d````````e",
      "",
      "line1\r\nline2",
      "    ```` indented\n```\n",
    ];
    const markdown = transcriptMarkdown(transcript({}, texts));
    const { outside, blocks, unclosed } = scanFences(markdown);

    expect(unclosed).toBe(false);
    expect(blocks).toEqual(texts.map((text) => text.split(/\r\n|\r|\n/).join("\n")));
    expect(outside.filter((line) => line.startsWith("#"))).toEqual([
      "# Thời tiết",
      ...texts.map((_, index) =>
        expect.stringMatching(index % 2 === 0 ? /^## User · / : /^## Assistant · /),
      ),
    ]);
  });

  test("title, bot name and unknown roles are escaped onto one literal line", () => {
    const base = transcript({ title: "# *Hi* [x](javascript:alert(1)) <b>\n## injected" }, ["x"]);
    const markdown = transcriptMarkdown({
      ...base,
      bot: { id: "b", name: "Bot`s <i>name</i>\r\n- item" },
      messages: [{ ...base.messages[0]!, role: "## weird" }],
    });
    const lines = markdown.split("\n");

    expect(lines[0]).toBe(
      "# \\# \\*Hi\\* \\[x\\]\\(javascript\\:alert\\(1\\)\\) \\<b\\> \\#\\# injected",
    );
    expect(lines[2]).toBe("- Bot: Bot\\`s \\<i\\>name\\<\\/i\\> \\- item");
    expect(lines).toContain("## \\#\\# weird · 2026-10-14T10:00:00.000Z");
    expect(lines.filter((line) => line.startsWith("## injected"))).toEqual([]);
  });

  test("an untitled, archived thread", () => {
    const markdown = transcriptMarkdown(
      transcript({ title: null, archivedAt: new Date("2026-10-14T11:00:00.000Z") }),
    );
    expect(markdown.split("\n").slice(0, 8)).toEqual([
      "# Untitled chat",
      "",
      "- Bot: Trợ lý \\*chính\\*",
      `- Thread: ${THREAD_ID}`,
      "- Created: 2026-10-14T09:00:00.000Z",
      "- Archived: 2026-10-14T11:00:00.000Z",
      "- Exported: 2026-10-14T12:00:00.000Z",
      "- Messages: 0",
    ]);
  });
});

describe("transcriptJson", () => {
  test("versioned document with bot, thread and messages in order", () => {
    const parsed = JSON.parse(transcriptJson(transcript({}, ["Xin chào", "```code```"])));
    expect(parsed).toEqual({
      format: "ownbot.thread-export",
      version: 1,
      exportedAt: "2026-10-14T12:00:00.000Z",
      bot: { id: "bot-1", name: "Trợ lý *chính*" },
      thread: {
        id: THREAD_ID,
        title: "Thời tiết",
        createdAt: "2026-10-14T09:00:00.000Z",
        archivedAt: null,
      },
      messages: [
        { id: "m0", role: "user", text: "Xin chào", createdAt: "2026-10-14T10:00:00.000Z" },
        { id: "m1", role: "assistant", text: "```code```", createdAt: "2026-10-14T10:01:00.000Z" },
      ],
    });
  });
});

describe("exportFilename", () => {
  const cases: Array<[string | null, string]> = [
    ["Thời tiết Hà Nội", "thoi-tiet-ha-noi"],
    ["Đường đi ĐÀ LẠT", "duong-di-da-lat"],
    ["Plans for Q4!", "plans-for-q4"],
    ['"; rm -rf / #', "rm-rf"],
    ["../../etc/passwd", "etc-passwd"],
    ["🎉🎉", "chat"],
    ["!!!", "chat"],
    [null, "chat"],
  ];

  test.each(cases)("%j → %s-<id>", (title, slug) => {
    const name = exportFilename(transcript({ title }), "md");
    expect(name).toBe(`${slug}-0b6c1f9e.md`);
  });

  test("always short, ASCII and safe inside a quoted header value", () => {
    for (const title of ["x".repeat(500), `${"ả".repeat(80)} end`, "a\r\nb\"c\\d;e"]) {
      const name = exportFilename(transcript({ title }), "json");
      expect(name).toMatch(/^[a-z0-9-]+\.json$/);
      expect(name.length).toBeLessThanOrEqual(50 + 1 + 8 + 5);
    }
  });
});
