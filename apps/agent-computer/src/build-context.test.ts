import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the image manifest covers direct and transitive contract imports", () => {
  const source = fileURLToPath(new URL(".", import.meta.url));
  const contracts = fileURLToPath(new URL("../../../packages/contracts/src", import.meta.url));
  const manifest = readFileSync(new URL("../contracts-files.txt", import.meta.url), "utf8").trim().split("\n");
  const required = new Set<string>();

  function visit(file: string) {
    const code = readFileSync(file, "utf8");
    for (const [, specifier] of code.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["'](\.[^"']+)["']/g)) {
      const imported = resolve(dirname(file), specifier!);
      if (!imported.startsWith(contracts + sep)) continue;
      const contract = relative(contracts, imported);
      if (required.has(contract)) continue;
      required.add(contract);
      visit(imported);
    }
  }

  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) visit(join(source, entry.name));
  }
  expect(manifest).toEqual([...required].sort());
});
