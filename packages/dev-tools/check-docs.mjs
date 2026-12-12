import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const entry = fileURLToPath(import.meta.url);
const pnpmCommands = new Set(["add", "audit", "dlx", "exec", "install", "list", "outdated", "remove", "update", "why"]);
const destination = String.raw`(?:<([^<>\n]+)>|((?:\\.|[^\s()<>\\]|\((?:\\.|[^\s()\\])*\))+))`;
const inlineLink = new RegExp(String.raw`(?<!\\)\[(?:\\.|[^\[\]\\]|\[[^\]\n]*\])*\]\(\s*${destination}(?=[\s)])`, "g");
const referenceLink = new RegExp(String.raw`^ {0,3}\[(?:\\.|[^\]\n\\])+\]:\s*${destination}`, "gm");
const codeSpan = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const filterFlag = String.raw`(?:--filter[=\s]+|-F\s+)`;
const packageName = String.raw`[@\w./-]+`;
const pnpmFilter = new RegExp(String.raw`${filterFlag}["']?(${packageName})["']?`, "g");
const pnpmOptions = String.raw`(?:--parallel|${filterFlag}["']?${packageName}["']?)`;
const pnpmInvocation = new RegExp(String.raw`\bpnpm\s+((?:${pnpmOptions}\s+)*)(?:(run)\s+)?([\w:-]+)\b`, "g");

function mask(text) {
  return text.replace(/[^\n]/g, " ");
}

function markdownParts(markdown) {
  const commands = [];
  const lines = markdown.replace(/<!--[^]*?-->/g, mask).split("\n");
  let fence;
  const prose = lines.map((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()) {
        fence = undefined;
      } else if (fence.shell) {
        commands.push({ line: index + 1, text: line });
      }
      return mask(line);
    }
    if (marker) {
      fence = { marker: marker[1], shell: /^(?:bash|sh|shell|shell-session|console|fish|zsh)?$/.test(marker[2].trim()) };
      return mask(line);
    }
    if (/^\s*(?:\$\s+)?pnpm\s/.test(line)) commands.push({ line: index + 1, text: line });
    for (const match of line.matchAll(codeSpan)) commands.push({ line: index + 1, text: match[2] });
    return line;
  });
  return { prose: prose.join("\n"), commands };
}

function headingIds(prose) {
  const ids = new Set();
  const lines = prose.split("\n");
  for (const [index, line] of lines.entries()) {
    const atx = /^ {0,3}#{1,6}\s+(.+?)\s*$/.exec(line);
    const setext = /^ {0,3}(?:=+|-+)\s*$/.test(lines[index + 1] ?? "") && line.trim();
    const title = atx?.[1] ?? setext;
    if (!title) continue;
    const slug = title.replace(/\s+#+$/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]*>/g, "").toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "").replaceAll(" ", "-");
    let id = slug;
    for (let suffix = 1; ids.has(id); suffix++) id = `${slug}-${suffix}`;
    ids.add(id);
  }
  for (const match of prose.matchAll(/<a\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi)) ids.add(match[1]);
  return ids;
}

function isCommandGuide(file) {
  return basename(file) === "AGENTS.md" || file === "CONTRIBUTING.md" || file === "README.md"
    || /^(?:apps|packages|infra)\/[^/]+\/README\.md$/.test(file)
    || file.startsWith("docs/") || file.startsWith(".agents/skills/");
}

// Vendored upstream files stay byte-for-byte as their NOTICE says; their links are upstream's.
const VENDORED = /(?:^|\/)third-party\//;
const SOURCE = /(?:\.(?:ts|tsx|mjs|js|py|sh|sql|ya?ml|toml|css|html|go|c|h)$|(?:^|\/)Dockerfile$)/;
const PRIVATE_NOTE = /(?<![\w.-])(?:knowledge\/|docs\/(?:roadmap|architecture|production[\w.-]*)\.md(?![\w-]|\.[\w-]))/;
// An absolute path starts a token. Slashes inside URLs and relative paths are part of that token.
const LOCAL_PATH = /(?:file:\/\/|(?<![\w./~$}\]-]))\/(?:mnt|home)\//;

