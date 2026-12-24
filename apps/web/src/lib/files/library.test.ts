import { expect, test } from "vitest";
import { fileKind, matchesFileSearch } from "./library";

test.each([
  ["photo.png", "image/png", "images"],
  ["call.mp3", "audio/mpeg", "media"],
  ["report.pdf", "application/pdf", "documents"],
  ["notes.txt", "text/plain", "documents"],
  ["script.py", "text/plain", "code"],
  ["budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheets"],
  ["data.csv", "text/csv", "sheets"],
  ["deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "slides"],
  ["config.json", "application/json", "code"],
  ["bundle.zip", "application/zip", "other"],
] as const)("%s is %s", (name, mediaType, kind) => {
  expect(fileKind({ name, mediaType })).toBe(kind);
});

test("search ignores case, accents and word order", () => {
  expect(matchesFileSearch({ name: "Báo cáo ngân sách.docx" }, "ngan BAO")).toBe(true);
  expect(matchesFileSearch({ name: "Đề xuất.md" }, "de xuat")).toBe(true);
  expect(matchesFileSearch({ name: "notes.md" }, "  ")).toBe(true);
  expect(matchesFileSearch({ name: "notes.md" }, "budget")).toBe(false);
});
