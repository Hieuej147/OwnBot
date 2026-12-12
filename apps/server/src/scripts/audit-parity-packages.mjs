import { readFile, writeFile, access } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

// Inspect registry metadata for every exact resolution before any package installation.
const [mode, argument, installedOutput] = process.argv.slice(2);
const installed = mode === "--installed";
const lockPath = mode;
const outputPath = installed ? installedOutput : argument;
if (!lockPath || !outputPath) throw new Error("Usage: node audit-parity-packages.mjs LOCKFILE OUTPUT | --installed MANIFEST OUTPUT");
const results = [];
if (installed) {
  const seen = new Set();
  const visit = async (name, parent, optional = false) => {
    let manifest;
    try { manifest = parent.resolve(`${name}/package.json`); }
    catch {
      let entry;
      try { entry = parent.resolve(name); }
      catch (error) { if (optional) return; throw error; }
      let directory = dirname(entry);
      while (directory !== dirname(directory)) {
        const candidate = join(directory, "package.json");
        try { if (JSON.parse(await readFile(candidate, "utf8")).name === name) { manifest = candidate; break; } }
        catch { /* Continue to the package root. */ }
        directory = dirname(directory);
      }
    }
    if (!manifest) throw new Error(`Cannot find installed manifest: ${name}`);
    if (seen.has(manifest)) return;
    seen.add(manifest);
    const metadata = JSON.parse(await readFile(manifest, "utf8"));
    const installScripts = Object.keys(metadata.scripts ?? {}).filter((key) => ["preinstall", "install", "postinstall"].includes(key));
    try { await access(join(dirname(manifest), "binding.gyp")); installScripts.push("node-gyp-default"); } catch { /* No implicit native install. */ }
    const license = typeof metadata.license === "string" ? metadata.license : metadata.license?.type;
    results.push({ name: metadata.name, version: metadata.version, license, installScripts });
    const child = createRequire(manifest);
    for (const dependency of Object.keys(metadata.dependencies ?? {})) await visit(dependency, child);
    for (const dependency of Object.keys(metadata.optionalDependencies ?? {})) await visit(dependency, child, true);
  };
  const parent = createRequire(resolve(argument));
  for (const name of ["graphile-worker", "pg", "@types/pg"]) await visit(name, parent);
} else {
const lock = await readFile(lockPath, "utf8");
const section = lock.split("\npackages:\n")[1]?.split("\nsnapshots:\n")[0];
if (!section) throw new Error("Missing lockfile packages");
const specifications = [...section.matchAll(/^  '?([^\s']+)'?:$/gm)].map((match) => match[1]);
const pending = [...specifications];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (;;) {
    const specification = pending.shift();
    if (!specification) return;
    const separator = specification.lastIndexOf("@");
    const name = specification.slice(0, separator);
    const version = specification.slice(separator + 1);
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Registry metadata unavailable: ${name}@${version} (${response.status})`);
    const metadata = await response.json();
    const installScripts = Object.keys(metadata.scripts ?? {}).filter((key) => ["preinstall", "install", "postinstall"].includes(key));
    const license = typeof metadata.license === "string" ? metadata.license : metadata.license?.type;
    results.push({ name, version, license, installScripts });
  }
}));
}
results.sort((a, b) => a.name.localeCompare(b.name));
await writeFile(outputPath, `${JSON.stringify(results, null, 2)}\n`);
const rejected = results.filter((result) => {
  // Explicit user approval for this one transitive dependency; no general license exception.
  const approvedArgparse = result.name === "argparse" && result.version === "2.0.1" && result.license === "Python-2.0";
  return result.installScripts.length || (!approvedArgparse && !/^(MIT|ISC|Apache-2\.0|0BSD|BSD-2-Clause|BSD-3-Clause)$/.test(result.license ?? ""));
});
if (rejected.length) {
  process.stderr.write(`${JSON.stringify(rejected, null, 2)}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`${results.length} exact package resolutions: permissive licenses, no install lifecycle scripts\n`);
}
