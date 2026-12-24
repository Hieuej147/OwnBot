import { FILE_PREVIEW_OFFICE_TYPES } from "@ownbot/contracts";
import { strToU8, zipSync } from "fflate";
import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { button, click, mount, type, type Mounted } from "../bots/connectors/test-dom";
import OfficePreview from "./office-preview";

const relationshipNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relation = `xmlns:r="${relationshipNs}"`;
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

function zip(parts: Record<string, string | Uint8Array>) {
  return zipSync(Object.fromEntries(Object.entries(parts).map(([path, value]) => [path, typeof value === "string" ? strToU8(value) : value])));
}

let mounted: Mounted | undefined;
beforeEach(() => vi.stubGlobal("DOMParser", window.DOMParser));
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([FILE_PREVIEW_OFFICE_TYPES.xlsx, FILE_PREVIEW_OFFICE_TYPES.xlsm])("shows cached workbook cells, formatting, formulas and sheet tabs for %s", async (mime) => {
  const bytes = zip({
    "xl/workbook.xml": `<workbook ${relation}><sheets><sheet name="Totals" r:id="rId2"/><sheet name="Overview" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
    "xl/sharedStrings.xml": "<sst><si><r><t>Shared</t></r><r><t xml:space=\"preserve\"> text</t></r><rPh><t>Ignored</t></rPh></si></sst>",
    "xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="3"/><xf numFmtId="10"/><xf numFmtId="14"/><xf numFmtId="1"/></cellXfs></styleSheet>',
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Second sheet</t></is></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="1">
      <c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><f>1000+234</f><v>1234</v></c>
      <c r="C1" s="2"><v>0.125</v></c><c r="D1" s="3"><v>60</v></c>
      <c r="E1" t="b"><v>1</v></c><c r="F1" s="4"><v>6.8</v></c><c r="G1"><v>6.8</v></c>
      <c r="AZ201"><v>99999</v></c></row></sheetData><mergeCells><mergeCell ref="A1:A2"/></mergeCells></worksheet>`,
    "xl/vbaProject.bin": "Ignored macro bytes",
  });
  mounted = await mount(createElement(OfficePreview, { type: mime, bytes }));
  const { container } = mounted;
  expect(container.querySelector("table")?.getAttribute("aria-label")).toBe("Totals");
  expect(container.querySelector("th[scope=col]")?.textContent).toBe("A");
  expect(container.querySelector("th[scope=row]")?.textContent).toBe("1");
  expect(container.querySelector("td[rowspan='2']")?.textContent).toBe("Shared text");
  expect(container.querySelector('[role="status"]')?.textContent).toContain("truncated");
  expect(container.textContent).not.toContain("99999");
  for (const label of ["C1 12.50%", "D1 2/29/00", "E1 TRUE", "F1 7", "G1 6.8"]) expect(button(container, label)).toBeTruthy();
  await click(button(container, "B1 1,234"));
  expect(container.querySelector<HTMLInputElement>('[aria-label="Formula bar"]')?.value).toBe("=1000+234");
  await click(button(container, "Overview"));
  expect(container.querySelector("table")?.getAttribute("aria-label")).toBe("Overview");
  expect(container.querySelector<HTMLInputElement>('[aria-label="Formula bar"]')?.value).toBe("Second sheet");
  expect(container.querySelector('[role="status"]')).toBeNull();
});

test("renders a zoomable Word page with safe text, formatting, lists, tables and shared image URLs", async () => {
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:document-image");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const drawing = '<w:drawing><wp:docPr descr="Sample"/><a:blip r:embed="image"/></w:drawing>';
  const bytes = zip({
    "word/document.xml": `<w:document ${relation} xmlns:w="urn:word" xmlns:wp="urn:drawing" xmlns:a="urn:art"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Summary</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b/><w:i/><w:u w:val="single"/></w:rPr><w:t>Styled</w:t><w:br/><w:t>&lt;script&gt;</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Bullet</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Numbered</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      <w:p><w:r>${drawing}${drawing}<w:drawing><a:blip r:embed="external"/></w:drawing></w:r></w:p>
    </w:body></w:document>`,
    "word/numbering.xml": `<w:numbering xmlns:w="urn:word"><w:abstractNum w:abstractNumId="10"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="11"/></w:num></w:numbering>`,
    "word/_rels/document.xml.rels": '<Relationships><Relationship Id="image" Target="media/sample.png"/><Relationship Id="external" Target="media/external.png" TargetMode="External"/></Relationships>',
    "word/media/sample.png": png,
    "word/media/external.png": png,
  });
  mounted = await mount(createElement(OfficePreview, { type: FILE_PREVIEW_OFFICE_TYPES.docx, bytes }));
  const { container } = mounted;
  expect(container.querySelector("h2")?.textContent).toBe("Summary");
  expect(container.querySelector("u > em > strong")?.textContent).toBe("Styled");
  expect(container.querySelector("br")).toBeTruthy();
  expect(container.querySelector("script")).toBeNull();
  expect(container.textContent).toContain("<script>");
  expect(container.querySelector("ul > li")?.textContent).toBe("Bullet");
  expect(container.querySelector("ol > li")?.textContent).toBe("Numbered");
  expect(container.querySelector("td")?.textContent).toBe("Cell");
  expect(container.querySelectorAll('img[alt="Sample"][src="blob:document-image"]')).toHaveLength(2);
  expect(createUrl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "image/png" }));
  const zoom = container.querySelector<HTMLInputElement>('input[type="range"]')!;
  expect([zoom.min, zoom.max]).toEqual(["50", "200"]);
  await type(zoom, "200");
  expect(container.querySelector("output")?.textContent).toBe("200%");
  mounted.unmount();
  mounted = undefined;
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:document-image");
});

