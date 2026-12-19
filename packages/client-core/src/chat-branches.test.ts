import { expect, test } from "vitest";
import { chatBranch, chatBranchHead, chatSiblingVersions } from "./chat-branches.ts";

const entry = (id: string, parentId: string | null, role: "user" | "assistant") => ({ parentId, message: { id, role } });

test("switching versions selects the sibling and its latest descendant without modifying other branches", () => {
  const entries = [
    entry("question", null, "user"), entry("answer-a", "question", "assistant"), entry("answer-b", "question", "assistant"),
    entry("follow-up", "answer-a", "user"), entry("answer-c", "question", "assistant"),
  ];
  const versions = chatSiblingVersions(entries);
  expect(versions.get("answer-b")).toEqual({ index: 2, count: 3, previous: "answer-a", next: "answer-c" });
  expect(versions.get("follow-up")).toBeUndefined();
  expect(chatBranch(entries, chatBranchHead(entries, versions.get("answer-b")!.previous!)).map(({ id }) => id))
    .toEqual(["question", "answer-a", "follow-up"]);
  expect(chatBranch(entries, "answer-c").map(({ id }) => id)).toEqual(["question", "answer-c"]);
  expect(entries).toHaveLength(5);
});
