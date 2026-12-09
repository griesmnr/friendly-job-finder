import { describe, expect, it } from "vitest";
import {
  MAX_RESUME_NAME_LENGTH,
  deriveResumeName,
  resolveResumeName,
  validateResumeName,
} from "../src/resumes/name.js";

// --------------------------------------------------------------------------
// Pure unit tests: no Postgres, no network, no Fastify. Ticket 63b9edb
// explicitly calls this helper out as "looks trivial and isn't" and asks
// for it to be tested against nasty input: no extension, multiple dots,
// leading/trailing separators, a name that is only an extension,
// non-ASCII, and something longer than any sane column limit. Each gets
// its own describe block below.
// --------------------------------------------------------------------------

describe("deriveResumeName", () => {
  it("turns the ticket's own worked example into the expected name", () => {
    expect(deriveResumeName("Frontend_Resume_v3.pdf")).toBe("Frontend Resume v3");
  });

  it("replaces hyphens the same way as underscores", () => {
    expect(deriveResumeName("backend-engineer-resume.docx")).toBe("backend engineer resume");
  });

  describe("no extension", () => {
    it("keeps a filename with no dot at all unchanged", () => {
      expect(deriveResumeName("resume")).toBe("resume");
    });

    it("still normalizes separators even with no extension to strip", () => {
      expect(deriveResumeName("my_resume")).toBe("my resume");
    });
  });

  describe("multiple dots", () => {
    it("strips only the LAST dot-segment, leaving earlier dots alone", () => {
      expect(deriveResumeName("my.resume.final.docx")).toBe("my.resume.final");
    });

    it("handles a version-looking filename with several dots", () => {
      expect(deriveResumeName("resume.v2.1.pdf")).toBe("resume.v2.1");
    });
  });

  describe("leading/trailing separators", () => {
    it("trims leading and trailing underscores around the kept name", () => {
      expect(deriveResumeName("__Frontend_Resume__.pdf")).toBe("Frontend Resume");
    });

    it("trims leading and trailing hyphens", () => {
      expect(deriveResumeName("--resume--.pdf")).toBe("resume");
    });

    it("falls back to the default when the whole name is nothing but separators", () => {
      expect(deriveResumeName("___.pdf")).toBe("Resume");
    });

    it("falls back to the default for a filename that is itself empty", () => {
      expect(deriveResumeName("")).toBe("Resume");
    });
  });

  describe("a name that is only an extension", () => {
    it("falls back to the default rather than returning a bare '.pdf'", () => {
      expect(deriveResumeName(".pdf")).toBe("Resume");
    });

    it("falls back to the default for a dotfile-style name with a longer extension", () => {
      expect(deriveResumeName(".docx")).toBe("Resume");
    });

    it("leaves a lone trailing dot with nothing after it alone (not a real extension)", () => {
      // Not stripped (there's nothing AFTER the dot to call an
      // extension) -- the trailing dot itself survives, which is a
      // deliberately accepted, non-empty, non-crashing outcome, not one
      // of the ticket's listed nasty cases.
      expect(deriveResumeName("resume.")).toBe("resume.");
    });
  });

  describe("non-ASCII", () => {
    it("preserves non-ASCII letters, including with separators to normalize", () => {
      expect(deriveResumeName("日本語_レジュメ.pdf")).toBe("日本語 レジュメ");
    });

    it("preserves accented Latin characters", () => {
      expect(deriveResumeName("Résumé_Générique.pdf")).toBe("Résumé Générique");
    });

    it("handles an astral-plane character (surrogate pair) without corrupting it", () => {
      const name = deriveResumeName("resume_😀.pdf");
      expect(name).toBe("resume 😀");
      // Proves the emoji survived as ONE well-formed code point, not two
      // split/mangled UTF-16 code units ("resume " is 7 code points, plus
      // the emoji itself).
      expect(Array.from(name).length).toBe(8);
    });

    it("replaces a lone UTF-16 surrogate with U+FFFD instead of throwing or silently misbehaving", () => {
      // The literal string a JSON "\ud800" escape produces: not well-formed
      // Unicode. deriveResumeName has no error path (see its own doc
      // comment), so it must still return SOMETHING -- toWellFormed()'s
      // standard replacement -- rather than throw.
      const malformed = "resume_\ud800.pdf";
      expect(() => deriveResumeName(malformed)).not.toThrow();
      const result = deriveResumeName(malformed);
      expect(result.isWellFormed()).toBe(true);
      expect(result).toContain("�");
    });
  });

  describe("longer than any sane column limit", () => {
    it("truncates to MAX_RESUME_NAME_LENGTH code points", () => {
      const huge = `${"a".repeat(5000)}.pdf`;
      const result = deriveResumeName(huge);
      expect(Array.from(result).length).toBe(MAX_RESUME_NAME_LENGTH);
      expect(result).toBe("a".repeat(MAX_RESUME_NAME_LENGTH));
    });

    it("truncates by code point, not UTF-16 code unit, so a surrogate pair is never split", () => {
      // Each "😀" is one code point but two UTF-16 code units -- a naive
      // `.slice(0, MAX_RESUME_NAME_LENGTH)` on .length would land mid-pair
      // for an input built entirely out of them.
      const huge = "😀".repeat(5000);
      const result = deriveResumeName(huge);
      expect(Array.from(result).length).toBe(MAX_RESUME_NAME_LENGTH);
      expect(result.isWellFormed()).toBe(true);
      expect(result).toBe("😀".repeat(MAX_RESUME_NAME_LENGTH));
    });

    it("re-trims and re-falls-back if truncation lands right after trailing whitespace", () => {
      // MAX_RESUME_NAME_LENGTH characters of "a", then a space, then more
      // filler -- truncating at the limit lands exactly on that space.
      const huge = `${"a".repeat(MAX_RESUME_NAME_LENGTH)} ${"b".repeat(100)}.pdf`;
      const result = deriveResumeName(huge);
      expect(result).toBe("a".repeat(MAX_RESUME_NAME_LENGTH));
      expect(result.endsWith(" ")).toBe(false);
    });
  });

  it("strips control characters rather than storing them", () => {
    expect(deriveResumeName("resume\u0007_final.pdf")).toBe("resume final");
  });

  it("never returns an empty string for any input, fuzzed over nasty shapes", () => {
    const nasty = [
      "",
      ".",
      "..",
      "...",
      ".pdf",
      "...pdf",
      "____",
      "----",
      "_-_-_.pdf",
      " ",
      "\t\n",
      ".pdf.",
    ];
    for (const input of nasty) {
      const result = deriveResumeName(input);
      expect(result).not.toBe("");
      expect(result.trim()).not.toBe("");
    }
  });
});

