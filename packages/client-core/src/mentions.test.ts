import { describe, expect, test } from "vitest";
import { addressedBots, leadingAddress, mentionTag, typedAddress } from "@ownbot/contracts";
import { insertMention, mentionOptions, mentionParts, mentionQuery, wireText } from "./mentions.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const members = [{ botId: A, name: "Code" }, { botId: B, name: "Code Reviewer" }];

describe("composer mentions", () => {
  test("the @ list opens after a space or at the start, lists members by name start, and @everyone with two or more", () => {
    expect(mentionQuery("hi @Co", 6)).toEqual({ start: 3, query: "Co" });
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQuery("mail@x", 6)).toBeNull();
    expect(mentionOptions(members, "code r").map((option) => option.kind === "member" ? option.member.name : "everyone")).toEqual(["Code Reviewer"]);
    expect(mentionOptions(members, "co").map((option) => option.kind === "member" ? option.member.name : "everyone")).toEqual(["Code", "Code Reviewer"]);
    expect(mentionOptions(members, "ev").map((option) => option.kind)).toEqual(["everyone"]);
    expect(mentionOptions([members[0]!], "")).toHaveLength(1);
    expect(insertMention("hi @Co there", 3, 6, "Code Reviewer")).toEqual({ text: "hi @Code Reviewer there", caret: 18 });
  });

  test("a picked name is sent as its tag, so look-alike names reach the right bot; parts show it as a chip", () => {
    const text = wireText("@Code Reviewer and @Code look", [members[1]!, members[0]!]);
    expect(text).toBe(`${mentionTag("Code Reviewer", B)} and ${mentionTag("Code", A)} look`);
    expect(leadingAddress(text).mentions.map((mention) => mention.botId)).toEqual([B, A]);
    expect(mentionParts(text)).toEqual([
      { kind: "mention", name: "Code Reviewer", botId: B }, { kind: "text", text: " and " }, { kind: "mention", name: "Code", botId: A }, { kind: "text", text: " look" },
    ]);
  });

  test("server address rules: opening mentions only, typed names by the longest exact name, @everyone, ineligible bots are references", () => {
    expect(addressedBots(members, `Thanks ${mentionTag("Code", A)}`)).toEqual([]);
    expect(typedAddress(members, "@code reviewer, @Code ideas?")).toEqual([B, A]);
    expect(typedAddress(members, "@Codex hi")).toEqual([]);
    expect(typedAddress([...members, { botId: "c", name: "Code" }], "@Code hi")).toEqual([]);
    expect(addressedBots(members, "@everyone ideas")).toEqual([A, B]);
    expect(addressedBots([members[0]!], `${mentionTag("Code Reviewer", B)} hi`)).toEqual([]);
  });
});
