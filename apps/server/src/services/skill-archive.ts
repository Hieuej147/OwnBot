import { crc32 } from "node:zlib";
import { SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_PACKAGE_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, SKILL_UPLOAD_MAX_BYTES, isSkillPath } from "@ownbot/contracts";
import { prepareSkillPackage } from "../../../../packages/contracts/src/skills.node.ts";
import { Inflate } from "fflate";

function invalidZip(): never {
  throw new Error("Invalid, encrypted, or unsupported ZIP archive.");
}

function fileLimit(path: string): number {
  return path.split("/").at(-1) === "SKILL.md" ? SKILL_MAX_BYTES : SKILL_FILE_MAX_BYTES;
}

function checkSize(path: string, size: number, total: number, count: number) {
  if (size > fileLimit(path) || total > SKILL_PACKAGE_MAX_BYTES || count > SKILL_PACKAGE_MAX_FILES) {
    throw new Error("The skill package exceeds the file count or size limit.");
  }
}

function fromEntries(entries: Map<string, Uint8Array>) {
  if (!entries.has("SKILL.md")) {
    const root = entries.keys().next().value?.split("/")[0];
    if (!root || !entries.has(`${root}/SKILL.md`) || [...entries.keys()].some((path) => !path.startsWith(`${root}/`))) {
      throw new Error("Put SKILL.md at the root or in a single top-level skill folder.");
    }
    entries = new Map([...entries].map(([path, bytes]) => [path.slice(root.length + 1), bytes]));
  }
  if ([...entries.keys()].some((path) => path.endsWith("/SKILL.md"))) throw new Error("Upload one skill at a time.");
  return prepareSkillPackage(entries);
}

export async function readSkillFolder(form: FormData) {
  const entries = new Map<string, Uint8Array>();
  let size = 0;
  for (const [path, file] of form.entries()) {
    if (typeof file === "string" || !isSkillPath(path) || entries.has(path)) throw new Error("Invalid or duplicate skill file path.");
    size += file.size;
    checkSize(path, file.size, size, entries.size + 1);
    entries.set(path, new Uint8Array(await file.arrayBuffer()));
  }
  return fromEntries(entries);
}

