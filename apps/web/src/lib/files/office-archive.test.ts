import { strToU8, zipSync } from "fflate";
import { JSDOM } from "jsdom";
import { afterEach, expect, test, vi } from "vitest";
import { OfficePreviewTooLarge, officeImageBlob, openOfficeArchive, requireOfficeXml } from "./office-archive";

const MIB = 1024 * 1024;

function archiveWithDeclaredSizes(sizes: number[]) {
  const bytes = zipSync(Object.fromEntries(sizes.map((_, index) => [`entry${index}.xml`, strToU8("<doc/>")])));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let entry = view.getUint32(bytes.length - 6, true);
  for (const size of sizes) {
    view.setUint32(entry + 24, size, true);
    entry += 46 + view.getUint16(entry + 28, true) + view.getUint16(entry + 30, true) + view.getUint16(entry + 32, true);
  }
  return bytes;
}

afterEach(() => vi.unstubAllGlobals());

test("skips unused entries and rejects a needed entry over 32 MiB before inflating", () => {
  const archive = openOfficeArchive(archiveWithDeclaredSizes([32 * MIB + 1, 6]));
  archive.read(["entry1.xml"]);
  expect([...archive.files.keys()]).toEqual(["entry1.xml"]);
  expect(() => archive.read(["entry0.xml"])).toThrow(OfficePreviewTooLarge);
});

test("rejects over 64 MiB in needed entries before inflating the set", () => {
  const archive = openOfficeArchive(archiveWithDeclaredSizes([32 * MIB, 32 * MIB, 6]));
  expect(() => archive.read(["entry0.xml", "entry1.xml", "entry2.xml"])).toThrow(OfficePreviewTooLarge);
  expect(archive.files.size).toBe(0);
});

test("counts all archive entries including unused parts", () => {
  const bytes = zipSync(Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`part${index}`, new Uint8Array()])));
  expect(() => openOfficeArchive(bytes).read(["part0"])).toThrow(OfficePreviewTooLarge);
});

test("only creates embedded image blobs for recognized PNG, JPEG and GIF signatures", () => {
  expect(officeImageBlob(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))?.type).toBe("image/png");
  expect(officeImageBlob(Uint8Array.of(0xff, 0xd8, 0xff))?.type).toBe("image/jpeg");
  expect(officeImageBlob(strToU8("GIF89a"))?.type).toBe("image/gif");
  expect(officeImageBlob(strToU8("<svg/>"))).toBeUndefined();
});

test.each(["<doc><broken></doc>", '<!DOCTYPE doc [<!ENTITY value "Text">]><doc>&value;</doc>'])(
  "rejects malformed or entity-bearing Office XML", (source) => {
    const dom = new JSDOM();
    try {
      vi.stubGlobal("DOMParser", dom.window.DOMParser);
      const archive = openOfficeArchive(zipSync({ "doc.xml": strToU8(source) }));
      archive.read(["doc.xml"]);
      expect(() => requireOfficeXml(archive, "doc.xml", "doc")).toThrow(/Invalid Office XML/);
    } finally {
      dom.window.close();
    }
  },
);
