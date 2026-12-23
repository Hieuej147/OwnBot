// The DOM side of the engine: one SVG per avatar, built once; each frame only sets the attributes that
// changed (d, transform, opacity, colours). Bot colours are SVG attributes, UI colours are Tailwind
// classes written out in full below (Tailwind only generates class names it finds in the source), and
// nothing ever sets a style attribute, so the avatar runs under a `style-src 'self'` CSP.
import { avatarPalette, greyed } from "../avatar";
import { FLOOR_Y, R, VIEWBOX, type AvatarSpec, type Frame, type FxOut } from "./engine";
import { ACCESSORIES } from "./faces";
import type { GlyphId, Tone } from "./motions";

const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent: Element): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  parent.append(el);
  return el;
}

/** The value each attribute was last set to: most frames change few of them. */
const written = new WeakMap<Element, Map<string, string>>();

function set(el: Element, name: string, value: string | number) {
  const text = typeof value === "number" ? String(Math.round(value * 1000) / 1000) : value;
  let cache = written.get(el);
  if (!cache) written.set(el, (cache = new Map()));
  if (cache.get(name) === text) return;
  cache.set(name, text);
  el.setAttribute(name, text);
}

/** Glyphs in a −1..1 box, drawn by OwnBot. */
const GLYPHS: Readonly<Record<GlyphId, readonly { d: string; mode: "fill" | "stroke" }[]>> = {
  bang: [
    { d: "M-0.2 -0.95a0.2 0.2 0 0 1 0.4 0l-0.07 1.05a0.13 0.13 0 0 1 -0.26 0z", mode: "fill" },
    { d: "M0 0.52a0.22 0.22 0 1 1 0 0.44a0.22 0.22 0 1 1 0 -0.44z", mode: "fill" },
  ],
  ask: [
    { d: "M-0.42 -0.42C-0.42 -1 0.45 -1 0.45 -0.45C0.45 -0.1 0 -0.05 0 0.3", mode: "stroke" },
    { d: "M0 0.56a0.2 0.2 0 1 1 0 0.4a0.2 0.2 0 1 1 0 -0.4z", mode: "fill" },
  ],
  play: [{ d: "M-0.45 -0.65L0.7 0L-0.45 0.65Z", mode: "fill" }],
};

/** Glyphs above the body are in the text colour; a badge's glyph is on a `primary` disc. */
const GLYPH_CLASS = {
  text: { fill: "fill-foreground", stroke: "stroke-foreground" },
  badge: { fill: "fill-primary-foreground", stroke: "stroke-primary-foreground" },
} as const;

const DEG = 180 / Math.PI;
const deg = (radians: number) => Math.round(radians * DEG * 10) / 10;
/** Enough for two states cross-fading: Thinking's three dots and Done's six sparks. */
const DOTS = 10;

interface Glyph {
  g: SVGGElement;
  parts: SVGPathElement[];
}

export class AvatarView {
  private readonly svg: SVGSVGElement;
  private readonly stops: SVGStopElement[];
  private readonly shadow: SVGEllipseElement;
  private readonly rings: SVGCircleElement[];
  private readonly group: SVGGElement;
  private readonly acc: SVGGElement;
  private accParts: SVGPathElement[] = [];
  private readonly body: SVGPathElement;
  private readonly eyes: SVGPathElement[];
  private readonly dots: SVGCircleElement[];
  private readonly glyphs: Glyph[];
  private readonly badge: Glyph & { pulse: SVGCircleElement; disc: SVGCircleElement; mark: SVGGElement };
  private spec: AvatarSpec | null = null;
  private color = "";
  private colours = { grey: -1, body: "", light: "", dark: "", ink: "" };

  /** `id` must be unique on the page: it names the gradient and the clip path. */
  constructor(host: Element, id: string) {
    this.svg = svg("svg", { viewBox: VIEWBOX, class: "block size-full overflow-visible" }, host);
    const defs = svg("defs", {}, this.svg);
    const gradient = svg("radialGradient", { id: `${id}-fill`, cx: 0.36, cy: 0.3, r: 0.8 }, defs);
    this.stops = [0, 0.55, 1].map((offset) => svg("stop", { offset }, gradient));
    // The eyes are clipped to the body, so an eye that reaches the edge is cut by it.
    svg("use", { href: `#${id}-body` }, svg("clipPath", { id: `${id}-clip` }, defs));

    this.shadow = svg("ellipse", { cy: FLOOR_Y, ry: R * 0.11, class: "fill-avatar-shadow" }, this.svg);
    const back = svg("g", { "data-avatar-effects": "" }, this.svg);
    this.rings = [0, 1].map(() => svg("circle", { fill: "none", "stroke-linecap": "round", pathLength: 1, opacity: 0 }, back));

    this.group = svg("g", {}, this.svg);
    this.acc = svg("g", {}, this.group);
    this.body = svg("path", { id: `${id}-body`, fill: `url(#${id}-fill)` }, this.group);
    svg("ellipse", { cx: -0.4, cy: -0.52, rx: 0.3, ry: 0.15, fill: "#ffffff", opacity: 0.24, transform: "rotate(-28 -0.4 -0.52)" }, this.group);
    const eyes = svg("g", { "clip-path": `url(#${id}-clip)` }, this.group);
    this.eyes = [0, 1].map(() => svg("path", {}, eyes));

    const front = svg("g", { "data-avatar-effects": "" }, this.svg);
    this.dots = Array.from({ length: DOTS }, () => svg("circle", { r: 0, opacity: 0 }, front));
    this.glyphs = [0, 1].map(() => {
      const g = svg("g", { opacity: 0 }, front);
      return { g, parts: [svg("path", {}, g), svg("path", {}, g)] };
    });
    const badge = svg("g", { opacity: 0 }, front);
    const pulse = svg("circle", { fill: "none", class: "stroke-primary" }, badge);
    const disc = svg("circle", { class: "fill-primary stroke-background" }, badge);
    const mark = svg("g", {}, badge);
    this.badge = { g: badge, pulse, disc, mark, parts: [svg("path", {}, mark), svg("path", {}, mark)] };
  }

