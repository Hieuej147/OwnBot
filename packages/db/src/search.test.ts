import { describe, expect, test } from "vitest";
import { parseHeadline } from "./repos/search.ts";

const START = "\uE000";
const STOP = "\uE001";

describe("parseHeadline", () => {
  test("splits ts_headline output into plain and highlighted segments", () => {
    expect(parseHeadline(`Xin ${START}chào${STOP} các ${START}bạn${STOP}!`)).toEqual([
      { text: "Xin ", highlight: false },
      { text: "chào", highlight: true },
      { text: " các ", highlight: false },
      { text: "bạn", highlight: true },
      { text: "!", highlight: false },
    ]);
  });

  test("merges adjacent segments of the same kind and drops empty ones", () => {
    expect(parseHeadline(`${START}a${STOP}${START}b${STOP} c${START}${STOP}`)).toEqual([
      { text: "ab", highlight: true },
      { text: " c", highlight: false },
    ]);
  });

  test("text without markers is one plain segment and HTML stays text", () => {
    expect(parseHeadline("<b>not bold</b> `code`")).toEqual([
      { text: "<b>not bold</b> code", highlight: false },
    ]);
    expect(parseHeadline("")).toEqual([]);
  });

  test("cleans markdown across highlighted segments and at a clipped bold boundary", () => {
    expect(parseHeadline(`## **Tide-${START}Keeper${STOP}'s Daughter** Every`)).toEqual([
      { text: "Tide-", highlight: false },
      { text: "Keeper", highlight: true },
      { text: "'s Daughter Every", highlight: false },
    ]);
    expect(parseHeadline(`Tide-${START}Keeper${STOP}'s Daughter** Every`)).toEqual([
      { text: "Tide-", highlight: false },
      { text: "Keeper", highlight: true },
      { text: "'s Daughter Every", highlight: false },
    ]);
  });

  test("keeps astral characters intact", () => {
    expect(parseHeadline(`🎉 ${START}𝒳${STOP}`)).toEqual([
      { text: "🎉 ", highlight: false },
      { text: "𝒳", highlight: true },
    ]);
  });
});
