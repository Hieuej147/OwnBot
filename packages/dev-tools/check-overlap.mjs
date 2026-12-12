#!/usr/bin/env node
// Reports tracked source files that share a long run of code tokens with another code base.
// Run it against a local checkout of any project whose license OwnBot cannot take code from,
// before a release: `pnpm check:overlap -- <reference-dir> [--min 40] [--window 12]`.
// Comments are ignored, so shared prose in comments does not count; the run is measured in
// tokens of code, strings and punctuation. It is a report for a person to read: generic idioms
// (schema builders, sort comparators) match by chance, so it never fails on its own.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const EXTENSIONS = /\.(?:ts|tsx|mts|js|mjs|cjs|py|sql|css)$/;
const SKIPPED_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", "third-party", "vendor", "target"]);
const TOKEN = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\S/g;
const COMMENT = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|^\s*#[^\n]*/gm;

/** The code tokens of a source text, comments removed. */
export function codeTokens(text) {
  return text.replace(COMMENT, " ").match(TOKEN) ?? [];
}

/** Every window of `size` consecutive tokens, joined into one key. */
function windows(tokens, size) {
  const keys = [];
  for (let at = 0; at + size <= tokens.length; at += 1) keys.push(tokens.slice(at, at + size).join("\u0001"));
  return keys;
}

/**
 * The longest stretch of `tokens` covered by windows that also occur in `known`, and how many
 * tokens are covered in total.
 */
export function longestSharedRun(tokens, known, size) {
  const covered = new Uint8Array(tokens.length);
  windows(tokens, size).forEach((key, at) => {
    if (known.has(key)) covered.fill(1, at, at + size);
  });
  let longest = 0;
  let current = 0;
  let total = 0;
  for (const flag of covered) {
    current = flag ? current + 1 : 0;
    total += flag;
    if (current > longest) longest = current;
  }
  return { longest, total };
}

function sourceFiles(dir, found = []) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || SKIPPED_DIRS.has(name)) continue;
    const path = join(dir, name);
    const info = statSync(path, { throwIfNoEntry: false });
    if (info?.isDirectory()) sourceFiles(path, found);
    else if (info?.isFile() && EXTENSIONS.test(name)) found.push(path);
  }
  return found;
}

function main(argv) {
  const options = { min: 40, window: 12 };
  const positional = [];
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === "--min" || argv[at] === "--window") options[argv[at].slice(2)] = Number(argv[++at]);
    else if (argv[at] !== "--") positional.push(argv[at]);
  }
  const [reference] = positional;
  if (!reference || !Number.isInteger(options.min) || !Number.isInteger(options.window) || options.window < 4) {
    console.error("Usage: pnpm check:overlap -- <reference-dir> [--min 40] [--window 12]");
    return 2;
  }
  const known = new Set();
  for (const file of sourceFiles(reference)) {
    for (const key of windows(codeTokens(readFileSync(file, "utf8")), options.window)) known.add(key);
  }
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0")
    .filter((file) => EXTENSIONS.test(file) && !file.split("/").some((part) => SKIPPED_DIRS.has(part)));
  const findings = [];
  for (const file of tracked) {
    const text = readFileSync(file, "utf8");
    const { longest, total } = longestSharedRun(codeTokens(text), known, options.window);
    if (longest >= options.min) findings.push({ file, longest, total });
  }
  findings.sort((a, b) => b.longest - a.longest);
  for (const { file, longest, total } of findings) console.log(`${String(longest).padStart(5)} ${String(total).padStart(6)}  ${file}`);
  console.log(`${findings.length} file(s) share a run of at least ${options.min} tokens with ${relative(process.cwd(), reference) || reference}.`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