function isVendored(file) {
  return VENDORED.test(file);
}

export function checkDocs(directory, paths, tracked = paths) {
  const files = new Set(paths.filter((file) => existsSync(resolve(directory, file))));
  const folders = new Set(["."]);
  const markdown = new Map();
  const manifests = new Map();
  const problems = [];
  for (const file of new Set(tracked)) {
    if (!files.has(file) || isVendored(file) || !SOURCE.test(file)) continue;
    const lines = readFileSync(resolve(directory, file), "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (PRIVATE_NOTE.test(line) || LOCAL_PATH.test(line)) {
        problems.push(`${file}:${index + 1}: private reference in tracked source`);
      }
    }
  }
  for (const file of files) {
    for (let folder = posix.dirname(file); !folders.has(folder); folder = posix.dirname(folder)) folders.add(folder);
    if (file.endsWith(".md") && !isVendored(file)) {
      const contents = readFileSync(resolve(directory, file), "utf8");
      markdown.set(file, { contents, ...markdownParts(contents) });
    }
    if (file === "package.json" || /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file)) {
      const manifest = JSON.parse(readFileSync(resolve(directory, file), "utf8"));
      manifests.set(file === "package.json" ? "" : manifest.name, manifest.scripts ?? {});
    }
  }

  for (const [file, { contents, prose, commands }] of markdown) {
    if (basename(file) === "CLAUDE.md") {
      if (!/^@AGENTS\.md(?:\r?\n)?$/.test(contents)) problems.push(`${file}: use the one-line @AGENTS.md import`);
      if (!files.has(posix.join(posix.dirname(file), "AGENTS.md"))) problems.push(`${file}: missing adjacent AGENTS.md`);
    }

    const linkText = prose.replace(codeSpan, mask);
    const links = [...linkText.matchAll(inlineLink), ...linkText.matchAll(referenceLink)];
    for (const link of links) {
      const url = (link[1] ?? link[2]).replace(/\\([\p{P}\p{S}])/gu, "$1");
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) continue;
      const line = linkText.slice(0, link.index).split("\n").length;
      const [pathname, fragment] = url.split("#", 2);
      try {
        const name = decodeURIComponent(pathname.split("?", 1)[0]);
        const target = name ? posix.normalize(name.startsWith("/") ? name.slice(1) : posix.join(posix.dirname(file), name)).replace(/\/$/, "") : file;
        if (!files.has(target) && !folders.has(target)) {
          problems.push(`${file}:${line}: missing local link target ${url}`);
        } else if (fragment && markdown.has(target)) {
          const id = decodeURIComponent(fragment);
          if (!headingIds(markdown.get(target).prose).has(id)) problems.push(`${file}:${line}: missing heading ${url}`);
        }
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        problems.push(`${file}:${line}: malformed link ${url}`);
      }
    }

    if (!isCommandGuide(file)) continue;
    for (const { line, text } of commands) {
      for (const [, options, run, script] of text.matchAll(pnpmInvocation)) {
        const targets = Array.from(options.matchAll(pnpmFilter), (match) => match[1]);
        for (const pkg of targets.length ? targets : [""]) {
          const scripts = manifests.get(pkg);
          if (!scripts) problems.push(`${file}:${line}: unknown pnpm package ${pkg}`);
          else if ((run || !pnpmCommands.has(script)) && !Object.hasOwn(scripts, script)) {
            problems.push(`${file}:${line}: missing pnpm script ${script} in ${pkg || "the root package"}`);
          }
        }
      }
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  const git = promisify(execFile);
  const [cached, others] = await Promise.all([
    git("git", ["ls-files", "-z", "--cached"], { cwd: root, encoding: "utf8" }),
    git("git", ["ls-files", "-z", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }),
  ]);
  const tracked = cached.stdout.split("\0").filter(Boolean);
  const untracked = others.stdout.split("\0").filter(Boolean);
  const problems = checkDocs(root, [...tracked, ...untracked], tracked);
  if (problems.length) {
    process.stderr.write(`${problems.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("Documentation checks passed.\n");
  }
}
