import { expect, test } from "vitest";
import { addressedBots, channelMentions, followUpKind, leadingAddress, mentionTag, plainMentionText, typedAddress } from "./channel-mentions.ts";

const reviewer = { botId: "eab4697d-29b1-49ac-9d8f-01ca1a58ac22", name: "Code Reviewer" };
const author = { botId: "963a5814-dd7a-47a4-9f21-eb2d4047db30", name: "Code" };
const roster = [author, reviewer];

test("persisted tags display with UTF-16 offsets and in-body tags are references", () => {
  const tag = `@[${reviewer.name}](bot:${reviewer.botId.toUpperCase()})`;
  const text = `🧪 Compare notes with ${tag}.`;
  expect(channelMentions(text)).toEqual([{ ...reviewer, start: text.indexOf(tag), end: text.indexOf(tag) + tag.length }]);
  expect(plainMentionText(text)).toBe("🧪 Compare notes with @Code Reviewer.");
  expect(addressedBots(roster, text)).toEqual([]);
  expect(leadingAddress(`${mentionTag(reviewer.name, reviewer.botId)}, Please check this.`).mentions).toHaveLength(1);
});

test("only eligible and unambiguous addresses become recipients", () => {
  expect(typedAddress(roster, "@code reviewer, take a look")).toEqual([reviewer.botId]);
  expect(typedAddress([...roster, { ...reviewer, botId: crypto.randomUUID() }], "@code reviewer, take a look")).toEqual([]);
  expect(addressedBots(roster, `${mentionTag(reviewer.name, reviewer.botId)} & @everyone, ideas?`)).toEqual([reviewer.botId, author.botId]);
  expect(addressedBots(roster, "@everyone’s notes are ready.")).toEqual([]);
  expect(addressedBots([author], `${mentionTag(reviewer.name, reviewer.botId)}: here is the brief`)).toEqual([]);
});

test("continuation, adjustment and a new request have distinct routing intent", () => {
  expect(followUpKind("  RESUME the inventory check.")).toBe("continue");
  expect(followUpKind("Actually, the weekly report will do.")).toBe("follow_up");
  expect(followUpKind("Find last month's receipt.")).toBeNull();
});
