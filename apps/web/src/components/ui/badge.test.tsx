import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import colors from "tailwindcss/colors.js";
import { describe, expect, it } from "vitest";

// --------------------------------------------------------------------------
// badgeVariants' per-status colors are plain Tailwind utility classes
// (bg-lime-100, dark:bg-lime-500/20, ...), not CSS custom properties -- so
// there is nothing to inspect at runtime via getComputedStyle in jsdom
// (which doesn't load Tailwind's generated stylesheet anyway). These tests
// instead resolve each variant's declared Tailwind color to its actual hex
// value (via the `tailwindcss` package's own color table, the same data
// Tailwind itself generates utilities from) and compare REAL COLORS, not
// class name strings.
//
// This exists specifically because a className-uniqueness check (see
// DashboardPage.test.tsx's "visually distinct status indicators" test)
// cannot catch two variants resolving to the same rendered color under
// different class names -- which is exactly what happened before this
// test existed: `backlog` used `bg-slate-100`/`text-slate-800`, and this
// theme's `default` variant (`bg-secondary text-secondary-foreground`,
// used for "no status yet") resolves to those exact same hex values,
// because `--secondary` IS slate at this shade. Different class name,
// identical rendered color, invisible to a string-uniqueness test.
// --------------------------------------------------------------------------

// Mirrors badgeVariants' variant -> Tailwind color family mapping in
// badge.tsx. Deliberately duplicated rather than imported: badge.tsx
// exports class-name strings (e.g. "bg-lime-100 text-lime-800 ..."), not a
// variant->hue lookup table, so there is nothing structured to import
// without inventing one just for this test. Keep this in sync with
// badge.tsx's `variant` map by hand if either changes.
const VARIANT_HUES: Record<string, string> = {
  backlog: "lime",
  needs_action: "orange",
  applied: "sky",
  heard_back: "violet",
  interviewing: "amber",
  offer: "emerald",
  rejected: "rose",
  closed: "indigo",
};

