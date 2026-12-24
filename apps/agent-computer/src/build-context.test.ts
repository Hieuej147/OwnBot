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

test("the staged image includes the Python lock and generates the menu from the contract catalog", () => {
  const script = readFileSync(new URL("../build-image.sh", import.meta.url), "utf8");
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  expect(script).toContain("cp apps/agent-computer/{package.json,python-packages.txt}");
  expect(dockerfile).toContain("--require-hashes --only-binary=:all:");
  expect(dockerfile).toContain("COPY packages/contracts/src/desktop-apps.json /opt/ownbot/packages/contracts/src/desktop-apps.json");
  expect(dockerfile).toContain("ownbot-open-app --menu > /etc/ownbot/fluxbox/menu");
});

test("the staged image builds and installs the shell jail", () => {
  const script = readFileSync(new URL("../build-image.sh", import.meta.url), "utf8");
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  expect(script).toContain("cp apps/agent-computer/guard/{ownbot_guard,ownbot_jail}.c");
  expect(dockerfile).toContain("-o /out/ownbot-jail /src/ownbot_jail.c");
  expect(dockerfile).toContain("COPY --from=guard --chown=root:root /out/ownbot-jail /opt/ownbot/bin/ownbot-jail");
  expect(dockerfile).toContain("chmod 0755 /opt/ownbot/bin/ownbot-jail");
});
