import { describe, expect, it } from "vitest";
import { botsWithNewMessages } from "./bot-activity";

const T1 = "2026-10-14T10:00:00.000Z";
const T2 = "2026-10-14T10:05:00.000Z";

describe("botsWithNewMessages", () => {
  it("reports a closed bot whose latest message is newer", () => {
    const before = [{ id: "a", lastActivityAt: T1 }, { id: "b", lastActivityAt: T1 }];
    const after = [{ id: "a", lastActivityAt: T1 }, { id: "b", lastActivityAt: T2 }];
    expect(botsWithNewMessages(before, after, "a")).toEqual(["b"]);
  });

  it("reports a bot that had no message before", () => {
    const before = [{ id: "a", lastActivityAt: T1 }, { id: "b", lastActivityAt: null }];
    const after = [{ id: "a", lastActivityAt: T1 }, { id: "b", lastActivityAt: T1 }];
    expect(botsWithNewMessages(before, after, "a")).toEqual(["b"]);
  });

  it("never reports the open bot", () => {
    const before = [{ id: "a", lastActivityAt: T1 }];
    const after = [{ id: "a", lastActivityAt: T2 }];
    expect(botsWithNewMessages(before, after, "a")).toEqual([]);
  });

  it("ignores unchanged, older and cleared activity", () => {
    const before = [
      { id: "a", lastActivityAt: T1 },
      { id: "b", lastActivityAt: T2 },
      { id: "c", lastActivityAt: T1 },
    ];
    const after = [
      { id: "a", lastActivityAt: T1 },
      { id: "b", lastActivityAt: T1 },
      { id: "c", lastActivityAt: null },
    ];
    expect(botsWithNewMessages(before, after, "x")).toEqual([]);
  });

  it("does not treat a bot that just appeared in the list as having a new message", () => {
    const before = [{ id: "a", lastActivityAt: T1 }];
    const after = [{ id: "a", lastActivityAt: T1 }, { id: "new", lastActivityAt: T2 }];
    expect(botsWithNewMessages(before, after, "a")).toEqual([]);
  });
});
