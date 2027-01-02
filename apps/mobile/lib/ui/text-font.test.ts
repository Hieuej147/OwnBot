import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { choosesFontFamily } from "./text-font";

describe("the Android text font", () => {
  test("applies to text that picks only a weight, size or colour", () => {
    expect(choosesFontFamily(undefined, undefined)).toBe(false);
    expect(choosesFontFamily("text-center text-3xl font-bold text-foreground", undefined)).toBe(false);
    expect(choosesFontFamily("font-semibold font-medium", [{ fontWeight: "600" }, null, false])).toBe(false);
    expect(choosesFontFamily(undefined, { fontFamily: undefined })).toBe(false);
  });

  test("leaves text that picks its own font family", () => {
    expect(choosesFontFamily("rounded-lg bg-muted p-2 font-mono text-xs", undefined)).toBe(true);
    expect(choosesFontFamily("android:font-serif", undefined)).toBe(true);
    expect(choosesFontFamily("font-[Inter]", undefined)).toBe(true);
    expect(choosesFontFamily(undefined, [{ fontSize: 12 }, [{ fontFamily: "monospace" }]])).toBe(true);
  });

  test("reaches every label: application code takes Text and TextInput from the shared component", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const paths = ["app", "components", "lib"].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((name) => /(?<!\.test)\.tsx?$/.test(name)).map((name) => `${dir}/${name}`))
      .filter((path) => path !== "components/shared/text.tsx");
    for (const path of paths) {
      const imports = readFileSync(join(root, path), "utf8").match(/import \{([^}]*)\} from "react-native"/)?.[1] ?? "";
      expect(imports.split(",").map((part) => part.trim()), path).not.toEqual(expect.arrayContaining(["Text"]));
      expect(imports.split(",").map((part) => part.trim()), path).not.toEqual(expect.arrayContaining(["TextInput"]));
    }
  });
});
