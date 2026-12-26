// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// Read off disk: Vitest hands back an empty string for a stylesheet import,
// `?raw` included. That needs node's `fs`, so tsconfig.node.json compiles this
// file, as it does register-sw.test.ts.
const css = readFileSync(
  new URL("./live-midpoint.css", import.meta.url),
  "utf8",
);

// Contrast gate for the live-midpoint stylesheet (WCAG 2.1: 1.4.3 text 4.5:1,
// 1.4.11 UI components and large text 3:1). The colours are read from the
// stylesheet itself, so changing a token or one of the rules below re-runs the
// arithmetic. The theme is dark only; there is no light variant to check.

type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

const source = css.replace(/\/\*[\s\S]*?\*\//g, "");

function customProperty(name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(source);
  if (!match) throw new Error(`${name} is not declared in live-midpoint.css`);
  return match[1].trim();
}

/** A declaration's value in the first rule whose selector is exactly `selector`. */
function declaration(selector: string, property: string): string {
  for (const [, selectors, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(",").some((s) => s.trim() === selector)) continue;
    const match = new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(body);
    if (match) return match[1].trim();
  }
  throw new Error(`${selector} declares no ${property}`);
}

function parse(value: string): Rgba {
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref) return parse(customProperty(ref[1]));
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, (c) => c + c) : hex[1];
    const n = parseInt(h, 16);
    return [n >> 16, (n >> 8) & 255, n & 255, 1];
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(value);
  if (fn) {
    const [r, g, b, a = 1] = fn[1].split(",").map(Number);
    return [r, g, b, a];
  }
  throw new Error(`Cannot read the colour "${value}"`);
}

/** `top` painted over an opaque `under`. */
function over(top: Rgba, under: Rgb): Rgb {
  const a = top[3];
  return [
    top[0] * a + under[0] * (1 - a),
    top[1] * a + under[1] * (1 - a),
    top[2] * a + under[2] * (1 - a),
  ];
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// The surfaces things sit on. Cards are `--live-surface` (92% opaque) over the
// map; the page colour stands in for the dark basemap behind it.
const page = over(parse("var(--live-bg)"), [0, 0, 0]);
const card = over(parse("var(--live-surface)"), page);
const pill = over(parse("var(--live-glass)"), card);
const solid = (value: string): Rgb => over(parse(value), page);

const TEXT = 4.5;
const UI = 3;

describe("contrast helpers", () => {
  it("match the WCAG reference values", () => {
    expect(contrast([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 5);
    expect(contrast([119, 119, 119], [255, 255, 255])).toBeCloseTo(4.48, 2);
  });
});

describe("live-midpoint.css contrast", () => {
  // `--live-gray` is never behind text: it fills the dots that mean
  // "disconnected" or "stale", and the unselected venue marker.
  const gray = solid(declaration(".live-pill-dot--gray", "background"));

  it.each([
    ["disconnected pill dot on a pill", gray, pill, UI],
    ["stale ETA dot on a card", gray, card, UI],
    ["venue marker on the page colour", gray, page, UI],
    [
      "WhatsApp button label",
      solid(declaration(".live-btn--whatsapp", "color")),
      solid(declaration(".live-btn--whatsapp", "background")),
      TEXT,
    ],
    [
      "primary button label",
      solid(declaration(".live-btn-primary", "color")),
      solid(declaration(".live-btn-primary", "background")),
      TEXT,
    ],
    ["body text on the page", solid("var(--live-text)"), page, TEXT],
    ["body text on a card", solid("var(--live-text)"), card, TEXT],
    ["muted text on a card", solid("var(--live-text-muted)"), card, TEXT],
  ] as const)("%s", (_name, foreground, background, minimum) => {
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(minimum);
  });

  it("uses --live-gray for every fill the gray pairs stand for", () => {
    for (const selector of [
      ".live-pill-dot--gray",
      ".live-eta-row--stale .live-eta-dot",
      ".live-marker--venue",
    ]) {
      expect(declaration(selector, "background")).toBe("var(--live-gray)");
    }
  });
});
