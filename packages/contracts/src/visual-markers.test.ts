import { expect, test } from "vitest";
import { placedVisualIds, splitVisualMarkers, stripVisualMarkers } from "./a2ui.ts";

const first = "0f8e2a4c-1b2d-4e5f-8a9b-0c1d2e3f4a5b";
const second = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";

test("places each visual at its marker line, in reading order", () => {
  const answer = `## Load balancer\nIt spreads requests.\n[[visual:${first}]]\n## HTTPS\n  [[visual:${second.toUpperCase()}]]  \nThe end.`;
  expect(splitVisualMarkers(answer)).toEqual([
    { kind: "text", text: "## Load balancer\nIt spreads requests." },
    { kind: "visual", surfaceId: first },
    { kind: "text", text: "## HTTPS" },
    { kind: "visual", surfaceId: second },
    { kind: "text", text: "The end." },
  ]);
  expect(placedVisualIds(answer)).toEqual([first, second]);
});

test("keeps markers in code, inside a sentence, or with a malformed ID as text", () => {
  const answer = `\`\`\`md\n[[visual:${first}]]\n\`\`\`\nSee [[visual:${first}]] here.\n[[visual:not-an-id]]`;
  expect(splitVisualMarkers(answer)).toEqual([{ kind: "text", text: answer }]);
  expect(placedVisualIds(answer)).toEqual([]);
});

test("a visual placed twice keeps its first place", () => {
  expect(placedVisualIds(`[[visual:${first}]]\ntext\n[[visual:${first}]]`)).toEqual([first]);
});

test("hides a marker that is still streaming in, and only while streaming", () => {
  expect(splitVisualMarkers("Intro\n[[visu", { streaming: true })).toEqual([{ kind: "text", text: "Intro" }]);
  expect(splitVisualMarkers(`Intro\n[[visual:${first.slice(0, 12)}`, { streaming: true })).toEqual([{ kind: "text", text: "Intro" }]);
  expect(splitVisualMarkers("Intro\n[[visu")).toEqual([{ kind: "text", text: "Intro\n[[visu" }]);
  expect(splitVisualMarkers("Intro\n[[visual is a word]]", { streaming: true })).toEqual([{ kind: "text", text: "Intro\n[[visual is a word]]" }]);
});

test("text-only places drop the markers", () => {
  expect(stripVisualMarkers(`Intro\n\n[[visual:${first}]]\n\nNext part`)).toBe("Intro\n\nNext part");
  expect(stripVisualMarkers("Nothing to strip [[x]]")).toBe("Nothing to strip [[x]]");
});
