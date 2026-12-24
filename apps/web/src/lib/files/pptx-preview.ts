import {
  child, elements, embeddedImage, officeRelationships, openOfficeArchive, readOfficeImages, relationshipId, relationshipPath, requireOfficeXml,
  type OfficeImage,
} from "./office-archive";

const PRESENTATION = "ppt/presentation.xml";

function frameText(element: Element) {
  return elements(child(element, "txBody"), "p").map((paragraph) => elements(paragraph).map((run) =>
    run.localName === "br" ? "\n" : child(run, "t")?.textContent ?? "").join("")).join("\n");
}

export function parsePresentation(bytes: Uint8Array) {
  const archive = openOfficeArchive(bytes);
  archive.read([PRESENTATION, relationshipPath(PRESENTATION)]);
  const deck = requireOfficeXml(archive, PRESENTATION, "presentation");
  const order = officeRelationships(archive, PRESENTATION);
  const paths = elements(child(deck, "sldIdLst"), "sldId").map((entry) => {
    const path = order.get(relationshipId(entry) ?? "");
    if (!path?.startsWith("ppt/") || !path.endsWith(".xml")) throw new Error("Missing presentation slide");
    return path;
  });
  archive.read(paths.flatMap((path) => [path, relationshipPath(path)]));

  const slides = paths.map((path) => {
    const root = requireOfficeXml(archive, path, "sld");
    const tree = child(child(root, "cSld"), "spTree");
    const relationships = officeRelationships(archive, path);
    let title = "";
    const frames: string[] = [];
    const images: OfficeImage[] = [];
    for (const shape of Array.from(tree?.getElementsByTagNameNS("*", "sp") ?? [])) {
      const text = frameText(shape);
      if (!text) continue;
      const type = child(child(child(shape, "nvSpPr"), "nvPr"), "ph")?.getAttribute("type");
      if (!title && (type === "title" || type === "ctrTitle")) title = text;
      else frames.push(text);
    }
    for (const picture of Array.from(tree?.getElementsByTagNameNS("*", "pic") ?? [])) {
      const properties = child(child(picture, "nvPicPr"), "cNvPr");
      const alt = properties?.getAttribute("descr") || properties?.getAttribute("name") || "Slide image";
      const blip = child(child(picture, "blipFill"), "blip");
      const image = blip && embeddedImage(relationships, "ppt/media", blip, alt);
      if (image) images.push(image);
    }
    return { title, frames, images };
  });
  return { slides, files: readOfficeImages(archive, slides.flatMap(({ images }) => images.map(({ path }) => path))) };
}