function hexToRgb(hex: string): [number, number, number] {
  const normalized = hex.replace("#", "");
  return [0, 2, 4].map((i) => Number.parseInt(normalized.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

function srgbChannelToLinear(c: number): number {
  const normalized = c / 255;
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(srgbChannelToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two colors, order-independent. */
function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Alpha-composites `fgHex` at `alpha` over `bgHex` (both opaque hex colors). */
function alphaComposite(fgHex: string, alpha: number, bgHex: string): string {
  const fg = hexToRgb(fgHex);
  const bg = hexToRgb(bgHex);
  const blended = fg.map((channel, i) => Math.round(channel * alpha + bg[i] * (1 - alpha)));
  return `#${blended.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/** Converts an `h s% l%` HSL triple (this theme's CSS variable format) to hex. */
function hslToHex(h: number, s: number, l: number): string {
  const sFraction = s / 100;
  const lFraction = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sFraction * Math.min(lFraction, 1 - lFraction);
  const f = (n: number) => lFraction - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x: number) =>
    Math.round(255 * f(x))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(0)}${toHex(8)}${toHex(4)}`;
}

/**
 * Reads a `--token: h s% l%;` value out of apps/web/src/index.css's actual
 * `:root` (light) or `.dark` block -- the real source of truth for the
 * theme's tokens -- rather than hand-copying numbers into this test, which
 * would silently stop matching the moment someone tunes the theme.
 */
function readCssVar(block: ":root" | ".dark", token: string): [number, number, number] {
  // Resolved via node:path from this test file's OWN url, not via
  // `new URL("../../index.css", import.meta.url)` -- Vite statically
  // recognizes that `new URL(<relative-asset-looking-string>,
  // import.meta.url)` shape and rewrites it into asset-bundling machinery,
  // which (at least under vitest's jsdom environment) does not hand back
  // a real `file:` URL for a `.css` path, so `fileURLToPath` on it throws
  // ("The URL must be of scheme file"). Resolving the directory first and
  // joining the relative path with node:path's `resolve` sidesteps that
  // rewrite entirely.
  const thisFile = fileURLToPath(import.meta.url);
  const cssPath = resolve(dirname(thisFile), "../../index.css");
  const css = readFileSync(cssPath, "utf-8");

  const blockPattern = block === ":root" ? /:root\s*\{([^}]*)\}/ : /\.dark\s*\{([^}]*)\}/;
  const blockMatch = css.match(blockPattern);
  if (!blockMatch) {
    throw new Error(`Could not find ${block} block in index.css`);
  }

  const varPattern = new RegExp(`--${token}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`);
  const varMatch = blockMatch[1].match(varPattern);
  if (!varMatch) {
    throw new Error(`Could not find --${token} inside ${block} in index.css`);
  }
  return [Number(varMatch[1]), Number(varMatch[2]), Number(varMatch[3])];
}

// The dark theme's card background -- what the 20%-alpha status fills
// actually composite onto in practice, since <Card> is the badge's
// immediate ancestor in DashboardPage.tsx.
const DARK_CARD_BG = hslToHex(...readCssVar(".dark", "card"));

// `tailwindcss`'s own color table is typed as a closed set of known color
// family keys, so indexing it with a plain `string` (VARIANT_HUES' values)
// doesn't type-check directly. The actual values are plain hex strings at
// runtime regardless -- this just gives TypeScript a shape it accepts for
// a genuinely dynamic lookup.
const colorShades = colors as unknown as Record<string, Record<string, string>>;
function shade(hue: string, weight: "100" | "300" | "500" | "800"): string {
  return colorShades[hue][weight];
}

describe("badgeVariants status colors", () => {
  it("every status variant clears WCAG AA (>= 4.5:1) in light mode (bg-{hue}-100 / text-{hue}-800)", () => {
    for (const [status, hue] of Object.entries(VARIANT_HUES)) {
      const bg = shade(hue, "100");
      const text = shade(hue, "800");
      const ratio = contrastRatio(bg, text);
      expect(ratio, `${status} (${hue}): ${bg} vs ${text}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("every status variant clears WCAG AA (>= 4.5:1) in dark mode (bg-{hue}-500/20% over card / text-{hue}-300)", () => {
    for (const [status, hue] of Object.entries(VARIANT_HUES)) {
      const blendedBg = alphaComposite(shade(hue, "500"), 0.2, DARK_CARD_BG);
      const text = shade(hue, "300");
      const ratio = contrastRatio(blendedBg, text);
      expect(ratio, `${status} (${hue}): ${blendedBg} vs ${text}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("every status variant's background is a genuinely distinct rendered color from every other (light mode)", () => {
    const bgHexes = Object.values(VARIANT_HUES).map((hue) => shade(hue, "100"));
    expect(new Set(bgHexes).size).toBe(bgHexes.length);
  });

  it("every status variant's background is a genuinely distinct rendered color from every other (dark mode)", () => {
    const bgHexes = Object.values(VARIANT_HUES).map((hue) =>
      alphaComposite(shade(hue, "500"), 0.2, DARK_CARD_BG),
    );
    expect(new Set(bgHexes).size).toBe(bgHexes.length);
  });

  // The regression this file exists to catch: a status variant resolving
  // to the SAME rendered color as the `default` variant (used for "no
  // status yet"), even under a different class name. `backlog` used to be
  // slate, which IS this theme's --secondary token at this shade -- caught
  // by comparing actual hex values below, which a className string
  // comparison (see DashboardPage.test.tsx) cannot do.
  it("no status variant's rendered color matches the default/no-status-yet badge's rendered color, in either theme", () => {
    const [lightH, lightS, lightL] = readCssVar(":root", "secondary");
    const [lightFgH, lightFgS, lightFgL] = readCssVar(":root", "secondary-foreground");
    const defaultLightBg = hslToHex(lightH, lightS, lightL);
    const defaultLightFg = hslToHex(lightFgH, lightFgS, lightFgL);

    const [darkH, darkS, darkL] = readCssVar(".dark", "secondary");
    const [darkFgH, darkFgS, darkFgL] = readCssVar(".dark", "secondary-foreground");
    const defaultDarkBg = hslToHex(darkH, darkS, darkL);
    const defaultDarkFg = hslToHex(darkFgH, darkFgS, darkFgL);

    for (const [status, hue] of Object.entries(VARIANT_HUES)) {
      const lightBg = shade(hue, "100");
      const lightFg = shade(hue, "800");
      expect(lightBg, `${status} light bg vs default light bg`).not.toBe(defaultLightBg);
      expect(lightFg, `${status} light fg vs default light fg`).not.toBe(defaultLightFg);

      const darkBg = alphaComposite(shade(hue, "500"), 0.2, DARK_CARD_BG);
      const darkFg = shade(hue, "300");
      expect(darkBg, `${status} dark bg vs default dark bg`).not.toBe(defaultDarkBg);
      expect(darkFg, `${status} dark fg vs default dark fg`).not.toBe(defaultDarkFg);
    }
  });
});