  /** What to draw: the parts and the bot's colour (bots.color; an invalid one falls back to the default). */
  setLook(spec: AvatarSpec, color: string) {
    if (spec.accessory !== this.spec?.accessory) {
      for (const part of this.accParts) part.remove();
      this.accParts = ACCESSORIES[spec.accessory].map((part) =>
        svg("path", part.mode === "fill" ? { d: part.d } : { d: part.d, fill: "none", "stroke-width": part.width ?? 0.06, "stroke-linecap": "round" }, this.acc),
      );
    }
    this.spec = spec;
    if (color !== this.color) {
      this.color = color;
      this.colours.grey = -1;
    }
  }

  destroy() {
    this.svg.remove();
  }

  draw(frame: Frame) {
    const colours = this.coloursFor(frame.grey);
    set(this.stops[0]!, "stop-color", colours.light);
    set(this.stops[1]!, "stop-color", colours.body);
    set(this.stops[2]!, "stop-color", colours.dark);

    set(this.shadow, "rx", Math.max(0, frame.shadow.rx));
    set(this.shadow, "opacity", frame.shadow.o);

    set(this.group, "transform", frame.matrix);
    set(this.body, "d", frame.body);
    const parts = this.spec ? ACCESSORIES[this.spec.accessory] : [];
    this.accParts.forEach((el, i) => {
      set(el, "transform", frame.acc[i] ?? "");
      set(el, parts[i]?.mode ?? "fill", colours.dark);
    });
    this.eyes.forEach((eye, i) => {
      set(eye, "d", frame.eyes[i]!);
      set(eye, "fill", colours.ink);
    });

    this.drawFx(frame.fx, colours);
  }

  /** The palette of the bot's colour moved towards grey; recomputed only when the grey changes. */
  private coloursFor(grey: number) {
    const rounded = Math.round(grey * 100) / 100;
    if (rounded !== this.colours.grey) {
      const palette = avatarPalette(this.color);
      const tinted = avatarPalette(greyed(palette.color, rounded));
      this.colours = { grey: rounded, body: tinted.color, light: tinted.light, dark: tinted.dark, ink: tinted.ink };
    }
    return this.colours;
  }

  private drawFx(fx: readonly FxOut[], colours: Record<Tone, string>) {
    let dot = 0;
    let ring = 0;
    let glyph = 0;
    let badge = false;
    for (const effect of fx) {
      if (effect.k === "dot" && dot < this.dots.length) {
        const el = this.dots[dot++]!;
        set(el, "cx", effect.cx);
        set(el, "cy", effect.cy);
        set(el, "r", effect.r);
        set(el, "opacity", effect.o);
        set(el, "fill", colours[effect.tone]);
      } else if (effect.k === "ring" && ring < this.rings.length) {
        const el = this.rings[ring++]!;
        set(el, "cx", effect.cx);
        set(el, "cy", effect.cy);
        set(el, "r", effect.r);
        set(el, "stroke-width", effect.w);
        set(el, "opacity", effect.o);
        set(el, "stroke", colours.body);
        set(el, "transform", `rotate(${deg(effect.rot)} ${effect.cx} ${effect.cy})`);
        set(el, "stroke-dasharray", effect.dash === undefined ? "none" : `${effect.dash} ${1 - effect.dash}`);
      } else if (effect.k === "glyph" && glyph < this.glyphs.length) {
        const { g, parts } = this.glyphs[glyph++]!;
        set(g, "opacity", effect.o);
        set(g, "transform", `translate(${effect.x} ${effect.y}) scale(${effect.s})`);
        this.drawGlyph(parts, effect.g, "text");
      } else if (effect.k === "badge" && !badge) {
        badge = true;
        const b = this.badge;
        set(b.g, "opacity", effect.o);
        set(b.g, "transform", `translate(${effect.x} ${effect.y})`);
        set(b.disc, "r", effect.s);
        set(b.disc, "stroke-width", effect.s * 0.24);
        set(b.pulse, "r", effect.s * (1 + 0.9 * effect.pulse));
        set(b.pulse, "stroke-width", effect.s * 0.18);
        set(b.pulse, "opacity", effect.pulse > 0 ? 0.6 * (1 - effect.pulse) : 0);
        set(b.mark, "transform", `scale(${effect.s * 0.6})`);
        this.drawGlyph(b.parts, effect.g, "badge");
      }
    }
    for (let i = dot; i < this.dots.length; i++) set(this.dots[i]!, "opacity", 0);
    for (let i = ring; i < this.rings.length; i++) set(this.rings[i]!, "opacity", 0);
    for (let i = glyph; i < this.glyphs.length; i++) set(this.glyphs[i]!.g, "opacity", 0);
    if (!badge) set(this.badge.g, "opacity", 0);
  }

  private drawGlyph(parts: SVGPathElement[], id: GlyphId, on: keyof typeof GLYPH_CLASS) {
    const shapes = GLYPHS[id];
    parts.forEach((el, i) => {
      const part = shapes[i];
      if (!part) {
        set(el, "d", "");
        return;
      }
      set(el, "d", part.d);
      set(el, "class", GLYPH_CLASS[on][part.mode]);
      if (part.mode === "stroke") {
        set(el, "fill", "none");
        set(el, "stroke-width", 0.3);
        set(el, "stroke-linecap", "round");
        set(el, "stroke-linejoin", "round");
      } else {
        set(el, "stroke", "none");
      }
    });
  }
}
