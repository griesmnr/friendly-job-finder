import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { APPLICATION_STATUSES } from "@friendly-job-finder/shared";
import { describe, expect, it } from "vitest";

import {
  STATUS_COLOR_HEX,
  STATUS_DOT_CLASS,
  STATUS_ROW_ACCENT_CLASS,
} from "@/components/dashboard/statusVisuals";
import { badgeVariants } from "./badge.tsx";

// Raw source text of statusVisuals.ts, read with fs (NOT imported/executed),
// specifically so the tests below can assert against what Tailwind's JIT
// scanner actually sees -- source substrings -- rather than against
// runtime values, which is exactly what a template-string-interpolated
// rewrite of either map would still get right while silently generating no
// CSS at all. See the comment this backs up on STATUS_ROW_ACCENT_CLASS
// (and STATUS_DOT_CLASS) in statusVisuals.ts.
const statusVisualsSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../dashboard/statusVisuals.ts"),
  "utf-8",
);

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
  //
  // "applied" is a deliberate, approved exception (review follow-up on
  // this same ticket): its border is intentionally dimmed to `/60` opacity
  // instead of matching STATUS_COLOR_HEX at full strength, because at full
  // strength it was the single highest-contrast (~15.07:1 against this
  // app's real #171513 background) and therefore brightest border of all
  // nine statuses -- see statusVisuals.ts's STATUS_ROW_ACCENT_CLASS
  // comment for the full reasoning and the resulting ~6.03:1 contrast.
  // `/60` (not `/40`) was chosen because `/40` collided perceptually with
  // rejected's border color.
  it("STATUS_ROW_ACCENT_CLASS matches STATUS_COLOR_HEX exactly for every status except the approved 'applied' exception -- the two literal maps can't drift silently", () => {
    for (const status of APPLICATION_STATUSES) {
      if (status === "applied") {
        continue;
      }
      expect(STATUS_ROW_ACCENT_CLASS[status], status).toBe(
        `border-l-[${STATUS_COLOR_HEX[status]}] bg-[${STATUS_COLOR_HEX[status]}]/5`,
      );
    }
  });

  it("STATUS_ROW_ACCENT_CLASS['applied'] is the approved dimmed-border exception, not full-opacity or accidentally un-tinted", () => {
    expect(STATUS_ROW_ACCENT_CLASS.applied).toBe(
      `border-l-[${STATUS_COLOR_HEX.applied}]/60 bg-[${STATUS_COLOR_HEX.applied}]/5`,
    );
  });

  // The two drift-guard tests above compare RUNTIME values and would pass
  // even if either map were rebuilt with template-string interpolation
  // (e.g. `` `bg-[${hex}]` ``) instead of literal strings -- the computed
  // value would still match what's asserted here, but Tailwind's JIT
  // scanner only ever looks at SOURCE TEXT, never executes this module, so
  // an interpolated class name would never appear verbatim in the file and
  // would silently generate no CSS at all (no error, just a missing
  // style). These tests close that gap by asserting against the file's
  // raw source text instead of the imported, already-evaluated object.
  it("every STATUS_ROW_ACCENT_CLASS value appears verbatim in statusVisuals.ts's source text (catches silent Tailwind JIT drops from interpolated class names)", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(statusVisualsSource, status).toContain(STATUS_ROW_ACCENT_CLASS[status]);
    }
  });

  it("every STATUS_DOT_CLASS value appears verbatim in statusVisuals.ts's source text (same interpolation-drop gap as STATUS_ROW_ACCENT_CLASS above)", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(statusVisualsSource, status).toContain(STATUS_DOT_CLASS[status]);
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
