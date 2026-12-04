import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APPLICATION_STATUSES, type ApplicationStatus } from "@friendly-job-finder/shared";
import colors from "tailwindcss/colors.js";
import { describe, expect, it } from "vitest";

import { badgeVariants } from "./badge.tsx";

// --------------------------------------------------------------------------
// badgeVariants' per-status colors are plain Tailwind utility classes
// (bg-lime-100, dark:bg-lime-500/20, ...), not CSS custom properties -- so
// there is nothing to inspect at runtime via getComputedStyle in jsdom
// (which doesn't load Tailwind's generated stylesheet anyway). These tests
// call the REAL `badgeVariants({ variant })` -- the exact function
// badge.tsx's <Badge> renders through -- and regex-parse the hue out of
// its ACTUAL returned class string, then resolve that hue to a real hex
// value via the `tailwindcss` package's own color table. They do NOT
// maintain a separate, hand-copied variant->hue table: an earlier version
// of this file did, and it caught nothing, because it checked its own
// data, not badge.tsx's. Proven by reverting badge.tsx's `backlog` variant
// back to slate and confirming these tests now fail (see the PR/commit
// history) -- a hand-copied table would have stayed "lime" and kept
// passing against a component that had quietly changed back to slate.
// --------------------------------------------------------------------------

type ShadeWeight = "100" | "300" | "500" | "800";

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

/**
 * Perceptual color distance ("redmean", https://www.compuphase.com/cmetric.htm)
 * -- a cheap, well-known approximation of how different two colors LOOK,
 * without a full Lab color-space conversion. Used instead of exact hex
 * equality for the distinctness checks below: two colors that are merely
 * very close (not byte-for-byte identical) would still pass an
 * exact-equality check despite reading as "basically the same badge" to a
 * real user.
 */
function colorDistance(hexA: string, hexB: string): number {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const rMean = (r1 + r2) / 2;
  const dR = r1 - r2;
  const dG = g1 - g2;
  const dB = b1 - b2;
  const weightR = 2 + rMean / 256;
  const weightG = 4;
  const weightB = 2 + (255 - rMean) / 256;
  return Math.sqrt(weightR * dR * dR + weightG * dG * dG + weightB * dB * dB);
}

// Comfortably below this palette's own smallest LEGITIMATE pairwise
// distance between two different statuses (~12.4, between heard_back's
// and closed's dark-mode fills -- the closest pair in the current
// palette, per a one-off measurement) so this threshold doesn't force a
// palette redesign, while still being well above what an accidental
// near-duplicate (a typo'd shade, or two colors that only differ by a
// couple of RGB units) would score. 0 -- an EXACT match, like the
// slate/secondary collision this file was originally written to catch --
// is always caught regardless of where this is set.
const MIN_DISTINCT_COLOR_DISTANCE = 10;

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
// family keys, so indexing it with a plain `string` (a hue parsed out of a
// class name at runtime) doesn't type-check directly. The actual values
// are plain hex strings at runtime regardless -- this just gives
// TypeScript a shape it accepts for a genuinely dynamic lookup.
const colorShades = colors as unknown as Record<string, Record<string, string>>;
function shade(hue: string, weight: ShadeWeight): string {
  const family = colorShades[hue];
  if (!family || !family[weight]) {
    throw new Error(`"${hue}-${weight}" is not a known Tailwind color -- check the parsed hue.`);
  }
  return family[weight];
}

/**
 * Calls the REAL `badgeVariants({ variant: status })` and regex-parses the
 * hue family (e.g. "lime") out of its actual returned class string,
 * requiring the light bg, light text, dark bg and dark text classes to all
 * name the SAME hue -- badge.tsx's convention for every status variant.
 * Throws (failing whichever test calls this) if badge.tsx's classes for
 * this status don't match that convention, including if the variant were
 * ever changed to the token-based `default` style instead of a Tailwind
 * color.
 */
function getVariantHue(status: ApplicationStatus): string {
  const className = badgeVariants({ variant: status });

  const lightBg = className.match(/\bbg-([a-z]+)-100\b/);
  const lightText = className.match(/\btext-([a-z]+)-800\b/);
  const darkBg = className.match(/dark:bg-([a-z]+)-500\/20\b/);
  const darkText = className.match(/dark:text-([a-z]+)-300\b/);

  if (!lightBg || !lightText || !darkBg || !darkText) {
    throw new Error(
      `badgeVariants({ variant: "${status}" }) => "${className}" doesn't match the expected bg-{hue}-100 / text-{hue}-800 / dark:bg-{hue}-500/20 / dark:text-{hue}-300 pattern.`,
    );
  }

  const hues = [lightBg[1], lightText[1], darkBg[1], darkText[1]];
  const distinctHues = new Set(hues);
  if (distinctHues.size !== 1) {
    throw new Error(
      `badgeVariants({ variant: "${status}" }) mixes hues across its own classes: ${hues.join(", ")} -- "${className}"`,
    );
  }

  return hues[0];
}

