import { expect, test } from "vitest";
import { strToU8, zipSync } from "fflate";
import { SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, formatSkillMarkdown } from "@ownbot/contracts";
import { readSkillZip } from "./skill-archive.ts";

const markdown = strToU8(formatSkillMarkdown("draft", "Draft a short report.", "Start with outcomes."));

test("imports a ZIP with a single skill folder and preserves binary bytes", () => {
  const bytes = Buffer.from(zipSync({ "draft/SKILL.md": markdown, "draft/reference/example.dat": new Uint8Array([0, 255, 17]) }));
  expect(readSkillZip(bytes)).toMatchObject({ name: "draft", files: { "reference/example.dat": "AP8R" } });
});

test("preserves the ZIP skill license and warns when removing allowed-tools", () => {
  const stored = formatSkillMarkdown("draft", "Draft a short report.", "Start with outcomes.").replace("description:", "license: MIT\ndescription:");
  const original = stored.replace("license:", "allowed-tools: Bash Read\nlicense:");
  const bytes = Buffer.from(zipSync({ "draft/SKILL.md": strToU8(original) }));
  expect(readSkillZip(bytes)).toMatchObject({ content: stored, warnings: ["allowed-tools was removed: OwnBot Approvals decide tool access."] });
});

test("accepts a bounded ZIP with a ZIP64 directory footer", () => {
  const zip = Buffer.from(zipSync({ "SKILL.md": markdown }));
  const end = zip.subarray(zip.length - 22);
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50);
  record.writeBigUInt64LE(44n, 4);
  record.writeBigUInt64LE(1n, 24);
  record.writeBigUInt64LE(1n, 32);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(12)), 40);
  record.writeBigUInt64LE(BigInt(end.readUInt32LE(16)), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(zip.length - 22), 8);
  locator.writeUInt32LE(1, 16);
  expect(readSkillZip(Buffer.concat([zip.subarray(0, zip.length - 22), record, locator, end])).name).toBe("draft");
});

test.each(["../escape", "draft/../escape", "/absolute", "dir\\escape", "docs/.env"])("rejects a ZIP path %s", (path) => {
  expect(() => readSkillZip(Buffer.from(zipSync({ "SKILL.md": markdown, [path]: strToU8("x") })))).toThrow(/Unsafe/);
});

test("rejects ZIP symlinks, special files, and encrypted entries", () => {
  const zip = (mode: number) => Buffer.from(zipSync({ "SKILL.md": markdown, link: [strToU8("SKILL.md"), { os: 3, attrs: mode * 0x10000 }] }));
  expect(() => readSkillZip(zip(0o120777))).toThrow(/Unsafe/);
  expect(() => readSkillZip(zip(0o010644))).toThrow(/Unsafe/);
  const encrypted = zip(0o100644);
  encrypted[6] = encrypted[6]! | 1;
  const directory = encrypted.readUInt32LE(encrypted.length - 6);
  encrypted[directory + 8] = encrypted[directory + 8]! | 1;
  expect(() => readSkillZip(encrypted)).toThrow(/encrypted/);
});

test("checks ZIP entry count, markdown size, file size and aggregate expanded size", () => {
  const archive = (files: Record<string, Uint8Array>) => Buffer.from(zipSync({ "SKILL.md": markdown, ...files }));
  expect(() => readSkillZip(archive({ "SKILL.md": new Uint8Array(SKILL_MAX_BYTES + 1) }))).toThrow(/limit/);
  expect(() => readSkillZip(archive({ "big.bin": new Uint8Array(SKILL_FILE_MAX_BYTES + 1) }))).toThrow(/limit/);
  const full = new Uint8Array(SKILL_FILE_MAX_BYTES);
  expect(() => readSkillZip(archive(Object.fromEntries(Array.from({ length: 5 }, (_, n) => [`${n}.bin`, full]))))).toThrow(/limit/);
  const many = Object.fromEntries(Array.from({ length: SKILL_PACKAGE_MAX_FILES }, (_, n) => [`${n}.txt`, new Uint8Array(0)]));
  expect(() => readSkillZip(archive(many))).toThrow(/limit/);
});

test("stops inflating when a ZIP bomb produces more bytes than declared", () => {
  const zip = Buffer.from(zipSync({ "SKILL.md": markdown, "bomb.txt": new Uint8Array(4 * SKILL_FILE_MAX_BYTES).fill(65) }));
  const start = zip.readUInt32LE(zip.length - 6);
  const second = start + 46 + zip.readUInt16LE(start + 28) + zip.readUInt16LE(start + 30) + zip.readUInt16LE(start + 32);
  expect(zip.readUInt16LE(second + 10)).toBe(8);
  const offset = zip.readUInt32LE(second + 42);
  zip.writeUInt32LE(16, second + 24);
  zip.writeUInt32LE(16, offset + 22);
  expect(() => readSkillZip(zip)).toThrow(/declared size/);
});
