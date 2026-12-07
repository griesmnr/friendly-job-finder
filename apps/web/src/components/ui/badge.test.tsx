import { APPLICATION_STATUSES } from "@friendly-job-finder/shared";
import { describe, expect, it } from "vitest";

import {
  STATUS_COLOR_HEX,
  STATUS_DOT_CLASS,
  STATUS_ROW_ACCENT_CLASS,
} from "@/components/dashboard/statusVisuals";
import { badgeVariants } from "./badge.tsx";

// --------------------------------------------------------------------------
// Replaces an earlier version of this file that parsed a per-status hue
// (e.g. "lime") out of badgeVariants' own class string and looked it up in
// Tailwind's named color table. That approach stopped applying on
// 2026-12-04: Badge no longer colors its own background/text per status at
// all (every variant renders the same neutral `bg-secondary
// text-secondary-foreground` pill -- see badge.tsx's doc comment for why).
// Color now lives only in STATUS_DOT_CLASS's small leading square, as a
// literal hex value pixel-sampled from Claude Duet's own status legend, not
// a named Tailwind color -- so these tests work directly against hex
// values instead of resolving class names through a palette table.
// --------------------------------------------------------------------------

function hexToRgb(hex: string): [number, number, number] {
  const normalized = hex.replace("#", "");
  return [0, 2, 4].map((i) => Number.parseInt(normalized.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

/**
 * Perceptual color distance ("redmean", https://www.compuphase.com/cmetric.htm)
 * -- a cheap, well-known approximation of how different two colors LOOK.
 * Same formula this file used before the 2026-12-04 rewrite, now applied
 * directly to STATUS_COLOR_HEX's literal values instead of to resolved
 * Tailwind shades.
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

// Comfortably below the real minimum pairwise distance among the current
// eight colors (~76, between interviewing and offer -- the two values this
// app picked itself rather than sampled, since Claude Duet has no
// equivalent for either) so this doesn't force a palette change, while
// still well above what an accidental near-duplicate would score.
const MIN_DISTINCT_STATUS_DISTANCE = 50;

describe("status color source of truth", () => {
  it("STATUS_DOT_CLASS matches STATUS_COLOR_HEX exactly for every status -- the two literal maps can't drift silently", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(STATUS_DOT_CLASS[status], status).toBe(`bg-[${STATUS_COLOR_HEX[status]}]`);
    }
  });

  it("every status's color is a valid 6-digit hex string", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(STATUS_COLOR_HEX[status], status).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  // Ticket ce4e2a0: ApplicationRow's per-status left-border + background
  // tint. Same drift guard as the STATUS_DOT_CLASS test above, against the
  // same literal-string-not-interpolated requirement (Tailwind's JIT
  // scanner needs each `border-l-[#rrggbb] bg-[#rrggbb]/5` to appear
  // verbatim in statusVisuals.ts's source, not be built at runtime).
  it("STATUS_ROW_ACCENT_CLASS matches STATUS_COLOR_HEX exactly for every status -- the two literal maps can't drift silently", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(STATUS_ROW_ACCENT_CLASS[status], status).toBe(
        `border-l-[${STATUS_COLOR_HEX[status]}] bg-[${STATUS_COLOR_HEX[status]}]/5`,
      );
    }
  });

  it("every status's dot color is perceptually distinct from every other status's", () => {
    for (let i = 0; i < APPLICATION_STATUSES.length; i++) {
      for (let j = i + 1; j < APPLICATION_STATUSES.length; j++) {
        const a = APPLICATION_STATUSES[i];
        const b = APPLICATION_STATUSES[j];
        const distance = colorDistance(STATUS_COLOR_HEX[a], STATUS_COLOR_HEX[b]);
        expect(
          distance,
          `${a} (${STATUS_COLOR_HEX[a]}) vs ${b} (${STATUS_COLOR_HEX[b]})`,
        ).toBeGreaterThanOrEqual(MIN_DISTINCT_STATUS_DISTANCE);
      }
    }
  });
});

describe("Badge", () => {
  it("renders the exact same neutral pill classes for every variant -- color never lives on the pill itself", () => {
    const defaultClasses = badgeVariants({ variant: "default" });
    expect(defaultClasses).toContain("bg-secondary");
    expect(defaultClasses).toContain("text-secondary-foreground");

    for (const status of APPLICATION_STATUSES) {
      expect(badgeVariants({ variant: status }), status).toBe(defaultClasses);
    }
  });

  it("badgeVariants never reintroduces a per-status background or text color class", () => {
    for (const status of APPLICATION_STATUSES) {
      const className = badgeVariants({ variant: status });
      expect(className, status).not.toMatch(/\bbg-(?!secondary\b)[a-z]+-\d{3}\b/);
      expect(className, status).not.toMatch(/\btext-(?!secondary-foreground\b)[a-z]+-\d{3}\b/);
    }
  });
});
