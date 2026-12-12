import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the image build context stages every contracts file the Dockerfile copies", () => {
  const dockerfile = read("../Dockerfile");
  const script = read("../build-image.sh");
  const copied = [...dockerfile.matchAll(/^COPY [^\n]*$/gm)]
    .flatMap(([line]) => [...line.matchAll(/packages\/contracts\/src\/([\w.-]+\.ts)/g)].map(([, file]) => file!));
  const staged = script.match(/cp packages\/contracts\/src\/\{([^}]+)\}/)?.[1]?.split(",") ?? [];
  expect(copied.length).toBeGreaterThan(0);
  expect(copied.filter((file) => !staged.includes(file))).toEqual([]);
});

test("every contracts file the image copies has its relative imports copied too", () => {
  const dockerfile = read("../Dockerfile");
  const copied = new Set([...dockerfile.matchAll(/^COPY [^\n]*$/gm)]
    .flatMap(([line]) => [...line.matchAll(/packages\/contracts\/src\/([\w.-]+\.ts)/g)].map(([, file]) => file!)));
  const missing = [...copied].flatMap((file) => [...read(`../../../packages/contracts/src/${file}`).matchAll(/^import (?!type )[^;]*from "\.\/([\w.-]+\.ts)"/gm)]
    .map(([, imported]) => imported!).filter((imported) => !copied.has(imported)).map((imported) => `${file} -> ${imported}`));
  expect(missing).toEqual([]);
});

test("the image build context stages the shell and workspace Python helpers", () => {
  const staging = read("../build-image.sh");
  const copied = staging.match(/cp apps\/agent-computer\/src\/\{([^}]+)\}\.py/)?.[1]?.split(",");
  expect(copied).toEqual(expect.arrayContaining(["shell-job", "workspace-archive"]));
});
