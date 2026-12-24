import { unzipSync } from "fflate";

const MAX_ENTRIES = 2_000;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export class OfficePreviewTooLarge extends Error {
  constructor() {
    super("This file is too large to preview.");
  }
}

export function openOfficeArchive(bytes: Uint8Array) {
  if (bytes.length < 22) throw new Error("Invalid Office archive");
  const files = new Map<string, Uint8Array>();
  let total = 0;
  return {
    files,
    // A filter-only pass checks counts and sizes before any requested part is inflated.
    read(paths: Iterable<string>) {
      const wanted = new Set(paths);
      const sizes = new Map<string, number>();
      let count = 0;
      let requested = 0;
      unzipSync(bytes, { filter: ({ name, size, originalSize, compression }) => {
        if (++count > MAX_ENTRIES) throw new OfficePreviewTooLarge();
        if (!wanted.has(name) || files.has(name)) return false;
        if (sizes.has(name) || (compression === 0 && size !== originalSize)) throw new Error("Invalid Office archive entry");
        if (originalSize > MAX_ENTRY_BYTES || total + requested + originalSize > MAX_TOTAL_BYTES) throw new OfficePreviewTooLarge();
        sizes.set(name, originalSize);
        requested += originalSize;
        return false;
      } });
      if (!sizes.size) return;
      const parts = unzipSync(bytes, { filter: ({ name }) => sizes.has(name) });
      const entries = Object.entries(parts);
      if (entries.some(([name, part]) => part.byteLength !== sizes.get(name))) throw new Error("Invalid Office archive entry size");
      for (const [name, part] of entries) files.set(name, part);
      total += requested;
    },
  };
}

export type OfficeArchive = ReturnType<typeof openOfficeArchive>;

export function elements(parent: Element | undefined, name?: string): Element[] {
  return parent ? Array.from(parent.children).filter((node) => !name || node.localName === name) : [];
}

export function child(parent: Element | undefined, name: string): Element | undefined {
  for (let node = parent?.firstElementChild; node; node = node.nextElementSibling) {
    if (node.localName === name) return node;
  }
}

export function attr(element: Element | undefined, name: string): string | undefined {
  const value = element && Array.from(element.attributes).find((entry) => entry.localName === name);
  return value?.value;
}

export function officeXml(archive: OfficeArchive, path: string, root: string): Element | undefined {
  const bytes = archive.files.get(path);
  if (!bytes) return;
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  // Office parts do not require DTDs. Reject entities before the XML parser sees them.
  if (/<!DOCTYPE\b/i.test(text)) throw new Error("Invalid Office XML document type");
  let tags = 0;
  for (let offset = text.indexOf("<"); offset !== -1; offset = text.indexOf("<", offset + 1)) {
    if (++tags > 250_000) throw new OfficePreviewTooLarge();
  }
  const document = new DOMParser().parseFromString(text, "application/xml");
  if (document.documentElement.localName !== root || document.getElementsByTagNameNS("*", "parsererror").length) {
    throw new Error("Invalid Office XML");
  }
  return document.documentElement;
}

export function requireOfficeXml(archive: OfficeArchive, path: string, root: string): Element {
  const element = officeXml(archive, path, root);
  if (!element) throw new Error("Missing Office document part");
  return element;
}

export function relationshipId(element: Element, name = "id"): string | null {
  return element.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", name)
    ?? element.getAttributeNS("http://purl.oclc.org/ooxml/officeDocument/relationships", name);
}

function packagePath(directory: string, target: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(target);
  } catch {
    return;
  }
  if (!path || /[:?#\\\p{Cc}]/u.test(path) || path.startsWith("//")) return;
  const parts = path.startsWith("/") ? [] : directory.split("/");
  for (const part of path.split("/")) {
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

export function relationshipPath(part: string): string {
  const slash = part.lastIndexOf("/");
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

export function officeRelationships(archive: OfficeArchive, part: string): Map<string, string> {
  const root = officeXml(archive, relationshipPath(part), "Relationships");
  const paths = new Map<string, string>();
  for (const relation of elements(root, "Relationship")) {
    const id = relation.getAttribute("Id");
    const target = relation.getAttribute("Target");
    if (!id || !target || relation.getAttribute("TargetMode") === "External") continue;
    const path = packagePath(part.slice(0, part.lastIndexOf("/")), target);
    if (path) paths.set(id, path);
  }
  return paths;
}

export interface OfficeImage {
  path: string;
  alt: string;
}

export function readOfficeImages(archive: OfficeArchive, paths: Iterable<string>): ReadonlyMap<string, Uint8Array> {
  const wanted = new Set(paths);
  archive.read(wanted);
  return new Map([...archive.files].filter(([path]) => wanted.has(path)));
}

export function embeddedImage(relationships: Map<string, string>, directory: string, blip: Element, alt: string): OfficeImage | undefined {
  const path = relationships.get(relationshipId(blip, "embed") ?? "");
  if (path?.startsWith(`${directory}/`) && /\.(?:png|jpe?g|gif)$/i.test(path)) return { path, alt };
}

export function officeImageBlob(bytes: Uint8Array): Blob | undefined {
  const matches = (signature: number[]) => signature.every((byte, index) => byte === bytes[index]);
  if (matches([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return new Blob([bytes.slice()], { type: "image/png" });
  if (matches([0xff, 0xd8, 0xff])) return new Blob([bytes.slice()], { type: "image/jpeg" });
  if (matches([0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return new Blob([bytes.slice()], { type: "image/gif" });
  }
}