describe("badgeVariants status colors", () => {
  it("every status variant clears WCAG AA (>= 4.5:1) in light mode (bg-{hue}-100 / text-{hue}-800)", () => {
    for (const status of APPLICATION_STATUSES) {
      const hue = getVariantHue(status);
      const bg = shade(hue, "100");
      const text = shade(hue, "800");
      const ratio = contrastRatio(bg, text);
      expect(ratio, `${status} (${hue}): ${bg} vs ${text}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("every status variant clears WCAG AA (>= 4.5:1) in dark mode (bg-{hue}-500/20% over card / text-{hue}-300)", () => {
    for (const status of APPLICATION_STATUSES) {
      const hue = getVariantHue(status);
      const blendedBg = alphaComposite(shade(hue, "500"), 0.2, DARK_CARD_BG);
      const text = shade(hue, "300");
      const ratio = contrastRatio(blendedBg, text);
      expect(ratio, `${status} (${hue}): ${blendedBg} vs ${text}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("every status variant's background is a perceptually distinct color from every other (light mode)", () => {
    const bgHexes = APPLICATION_STATUSES.map((status) => shade(getVariantHue(status), "100"));
    for (let i = 0; i < bgHexes.length; i++) {
      for (let j = i + 1; j < bgHexes.length; j++) {
        const distance = colorDistance(bgHexes[i], bgHexes[j]);
        expect(
          distance,
          `${APPLICATION_STATUSES[i]} (${bgHexes[i]}) vs ${APPLICATION_STATUSES[j]} (${bgHexes[j]})`,
        ).toBeGreaterThanOrEqual(MIN_DISTINCT_COLOR_DISTANCE);
      }
    }
  });

  it("every status variant's background is a perceptually distinct color from every other (dark mode)", () => {
    const bgHexes = APPLICATION_STATUSES.map((status) =>
      alphaComposite(shade(getVariantHue(status), "500"), 0.2, DARK_CARD_BG),
    );
    for (let i = 0; i < bgHexes.length; i++) {
      for (let j = i + 1; j < bgHexes.length; j++) {
        const distance = colorDistance(bgHexes[i], bgHexes[j]);
        expect(
          distance,
          `${APPLICATION_STATUSES[i]} (${bgHexes[i]}) vs ${APPLICATION_STATUSES[j]} (${bgHexes[j]})`,
        ).toBeGreaterThanOrEqual(MIN_DISTINCT_COLOR_DISTANCE);
      }
    }
  });

  // The regression this file exists to catch: a status variant resolving
  // to a perceptually indistinguishable (not just non-identical) color
  // from the `default` variant (used for "no status yet"), even under a
  // different class name. `backlog` used to be slate, which IS this
  // theme's --secondary token at this shade -- caught below by comparing
  // ACTUAL rendered colors (badge.tsx's real classes vs index.css's real
  // tokens), which a className string comparison (see
  // DashboardPage.test.tsx) cannot do.
  it("no status variant's rendered color is perceptually close to the default/no-status-yet badge's rendered color, in either theme", () => {
    const [lightH, lightS, lightL] = readCssVar(":root", "secondary");
    const [lightFgH, lightFgS, lightFgL] = readCssVar(":root", "secondary-foreground");
    const defaultLightBg = hslToHex(lightH, lightS, lightL);
    const defaultLightFg = hslToHex(lightFgH, lightFgS, lightFgL);

    const [darkH, darkS, darkL] = readCssVar(".dark", "secondary");
    const [darkFgH, darkFgS, darkFgL] = readCssVar(".dark", "secondary-foreground");
    const defaultDarkBg = hslToHex(darkH, darkS, darkL);
    const defaultDarkFg = hslToHex(darkFgH, darkFgS, darkFgL);

    for (const status of APPLICATION_STATUSES) {
      const hue = getVariantHue(status);

      const lightBg = shade(hue, "100");
      const lightFg = shade(hue, "800");
      expect(
        colorDistance(lightBg, defaultLightBg),
        `${status} light bg (${lightBg}) vs default light bg (${defaultLightBg})`,
      ).toBeGreaterThanOrEqual(MIN_DISTINCT_COLOR_DISTANCE);
      expect(
        colorDistance(lightFg, defaultLightFg),
        `${status} light fg (${lightFg}) vs default light fg (${defaultLightFg})`,
      ).toBeGreaterThanOrEqual(MIN_DISTINCT_COLOR_DISTANCE);

      const darkBg = alphaComposite(shade(hue, "500"), 0.2, DARK_CARD_BG);
      const darkFg = shade(hue, "300");
      expect(
        colorDistance(darkBg, defaultDarkBg),
        `${status} dark bg (${darkBg}) vs default dark bg (${defaultDarkBg})`,
      ).toBeGreaterThanOrEqual(MIN_DISTINCT_COLOR_DISTANCE);
      expect(
        colorDistance(darkFg, defaultDarkFg),
        `${status} dark fg (${darkFg}) vs default dark fg (${defaultDarkFg})`,
      ).toBeGreaterThanOrEqual(MIN_DISTINCT_COLOR_DISTANCE);
    }
  });
});