describe("resolveResumeName", () => {
  it("uses the given name, trimmed, when one is provided", () => {
    expect(resolveResumeName("  My Custom Name  ", "resume.pdf")).toBe("My Custom Name");
  });

  it("falls back to deriveResumeName when no name is given at all", () => {
    expect(resolveResumeName(undefined, "Frontend_Resume_v3.pdf")).toBe("Frontend Resume v3");
  });

  it("falls back to deriveResumeName when the given name is blank after trimming", () => {
    expect(resolveResumeName("   ", "Frontend_Resume_v3.pdf")).toBe("Frontend Resume v3");
  });
});

describe("validateResumeName", () => {
  it("accepts a normal name, trimmed", () => {
    expect(validateResumeName("  My Resume  ")).toEqual({ ok: true, value: "My Resume" });
  });

  it("rejects a non-string value", () => {
    expect(validateResumeName(123)).toEqual({ ok: false, message: "name must be a string." });
    expect(validateResumeName(null)).toEqual({ ok: false, message: "name must be a string." });
    expect(validateResumeName(undefined)).toEqual({ ok: false, message: "name must be a string." });
  });

  it("rejects an empty string", () => {
    expect(validateResumeName("")).toEqual({ ok: false, message: "name must not be empty." });
  });

  it("rejects a whitespace-only string, naming the field", () => {
    const result = validateResumeName("   ");
    expect(result).toEqual({ ok: false, message: "name must not be empty." });
  });

  it("uses the custom field name in its message", () => {
    const result = validateResumeName("   ", "resumeName");
    expect(result).toEqual({ ok: false, message: "resumeName must not be empty." });
  });

  it("rejects a name longer than MAX_RESUME_NAME_LENGTH", () => {
    const tooLong = "a".repeat(MAX_RESUME_NAME_LENGTH + 1);
    expect(validateResumeName(tooLong)).toEqual({
      ok: false,
      message: `name must be at most ${MAX_RESUME_NAME_LENGTH} characters.`,
    });
  });

  it("accepts a name at exactly MAX_RESUME_NAME_LENGTH", () => {
    const exact = "a".repeat(MAX_RESUME_NAME_LENGTH);
    expect(validateResumeName(exact)).toEqual({ ok: true, value: exact });
  });

  it("rejects a lone UTF-16 surrogate instead of silently accepting it", () => {
    const result = validateResumeName("resume \ud800 name");
    expect(result).toEqual({ ok: false, message: "name must be valid Unicode text." });
  });

  it("rejects control characters", () => {
    const result = validateResumeName("resume\u0007name");
    expect(result).toEqual({ ok: false, message: "name must not contain control characters." });
  });

  it("accepts non-ASCII text", () => {
    expect(validateResumeName("日本語のレジュメ")).toEqual({ ok: true, value: "日本語のレジュメ" });
  });

  it("measures the length cap by Unicode CODE POINT, not UTF-16 code unit -- exactly MAX_RESUME_NAME_LENGTH astral-plane characters (2 units each) must still be accepted", () => {
    // Opus review on ticket 63b9edb: this used to measure `trimmed.length`
    // (UTF-16 units) while deriveResumeName truncates by code point, so a
    // value with exactly MAX_RESUME_NAME_LENGTH code points built out of
    // astral-plane characters -- 2x that many UTF-16 units -- was
    // wrongly rejected as "too long" by THIS function even though
    // deriveResumeName would never produce anything longer. This is the
    // direct regression test for that drift: it accepts a string this
    // long only if the cap is measured the same way deriveResumeName
    // measures it.
    const exactlyAtTheLimit = "😀".repeat(MAX_RESUME_NAME_LENGTH);
    expect(exactlyAtTheLimit.length).toBe(MAX_RESUME_NAME_LENGTH * 2);
    expect(validateResumeName(exactlyAtTheLimit)).toEqual({
      ok: true,
      value: exactlyAtTheLimit,
    });
  });

  it("still rejects one MORE astral-plane character than the code-point cap allows", () => {
    const oneOver = "😀".repeat(MAX_RESUME_NAME_LENGTH + 1);
    expect(validateResumeName(oneOver)).toEqual({
      ok: false,
      message: `name must be at most ${MAX_RESUME_NAME_LENGTH} characters.`,
    });
  });

  it("end-to-end: deriveResumeName's own output for a filename built entirely out of astral-plane characters always passes validateResumeName -- the server never generates a name its own validator would reject", () => {
    // Concrete failure this guards against (opus review): a user opens
    // PATCH /resumes/:id's rename field, changes nothing, saves the
    // exact value the server itself derived and stored, and gets a 400
    // on it.
    const hugeAstralFilename = `${"😀".repeat(5000)}.pdf`;
    const derived = deriveResumeName(hugeAstralFilename);
    expect(validateResumeName(derived)).toEqual({ ok: true, value: derived });
  });
});
