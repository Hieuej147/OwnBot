import { FILE_PREVIEW_OFFICE_TYPES } from "@ownbot/contracts";
import { strToU8, zipSync } from "fflate";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { hasThumbnail, thumbnailFromPreview } from "./thumbnail";

const relation = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const zip = (parts: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(parts).map(([path, text]) => [path, strToU8(text)])));
const text = (type: "text/plain" | "text/markdown" | "text/csv", body: string) =>
  ({ kind: "text", type, text: body, partial: false, sizeBytes: body.length }) as const;
const media = (type: string, bytes: Uint8Array) => ({ kind: "media", type, bytes, sizeBytes: bytes.length }) as never;

beforeEach(() => vi.stubGlobal("DOMParser", new JSDOM().window.DOMParser));
afterEach(() => vi.unstubAllGlobals());

test("only small files that have readable content get a thumbnail", () => {
  expect(hasThumbnail({ name: "a.md", mediaType: "text/markdown", sizeBytes: 10 })).toBe(true);
  expect(hasThumbnail({ name: "a.md", mediaType: "text/markdown", sizeBytes: 3 * 1024 * 1024 })).toBe(false);
  expect(hasThumbnail({ name: "a.pdf", mediaType: "application/pdf", sizeBytes: 10 })).toBe(false);
  expect(hasThumbnail({ name: "a.mp4", mediaType: "video/mp4", sizeBytes: 10 })).toBe(false);
  expect(hasThumbnail({ name: "empty.txt", mediaType: "text/plain", sizeBytes: 0 })).toBe(false);
});

test("Markdown shows its first heading and plain text lines", () => {
  const body = "# Các thành phố\n\n## Hà Nội\n- **Thủ đô** của [Việt Nam](https://example.test)\n| a | b |\n|---|---|\n";
  expect(thumbnailFromPreview({ name: "thanhpho.md" }, text("text/markdown", body))).toEqual({
    kind: "page", title: "Các thành phố", lines: ["Hà Nội", "Thủ đô của Việt Nam", "| a | b |"],
  });
});

test("CSV shows its first rows and columns as a table, and code shows its first lines", () => {
  const csv = "Ngày,Loại,Số tiền,Ghi chú,Thừa\n02/01,Thu,18000000,\"Lương, tháng 1\",x\n";
  expect(thumbnailFromPreview({ name: "chi-tieu.csv" }, text("text/csv", csv))).toEqual({
    kind: "table", rows: [["Ngày", "Loại", "Số tiền", "Ghi chú"], ["02/01", "Thu", "18000000", "Lương, tháng 1"]],
  });
  expect(thumbnailFromPreview({ name: "main.py" }, text("text/plain", "def main():\n\treturn 1\n\n\n"))).toEqual({
    kind: "code", lines: ["def main():", "  return 1"],
  });
  expect(thumbnailFromPreview({ name: "blank.txt" }, text("text/plain", "\n\n"))).toEqual({ kind: "none" });
});

test("images and drawings become image blobs; PDFs and unreadable files keep their icon", () => {
  const svg = strToU8("<svg xmlns='http://www.w3.org/2000/svg'/>");
  const image = thumbnailFromPreview({ name: "logo.svg" }, media("image/svg+xml", svg));
  expect(image.kind === "image" && image.blob.type).toBe("image/svg+xml");
  expect(thumbnailFromPreview({ name: "a.pdf" }, media("application/pdf", Uint8Array.of(1)))).toEqual({ kind: "none" });
  expect(thumbnailFromPreview({ name: "bad.docx" }, media(FILE_PREVIEW_OFFICE_TYPES.docx, Uint8Array.of(1, 2)))).toEqual({ kind: "none" });
  expect(thumbnailFromPreview({ name: "big.md" }, { kind: "too_large", sizeBytes: 1 })).toEqual({ kind: "none" });
});

test("Word, Excel and PowerPoint files show their opening content", () => {
  const word = zip({
    "word/document.xml": `<w:document ${relation} xmlns:w="urn:word"><w:body>
      <w:p><w:r><w:t>Mở đầu</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>BÁO CÁO NGÂN SÁCH</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Tổng thu</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>20.500.000</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
  });
  expect(thumbnailFromPreview({ name: "bao-cao.docx" }, media(FILE_PREVIEW_OFFICE_TYPES.docx, word))).toEqual({
    kind: "page", title: "BÁO CÁO NGÂN SÁCH", lines: ["Mở đầu", "Tổng thu · 20.500.000"],
  });

  const workbook = zip({
    "xl/workbook.xml": `<workbook ${relation}><sheets><sheet name="Thu chi" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
      <row r="1"><c r="A1" t="inlineStr"><is><t>Ngày</t></is></c><c r="B1" t="inlineStr"><is><t>Thu</t></is></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>02/01</t></is></c><c r="B2"><v>18000000</v></c></row>
    </sheetData></worksheet>`,
  });
  expect(thumbnailFromPreview({ name: "ngan-sach.xlsx" }, media(FILE_PREVIEW_OFFICE_TYPES.xlsx, workbook))).toEqual({
    kind: "table", rows: [["Ngày", "Thu"], ["02/01", "18000000"]],
  });

  const deck = zip({
    "ppt/presentation.xml": `<p:presentation ${relation} xmlns:p="urn:p"><p:sldIdLst><p:sldId r:id="a"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/></Relationships>',
    "ppt/slides/slide1.xml": `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>
      <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Kế hoạch quý 1</a:t></a:r></a:p></p:txBody></p:sp>
      <p:sp><p:txBody><a:p><a:r><a:t>Ba mục tiêu</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:sld>`,
  });
  expect(thumbnailFromPreview({ name: "trinh-bay.pptx" }, media(FILE_PREVIEW_OFFICE_TYPES.pptx, deck))).toEqual({
    kind: "page", title: "Kế hoạch quý 1", lines: ["Ba mục tiêu"],
  });
});