test("renders presentation cards in relationship order with titles, text frames and images", async () => {
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:slide-image");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const slide = (title: string, content: string, picture = "") => `<p:sld ${relation} xmlns:p="urn:slide" xmlns:a="urn:art"><p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:txBody><a:p><a:r><a:t>${content}</a:t></a:r><a:br/><a:r><a:t>Notes</a:t></a:r></a:p></p:txBody></p:sp>
    ${picture}</p:spTree></p:cSld></p:sld>`;
  const bytes = zip({
    "ppt/presentation.xml": `<presentation ${relation}><sldIdLst><sldId id="256" r:id="b"/><sldId id="257" r:id="a"/></sldIdLst></presentation>`,
    "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
    "ppt/slides/slide1.xml": slide("Closing", "Results"),
    "ppt/slides/slide2.xml": slide("Opening", "Agenda", '<p:pic><p:nvPicPr><p:cNvPr descr="Chart"/></p:nvPicPr><p:blipFill><a:blip r:embed="image"/></p:blipFill></p:pic>'),
    "ppt/slides/_rels/slide2.xml.rels": '<Relationships><Relationship Id="image" Target="../media/sample.png"/></Relationships>',
    "ppt/media/sample.png": png,
  });
  mounted = await mount(createElement(OfficePreview, { type: FILE_PREVIEW_OFFICE_TYPES.pptx, bytes }));
  const { container } = mounted;
  expect(container.firstElementChild?.firstElementChild?.textContent).toBe("2 slides");
  expect([...container.querySelectorAll("h3")].map((title) => title.textContent)).toEqual(["Opening", "Closing"]);
  expect(container.querySelector("section p")?.textContent).toBe("Agenda\nNotes");
  expect(container.querySelector('section img[alt="Chart"]')?.getAttribute("src")).toBe("blob:slide-image");
  expect(createUrl).toHaveBeenCalledOnce();
  mounted.unmount();
  mounted = undefined;
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:slide-image");
});

test("a malformed document has an error state", async () => {
  const bytes = zip({ "word/document.xml": "<document><body></document>" });
  mounted = await mount(createElement(OfficePreview, { type: FILE_PREVIEW_OFFICE_TYPES.docx, bytes }));
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toBe("Could not read this Office file.");
});

test("an over-limit Office entry shows the size error", async () => {
  const bytes = zip({ "word/document.xml": "<document><body/></document>" });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const centralDirectory = view.getUint32(bytes.length - 6, true);
  view.setUint32(centralDirectory + 24, 32 * 1024 * 1024 + 1, true);
  mounted = await mount(createElement(OfficePreview, { type: FILE_PREVIEW_OFFICE_TYPES.docx, bytes }));
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toBe("This file is too large to preview.");
});

test("formats dates and times that use custom number formats", async () => {
  const bytes = zip({
    "xl/workbook.xml": `<workbook ${relation}><sheets><sheet name="Dates" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/>
      <numFmt numFmtId="166" formatCode="[$-409]d mmm yyyy;@"/><numFmt numFmtId="167" formatCode="&quot;d&quot;0"/></numFmts>
      <cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="167"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">
      <c r="A1" s="1"><v>46024</v></c><c r="B1" s="2"><v>46024.5625</v></c><c r="C1" s="3"><v>46024</v></c><c r="D1" s="4"><v>7</v></c>
      </row></sheetData></worksheet>`,
  });
  mounted = await mount(createElement(OfficePreview, { type: FILE_PREVIEW_OFFICE_TYPES.xlsx, bytes }));
  for (const label of ["A1 02/01/2026", "B1 2026-01-02 13:30", "C1 2 Jan 2026", "D1 7"]) expect(button(mounted.container, label)).toBeTruthy();
});
