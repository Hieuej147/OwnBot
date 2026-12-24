import {
  OfficePreviewTooLarge, attr, child, elements, embeddedImage, officeRelationships, officeXml,
  openOfficeArchive, readOfficeImages, relationshipPath, requireOfficeXml, type OfficeImage,
} from "./office-archive";

const DOCUMENT = "word/document.xml";

type Run = { kind: "text"; text: string; bold: boolean; italic: boolean; underline: boolean }
  | { kind: "break" } | { kind: "image"; image: OfficeImage };

interface Paragraph {
  kind: "paragraph";
  runs: Run[];
  heading?: number;
  list?: { id: string; level: number; ordered: boolean };
}

export type WordBlock = Paragraph | { kind: "table"; rows: WordBlock[][][] };

function numbering(root: Element | undefined) {
  const abstract = new Map(elements(root, "abstractNum").map((entry) => [attr(entry, "abstractNumId"), entry]));
  const definitions = new Map(elements(root, "num").map((entry) => [attr(entry, "numId"), entry]));
  return (id: string, level: number) => {
    const number = definitions.get(id);
    const base = abstract.get(attr(child(number, "abstractNumId"), "val"));
    const override = elements(number, "lvlOverride").find((entry) => Number(attr(entry, "ilvl")) === level);
    const style = child(override, "lvl") ?? elements(base, "lvl").find((entry) => Number(attr(entry, "ilvl")) === level);
    return attr(child(style, "numFmt"), "val") !== "bullet";
  };
}

function enabled(properties: Element | undefined, name: string): boolean {
  const property = child(properties, name);
  return !!property && !/^(?:0|false|off|none)$/i.test(attr(property, "val") ?? "");
}

export function parseWordDocument(bytes: Uint8Array) {
  const archive = openOfficeArchive(bytes);
  archive.read([DOCUMENT, "word/numbering.xml", relationshipPath(DOCUMENT)]);
  const body = child(requireOfficeXml(archive, DOCUMENT, "document"), "body");
  if (!body) throw new Error("Missing Word document body");
  const relationships = officeRelationships(archive, DOCUMENT);
  const ordered = numbering(officeXml(archive, "word/numbering.xml", "numbering"));
  const assets = new Set<string>();

  function readRun(run: Element): Run[] {
    const properties = child(run, "rPr");
    const bold = enabled(properties, "b");
    const italic = enabled(properties, "i");
    const underline = enabled(properties, "u");
    return elements(run).flatMap((part): Run[] => {
      switch (part.localName) {
        case "t": case "tab": return [{ kind: "text", text: part.localName === "tab" ? "\t" : part.textContent ?? "", bold, italic, underline }];
        case "br": case "cr": return [{ kind: "break" }];
        case "drawing": {
          const properties = part.getElementsByTagNameNS("*", "docPr")[0];
          const alt = properties?.getAttribute("descr") || properties?.getAttribute("title") || "Document image";
          return Array.from(part.getElementsByTagNameNS("*", "blip")).flatMap((blip): Run[] => {
            const image = embeddedImage(relationships, "word/media", blip, alt);
            if (!image) return [];
            assets.add(image.path);
            return [{ kind: "image", image }];
          });
        }
        default: return [];
      }
    });
  }

  function paragraph(element: Element): Paragraph {
    const properties = child(element, "pPr");
    const style = attr(child(properties, "pStyle"), "val") ?? "";
    const heading = /^heading([1-6])$/i.exec(style);
    const list = child(properties, "numPr");
    const id = attr(child(list, "numId"), "val");
    const level = Math.min(Math.max(Number(attr(child(list, "ilvl"), "val")) || 0, 0), 8);
    return {
      kind: "paragraph",
      runs: elements(element).flatMap((part) => {
        if (part.localName === "r") return readRun(part);
        if (part.localName === "hyperlink" || part.localName === "fldSimple") return elements(part, "r").flatMap(readRun);
        return [];
      }),
      heading: heading ? Number(heading[1]) : /^title$/i.test(style) ? 1 : undefined,
      list: id && id !== "0" ? { id, level, ordered: ordered(id, level) } : undefined,
    };
  }

  function blocks(parent: Element, depth = 0): WordBlock[] {
    if (depth > 12) throw new OfficePreviewTooLarge();
    return elements(parent).flatMap((element): WordBlock[] => {
      if (element.localName === "p") return [paragraph(element)];
      if (element.localName === "tbl") return [{ kind: "table", rows: elements(element, "tr").map((row) =>
        elements(row, "tc").map((cell) => blocks(cell, depth + 1))) }];
      return [];
    });
  }

  const content = blocks(body);
  return { blocks: content, files: readOfficeImages(archive, assets) };
}
