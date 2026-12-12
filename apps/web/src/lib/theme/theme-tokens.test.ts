import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Linear sRGB with alpha. */
type Rgba = [number, number, number, number];

const css = readFileSync(new URL("../../styles/index.css", import.meta.url), "utf8");

/** The `--name: value;` declarations of the block that starts at `opener` (`:root {` or `.dark {`). */
function tokens(opener: string): Map<string, string> {
  const start = css.indexOf(`\n${opener}`);
  if (start < 0) throw new Error(`no ${opener} block in index.css`);
  const body = css.slice(start + opener.length + 1, css.indexOf("\n}", start));
  const map = new Map<string, string>();
  for (const match of body.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)) map.set(match[1]!, match[2]!.trim());
  return map;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function parseColor(value: string): Rgba {
  const match = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%)?)?\s*\)$/.exec(value);
  if (!match) throw new Error(`unsupported colour: ${value}`);
  const [lightness, chroma, hue] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const alpha = match[4] === undefined ? 1 : Number(match[4]) / (match[5] ? 100 : 1);
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    alpha,
  ];
}

function linearToSrgb(value: number): number {
  return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}

/** `top` over `bottom` the way a browser blends: weighted in gamma-encoded sRGB, not in linear light. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const mixed = [0, 1, 2].map((i) =>
    srgbToLinear(linearToSrgb(top[i]!) * top[3] + linearToSrgb(bottom[i]!) * (1 - top[3])),
  );
  return [mixed[0]!, mixed[1]!, mixed[2]!, 1];
}

const luminance = (c: Rgba) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

function contrast(a: Rgba, b: Rgba): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

describe.each(["light", "dark"] as const)("theme tokens (%s)", (theme) => {
  const light = tokens(":root {");
  const get = (name: string) => {
    const value = (theme === "dark" ? tokens(".dark {").get(name) : undefined) ?? light.get(name);
    if (value === undefined) throw new Error(`no ${name} token`);
    return parseColor(value);
  };
  const background = get("--background");
  const card = over(get("--card"), background);
  const muted = over(get("--muted"), background);

  it.each([
    ["foreground on the page", "--foreground", background],
    ["foreground on a card", "--foreground", card],
    ["foreground on a muted block or user bubble", "--foreground", muted],
    ["muted text on the page", "--muted-foreground", background],
    ["muted text on a card", "--muted-foreground", card],
  ] as const)("%s is at least 4.5:1", (_label, textToken, surface) => {
    expect(contrast(get(textToken), surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("button and popover texts are at least 4.5:1", () => {
    expect(contrast(get("--primary-foreground"), get("--primary"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(get("--popover-foreground"), over(get("--popover"), background))).toBeGreaterThanOrEqual(4.5);
  });

  it("the avatar floor shadow and the success mark are visible on a card", () => {
    expect(contrast(over(get("--avatar-shadow"), card), card)).toBeGreaterThan(1);
    expect(contrast(get("--success"), card)).toBeGreaterThanOrEqual(3);
  });
});

it.each([":root {", ".dark {"])("all 12 chart series have at least 3:1 contrast on %s cards", (theme) => {
  const palette = tokens(theme);
  const card = parseColor(palette.get("--card")!);
  const series = Array.from({ length: 12 }, (_, index) => palette.get(`--a2ui-series-${index + 1}`));
  expect(series.every(Boolean)).toBe(true);
  expect(new Set(series).size).toBe(12);
  for (const value of series) expect(contrast(parseColor(value!), card)).toBeGreaterThanOrEqual(3);
});

describe("flat surfaces", () => {
  it("has no glass utility, backdrop blob or backdrop blur left", () => {
    expect(css).not.toMatch(/@utility glass|--color-blob|backdrop-filter/);
  });

  it("uses Inter at a 15px root like OpenBot", () => {
    expect(css).toContain('@import "@fontsource-variable/inter"');
    expect(css).toMatch(/html \{\s*font-size: 15px;/);
  });
});