/** Inspect central and local headers before feeding small slices to fflate's raw inflater. */
export function readSkillZip(bytes: Buffer) {
  if (bytes.length < 22 || bytes.length > SKILL_UPLOAD_MAX_BYTES) invalidZip();
  const u16 = (at: number) => bytes.readUInt16LE(at);
  const u32 = (at: number) => bytes.readUInt32LE(at);
  const u64 = (at: number) => {
    const value = Number(bytes.readBigUInt64LE(at));
    if (!Number.isSafeInteger(value)) invalidZip();
    return value;
  };
  function extraFields(from: number, to: number, values: number[], type: number) {
    let zip64: { from: number; to: number } | undefined;
    for (let at = from; at < to;) {
      if (at + 4 > to) invalidZip();
      const tag = u16(at);
      const data = at + 4;
      const next = data + u16(at + 2);
      if (next > to) invalidZip();
      if (tag === 1) {
        if (zip64) invalidZip();
        zip64 = { from: data, to: next };
      }
      // Legacy Unix metadata can carry link targets separately from the central file mode.
      if (tag === 0x000d && next - data > 12) invalidZip();
      if (tag === 0x756e && (next - data < 14 || (u16(data + 4) & 0o170000) !== type)) invalidZip();
      at = next;
    }
    let at = zip64?.from ?? 0;
    return values.map((value) => {
      if (value !== 0xffffffff) return value;
      if (!zip64 || at + 8 > zip64.to) invalidZip();
      const wide = u64(at);
      at += 8;
      return wide;
    });
  }
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 22 - 65535) && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < 0 || u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length) invalidZip();
  let count = u16(end + 10);
  let start = u32(end + 16);
  let directorySize = u32(end + 12);
  if (u32(end + 4) || u16(end + 8) !== count) invalidZip();
  const locator = end - 20;
  if (locator >= 0 && u32(locator) === 0x07064b50) {
    const record = u64(locator + 8);
    if (u32(locator + 4) || u32(locator + 16) !== 1 || record + 56 > locator || u32(record) !== 0x06064b50 ||
      record + 12 + u64(record + 4) !== locator || u32(record + 16) || u32(record + 20)) invalidZip();
    count = u64(record + 32);
    if (u64(record + 24) !== count) invalidZip();
    directorySize = u64(record + 40);
    start = u64(record + 48);
    end = record;
  }
  if (start + directorySize !== end || count > 2048) invalidZip();
  const names = new Set<string>();
  const ranges: Array<[number, number]> = [];
  const entries: Array<{ path: string; size: number; compressed: number; offset: number; method: number; checksum: number; directory: boolean }> = [];
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let cursor = start;
  let declared = 0;
  let files = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50) invalidZip();
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const checksum = u32(cursor + 16);
    const compressedField = u32(cursor + 20);
    const sizeField = u32(cursor + 24);
    const nameLength = u16(cursor + 28);
    const nameOffset = cursor + 46;
    const extraEnd = nameOffset + nameLength + u16(cursor + 30);
    const next = extraEnd + u16(cursor + 32);
    const attrs = u32(cursor + 38);
    const type = (attrs >>> 16) & 0o170000;
    if (next > end || u16(cursor + 34) || (flags & ~0x80e) || (method !== 0 && method !== 8)) invalidZip();
    const nameBytes = bytes.subarray(nameOffset, nameOffset + nameLength);
    const name = decode.decode(nameBytes);
    const directory = name.endsWith("/");
    const path = directory ? name.slice(0, -1) : name;
    const fileType = directory ? 0o040000 : 0o100000;
    const [size, compressed, local] = extraFields(nameOffset + nameLength, extraEnd, [sizeField, compressedField, u32(cursor + 42)], fileType) as [number, number, number];
    if (local + 30 > start) invalidZip();
    if (!isSkillPath(path) || names.has(path) || (type && type !== fileType) ||
      (!directory && (attrs & 0x10)) || (directory && size !== 0)) throw new Error("Unsafe or duplicate ZIP entry.");
    names.add(path);
    if (!directory) {
      declared += size;
      checkSize(path, size, declared, ++files);
    }
    const offset = local + 30 + nameLength + u16(local + 28);
    const dataEnd = offset + compressed;
    if (u32(local) !== 0x04034b50 || flags !== u16(local + 6) || method !== u16(local + 8) ||
      nameLength !== u16(local + 26) || !nameBytes.equals(bytes.subarray(local + 30, local + 30 + nameLength)) ||
      dataEnd > start || (method === 0 && compressed !== size)) invalidZip();
    const localSize = u32(local + 22);
    const localCompressed = u32(local + 18);
    const localSizes = extraFields(local + 30 + nameLength, offset, [localSize, localCompressed], fileType);
    let rangeEnd = dataEnd;
    if (flags & 8) {
      const signed = dataEnd + 4 <= start && u32(dataEnd) === 0x08074b50;
      const descriptor = dataEnd + (signed ? 4 : 0);
      const wide = [sizeField, compressedField, localSize, localCompressed].includes(0xffffffff);
      rangeEnd = descriptor + (wide ? 20 : 12);
      if (rangeEnd > start || u32(descriptor) !== checksum) invalidZip();
      if (wide ? u64(descriptor + 4) !== compressed || u64(descriptor + 12) !== size
        : u32(descriptor + 4) !== compressed || u32(descriptor + 8) !== size) invalidZip();
    } else if (u32(local + 14) !== checksum || localSizes[0] !== size || localSizes[1] !== compressed) invalidZip();
    ranges.push([local, rangeEnd]);
    entries.push({ path, size, compressed, offset, method, checksum, directory });
    cursor = next;
  }
  if (cursor !== end) invalidZip();
  const ordered = ranges.sort(([a], [b]) => a - b);
  if (ordered.some(([offset], index) => offset !== (ordered[index - 1]?.[1] ?? 0)) || ordered.at(-1)?.[1] !== start) invalidZip();

  const unpacked = new Map<string, Uint8Array>();
  let total = 0;
  for (const { path, size, compressed, offset, method, checksum, directory } of entries) {
    const data = bytes.subarray(offset, offset + compressed);
    const output = Buffer.allocUnsafe(size);
    let written = 0;
    const append = (chunk: Uint8Array) => {
      if (written + chunk.length > size || total + chunk.length > SKILL_PACKAGE_MAX_BYTES) throw new Error("ZIP expanded past its declared size.");
      output.set(chunk, written);
      written += chunk.length;
      total += chunk.length;
    };
    if (method === 0) append(data);
    else {
      if (compressed === 0) invalidZip();
      const inflate = new Inflate(append);
      for (let index = 0; index < compressed; index += 1024) {
        inflate.push(data.subarray(index, index + 1024), index + 1024 >= compressed);
      }
    }
    if (written !== size || crc32(output) !== checksum) invalidZip();
    if (!directory) unpacked.set(path, output);
  }
  return fromEntries(unpacked);
}
