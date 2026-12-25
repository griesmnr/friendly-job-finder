import { OutgoingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  encodeRfc5987ExtValue,
  tailoredResumeDownloadFilename,
  tailoredResumeDownloadFilenameUtf8,
} from "../src/resumes/tailored-routes.js";

// --------------------------------------------------------------------------
// Pure unit tests: no Postgres, no network, no Fastify.
//
// tailoredResumeDownloadFilename is the Content-Disposition filename for a
// tailored resume's DOWNLOAD (ticket 3387ba3) -- distinct from
// tailoredFileName, which names the STORED copy and is the same string for
// every attempt made against one resume. See tailored-resumes.test.ts's
// "distinctive download filenames" describe block for the end-to-end proof
// that two applications produce two non-colliding names; this file is
// where the sanitising and truncation arguments themselves are tested,
// including the hostile inputs the ticket calls out by name: CRLF header
// injection, path traversal, a quote that would break out of the header's
// quoted-string, and non-ASCII text.
//
// Ticket ca7ccca ADDS to that non-ASCII coverage rather than replacing it:
// `tailoredResumeDownloadFilename`'s own non-ASCII test below (line ~147)
// still holds -- the ASCII `filename=` parameter still replaces non-Latin
// text with `_`, because Node's header validator still rejects a raw
// non-ASCII byte there. What ca7ccca adds is `tailoredResumeDownloadFilenameUtf8`
// (the new `filename*` parameter's value, carrying that same text
// losslessly) and a narrow fix to the ASCII fallback so two DIFFERENT
// non-Latin companies no longer collapse to the identical
// "Tailored-Resume.docx" -- see the "non-Latin input (ticket ca7ccca)"
// describe block.
// --------------------------------------------------------------------------

const STORED_NAME = "jordan-avery-tailored.docx";

/** None of these characters may ever appear in a filename this function
 * returns, regardless of how hostile the input is: `"` breaks out of the
 * header's quoted-string, CR/LF split the header into two, and `/`/`\`
 * are path separators that would let a `..` sequence actually traverse. */
function assertNoHostileCharacters(filename: string): void {
  expect(filename).not.toMatch(/["\r\n/\\]/);
}

describe("tailoredResumeDownloadFilename", () => {
  it("names the file after the company and role, not the stored (constant) name", () => {
    const name = tailoredResumeDownloadFilename(STORED_NAME, "Stripe", "Backend Engineer");
    expect(name).toBe("Stripe-Backend-Engineer.docx");
  });

  it("gives two different jobs two different names", () => {
    const stripe = tailoredResumeDownloadFilename(STORED_NAME, "Stripe", "Backend Engineer");
    const anthropic = tailoredResumeDownloadFilename(STORED_NAME, "Anthropic", "Platform Engineer");
    expect(stripe).not.toBe(anthropic);
  });

  it("preserves the stored file's own extension", () => {
    expect(tailoredResumeDownloadFilename("source.docx", "Stripe", "Backend Engineer")).toMatch(
      /\.docx$/,
    );
    expect(tailoredResumeDownloadFilename("no-extension", "Stripe", "Backend Engineer")).toBe(
      "Stripe-Backend-Engineer",
    );
  });

  describe("a missing role (nullable since ticket a4a782c)", () => {
    it("falls back to company-only, with no stray separator", () => {
      const name = tailoredResumeDownloadFilename(STORED_NAME, "Noname Robotics", null);
      expect(name).toBe("Noname-Robotics.docx");
      expect(name).not.toContain("--");
      expect(name.endsWith("-.docx")).toBe(false);
    });
  });

  describe("a missing or empty company (defensive -- the column is NOT NULL but not enforced non-empty)", () => {
    it("falls back to a fixed app-controlled name when company is empty", () => {
      expect(tailoredResumeDownloadFilename(STORED_NAME, "", "Backend Engineer")).toBe(
        "Backend-Engineer.docx",
      );
    });

    it("falls back to a fixed app-controlled name when company AND role are empty", () => {
      expect(tailoredResumeDownloadFilename(STORED_NAME, "", null)).toBe("Tailored-Resume.docx");
      expect(tailoredResumeDownloadFilename(STORED_NAME, "   ", "")).toBe("Tailored-Resume.docx");
    });
  });

  describe('the long case -- Nicole: "I know titles might get long"', () => {
    it("truncates a long role at a word boundary and marks the cut, keeping the company intact", () => {
      const role =
        "Senior Staff Software Engineer, Platform Infrastructure and Reliability Engineering Organization";
      const name = tailoredResumeDownloadFilename(STORED_NAME, "Stripe", role);
      // EXACT match, not a shape check (review fix, ticket 3387ba3 F2): the
      // previous version of this test asserted
      // `not.toMatch(/[A-Za-z]\.\.\.[A-Za-z]/)`, which can never fail --
      // "..." is only ever emitted at the END of a segment (see
      // truncateSegment), so it is always followed by "-", by the
      // extension, or by nothing, never by a letter. That assertion passed
      // identically whether the cut landed on a whole word or mid-word, so
      // it pinned nothing. Pinning the exact string DOES catch a
      // regression to a hard cut: mutating truncateSegment's word-boundary
      // backup to a plain `value.slice(0, budget)` was verified (and
      // reverted) to change this value to
      // "Stripe-Senior-Staff-Software-Engineer_-Platf....docx" -- a
      // different string, cut mid-word ("Platf" is not a word).
      expect(name).toBe("Stripe-Senior-Staff-Software-Engineer_....docx");
      assertNoHostileCharacters(name);
    });

    it("truncates a long company too, so an absurd company cannot produce an absurd filename", () => {
      const company = "A".repeat(500);
      const name = tailoredResumeDownloadFilename(STORED_NAME, company, "Engineer");
      expect(name.length).toBeLessThan(120);
      assertNoHostileCharacters(name);
    });

    it("leaves an ordinary, short role completely untouched", () => {
      expect(tailoredResumeDownloadFilename(STORED_NAME, "Stripe", "SRE")).toBe("Stripe-SRE.docx");
    });

    it("drops a segment entirely rather than emit one that is pure punctuation after the cut (review fix, ticket 3387ba3 F4)", () => {
      // The ONLY alphanumeric character sits past the truncation budget,
      // behind sixty separators. isMeaningfulSegment used to run BEFORE
      // truncation, so it saw the "A" and judged the segment meaningful --
      // then truncation cut the "A" away, and what actually got emitted
      // was punctuation only. Measured through the real route before this
      // fix: filename="----------------------------------------------....docx".
      const company = `${"-".repeat(60)}A`;
      const name = tailoredResumeDownloadFilename(STORED_NAME, company, null);
      // Dropped, not kept as a meaningless token -- same fallback as an
      // empty company.
      expect(name).toBe("Tailored-Resume.docx");
      expect(name).not.toMatch(/^[-.]+docx$/);
    });
  });

  describe("hostile input", () => {
    it("cannot inject a second header via CRLF", () => {
      const role = 'Engineer\r\nContent-Disposition: attachment; filename="evil.sh"';
      const name = tailoredResumeDownloadFilename(STORED_NAME, "Stripe", role);
      assertNoHostileCharacters(name);
      expect(name).not.toContain("\r");
      expect(name).not.toContain("\n");
    });

    it("cannot traverse a path via ../../", () => {
      const company = "../../etc/passwd";
      const name = tailoredResumeDownloadFilename(STORED_NAME, company, "Engineer");
      assertNoHostileCharacters(name);
      // No path separator survives at all, so there is no segment left for
      // a traversal to use even though "." itself stays allowed.
      expect(name).not.toMatch(/[/\\]/);
    });

    it("cannot break out of the header's quoted-string with a literal quote", () => {
      const company = 'Stripe", filename="evil.sh';
      const name = tailoredResumeDownloadFilename(STORED_NAME, company, "Engineer");
      assertNoHostileCharacters(name);
      expect(name).not.toContain('"');
    });

    it("replaces non-ASCII rather than mangling it into a broken encoding", () => {
      const company = "Café Münchén GmbH";
      const name = tailoredResumeDownloadFilename(STORED_NAME, company, "Ingenieur");
      assertNoHostileCharacters(name);
      // Pure ASCII out, regardless of what went in. This is a DELIBERATE
      // choice, not one Node forces on this parameter -- see the
      // "Node's validator accepts Latin-1 but this strips it anyway" test
      // below. The real RFC 5987 encoding a literal non-ASCII filename
      // needs is emitted on the SEPARATE `filename*` parameter (ticket
      // ca7ccca, tailoredResumeDownloadFilenameUtf8 + encodeRfc5987ExtValue),
      // not on this one.
      expect(name).toMatch(/^[\x20-\x7E]*$/);
    });

    it("Node's validator ACCEPTS a raw Latin-1 byte in filename=, but this still strips it (ca7ccca review fix to the comment's own claim)", () => {
      // Measured directly: `message.setHeader(..., 'filename="Société.docx"')`
      // does NOT throw -- U+0080-U+00FF (Latin-1 Supplement) passes Node's
      // header validator untouched. An earlier version of this module's
      // comment claimed Node "rejects a raw non-ASCII byte in filename=
      // outright", which is true for CJK/Cyrillic/U+0100+ but false for
      // this range -- so the whitelist stripping "é" here is NOT required
      // to avoid a 500. It is required to avoid emitting undeclared-charset
      // mojibake on a parameter with no `charset=`, which is exactly what
      // the new `filename*` parameter exists to carry correctly instead.
      const accented = "Société";
      const message = new OutgoingMessage();
      expect(() =>
        message.setHeader("content-disposition", `attachment; filename="${accented}.docx"`),
      ).not.toThrow();

      const name = tailoredResumeDownloadFilename(STORED_NAME, accented, "Ingenieur");
      expect(name).toMatch(/^[\x20-\x7E]*$/);
      expect(name).not.toContain("é");
    });

    it("cannot produce an absurd filename from a company that is entirely hostile characters", () => {
      const name = tailoredResumeDownloadFilename(STORED_NAME, '\r\n";/\\', "Engineer");
      assertNoHostileCharacters(name);
      // The company contributed nothing meaningful, so it is dropped
      // rather than kept as a meaningless token ahead of the role.
      expect(name).toBe("Engineer.docx");
    });

    it("combines a long AND hostile title without producing a broken, unsafe, or absurd name", () => {
      const role = `Senior Engineer\r\n${"X".repeat(300)}".."/../../`;
      const name = tailoredResumeDownloadFilename(STORED_NAME, "Stripe", role);
      assertNoHostileCharacters(name);
      expect(name.length).toBeLessThan(120);
      expect(name.startsWith("Stripe-")).toBe(true);
    });
  });

  // ------------------------------------------------------------------------
  // A HOSTILE storedFileName (review fix, ticket 3387ba3 F1).
  //
  // Every test above holds storedFileName at the one clean STORED_NAME and
  // varies only company/role. The review found that is exactly the gap:
  // `storedFileName` reaches this function too (as its extension), it is
  // built from the USER'S OWN uploaded resume file name -- attacker-
  // reachable through the ordinary upload endpoint, a quote included
  // (measured: a part filename of `resume.do"cx` stores verbatim) -- and the
  // old code took `storedFileName.slice(dot)` AS THE EXTENSION VERBATIM,
  // with no sanitising at all. `main`'s original line sanitised the WHOLE
  // name; this ticket's diff replaced that call and silently dropped
  // coverage of this one field. These tests vary storedFileName itself.
  // ------------------------------------------------------------------------
  describe("a hostile storedFileName (the field main used to protect)", () => {
    it("cannot break out of the header's quoted-string via a quote IN THE EXTENSION", () => {
      // The review's own repro: POST /resumes with part filename
      // `resume.do"cx` stores as `resume.do"cx`; tailoredFileName makes it
      // `resume-tailored.do"cx`.
      const name = tailoredResumeDownloadFilename('resume-tailored.do"cx', "Stripe", "Engineer");
      assertNoHostileCharacters(name);
      expect(name).not.toContain('"');
    });

    it("cannot inject a second filename parameter when the whole injected tail becomes the 'extension'", () => {
      // lastIndexOf(".") finds the LAST dot. With no second "." anywhere
      // after it, everything from the first (only) dot to the end of the
      // string -- including an injected `"; filename=...` -- used to be
      // treated as the extension and emitted verbatim.
      const name = tailoredResumeDownloadFilename(
        'resume-tailored.docx"; filename=evil_html',
        "Stripe",
        "Engineer",
      );
      assertNoHostileCharacters(name);
      expect(name).not.toContain(";");
      expect(name).not.toContain("=");
      // Bounded, not merely sanitised -- the injected tail is long and must
      // not be carried through at full length even once it is safe.
      expect(name.length).toBeLessThan(40);
    });

    it("does not let a second dot further in an injected tail confuse the extension into something unsafe", () => {
      // Here the LAST dot sits inside the injected tail's own "evil.sh",
      // so the naive extension becomes ".sh" -- wrong, but it must still be
      // SAFE: no quote survives from the text immediately before it.
      const name = tailoredResumeDownloadFilename(
        'resume-tailored.docx"; filename="evil.sh',
        "Stripe",
        "Engineer",
      );
      assertNoHostileCharacters(name);
    });

    it("cannot make the download 500 forever via a raw CRLF in the stored name", () => {
      // Not reachable through the upload endpoint (busboy rejects a CRLF
      // in a part filename before it ever reaches storage) -- only from a
      // hostile DB row. Defended anyway: a raw CR/LF in an HTTP header
      // value makes Node's own header validator throw, which is what made
      // this download 500 on every request against such a row on `main`.
      const name = tailoredResumeDownloadFilename(
        "resume-tailored.docx\r\nEvil: 1",
        "Stripe",
        "Engineer",
      );
      assertNoHostileCharacters(name);
      // Node's OWN header validator is what threw on `main`'s unsanitised
      // version (measured directly: ERR_INVALID_CHAR), so that is what
      // proves this is fixed -- a string-level character check proves
      // less than asking Node itself whether it accepts the header.
      const message = new OutgoingMessage();
      expect(() =>
        message.setHeader("content-disposition", `attachment; filename="${name}"`),
      ).not.toThrow();
    });

    it("leaves a normal extension completely untouched", () => {
      expect(tailoredResumeDownloadFilename("source.docx", "Stripe", "Engineer")).toBe(
        "Stripe-Engineer.docx",
      );
    });
  });

  // --------------------------------------------------------------------------
  // Ticket ca7ccca: a company or role that is ENTIRELY non-Latin sanitises to
  // nothing under the ASCII whitelist above (every character replaced with
  // `_`, which `isMeaningfulSegment` correctly calls meaningless) -- so EVERY
  // such application fell back to the identical "Tailored-Resume.docx",
  // exactly the collision ticket 3387ba3 exists to prevent. These tests
  // target that fallback path specifically: two different non-Latin inputs
  // must not produce the same ASCII name.
  // --------------------------------------------------------------------------
  describe("non-Latin input, the ASCII fallback (ticket ca7ccca)", () => {
    it("gives two different non-Latin companies two different ASCII fallback names", () => {
      // Measured on `main` before this fix: BOTH of these produced the
      // literal string "Tailored-Resume.docx" -- the collision this ticket
      // exists to close.
      const japanese = tailoredResumeDownloadFilename(STORED_NAME, "日本橋物流株式会社", null);
      const chinese = tailoredResumeDownloadFilename(STORED_NAME, "北京科技有限公司", null);
      const cyrillic = tailoredResumeDownloadFilename(STORED_NAME, "Рога и Копыта", null);
      expect(japanese).not.toBe(chinese);
      expect(japanese).not.toBe(cyrillic);
      expect(chinese).not.toBe(cyrillic);
      for (const name of [japanese, chinese, cyrillic]) {
        assertNoHostileCharacters(name);
        // Distinguishable, not just "not the literal old fallback" -- the
        // shape documents WHAT changed: a hash token appended to the same
        // fixed base, not a transliteration attempt.
        expect(name).toMatch(/^Tailored-Resume-[0-9a-f]{8}\.docx$/);
      }
    });

    it("is deterministic -- the same non-Latin company+role always produces the same ASCII fallback name", () => {
      const first = tailoredResumeDownloadFilename(STORED_NAME, "日本橋物流株式会社", "エンジニア");
      const second = tailoredResumeDownloadFilename(
        STORED_NAME,
        "日本橋物流株式会社",
        "エンジニア",
      );
      expect(first).toBe(second);
    });

    it("KNOWN LIMITATION: a Latin company with a non-Latin role collapses to the company name alone, so different non-Latin roles at the SAME company still collide in this ASCII parameter (ca7ccca review finding, follow-up ticket pending)", () => {
      // The hash fallback above only fires when the WHOLE base is empty.
      // Here the company survives sanitising on its own, so the base is
      // non-empty and no hash is appended -- the role is silently dropped
      // instead. That means three different non-Latin roles at ONE Latin
      // company all produce the identical ASCII fallback: this is NOT a
      // fixed case, and the assertion below is pinning that fact, not
      // claiming it is safe.
      //
      // filename* (tailoredResumeDownloadFilenameUtf8) is correct for all
      // three and is what every client built since 2011 actually shows
      // (RFC 6266 S4.3), so this is not the same collision Nicole's
      // complaint was about for a client that understands it -- but the
      // ASCII fallback, which some client will still fall back to, does
      // collide, and a future fix belongs in tailoredResumeDownloadFilename
      // itself (appending a token whenever a role/company segment -- not
      // just the whole base -- discards non-ASCII content), not here.
      const engineer = tailoredResumeDownloadFilename(STORED_NAME, "Rakuten", "エンジニア");
      const designer = tailoredResumeDownloadFilename(STORED_NAME, "Rakuten", "デザイナー");
      const productManager = tailoredResumeDownloadFilename(
        STORED_NAME,
        "Rakuten",
        "プロダクトマネージャー",
      );
      expect(engineer).toBe("Rakuten.docx");
      expect(designer).toBe("Rakuten.docx");
      expect(productManager).toBe("Rakuten.docx");
      expect(engineer).toBe(designer);
      expect(designer).toBe(productManager);
      assertNoHostileCharacters(engineer);
    });

    it("does NOT add a hash when the input is genuinely blank, not non-Latin (no regression to the fixed ca7ccca review found)", () => {
      // These are ticket 3387ba3's own pre-existing cases -- a blank
      // company, an all-whitespace company, and a company that is
      // ENTIRELY ASCII punctuation (not non-Latin at all). None of these
      // involve non-ASCII content being discarded, so none of them should
      // start getting a hash suffix they never had before.
      expect(tailoredResumeDownloadFilename(STORED_NAME, "", null)).toBe("Tailored-Resume.docx");
      expect(tailoredResumeDownloadFilename(STORED_NAME, "   ", "")).toBe("Tailored-Resume.docx");
      const allPunctuation = `${"-".repeat(60)}A`;
      expect(tailoredResumeDownloadFilename(STORED_NAME, allPunctuation, null)).toBe(
        "Tailored-Resume.docx",
      );
    });

    it("still leaves a Latin-with-diacritics company readable rather than hashed (the Société Générale case the ticket measured)", () => {
      // Some Latin letters survive the whitelist here (it is not ENTIRELY
      // discarded), so base is non-empty and this is unaffected by the
      // ca7ccca fix -- pinned exactly as the ticket's own table measured
      // it on `main`, so a regression that starts hashing this too would
      // be caught here.
      const name = tailoredResumeDownloadFilename(
        STORED_NAME,
        "Société Générale",
        "Ingénieur Logiciel",
      );
      expect(name).toBe("Soci_t_-G_n_rale-Ing_nieur-Logiciel.docx");
    });
  });

  // --------------------------------------------------------------------------
  // tailoredResumeDownloadFilenameUtf8 -- the `filename*` parameter's value
  // (ticket ca7ccca). Carries the real company/role text losslessly; this
  // is what a modern client actually displays for a non-Latin job. Mirrors
  // the ASCII function's own tests above (sanitising, truncation, the
  // three-way missing-field fallback) wherever the SAME behaviour is
  // expected, and adds the code-point-safe truncation case that only this
  // function needs.
  // --------------------------------------------------------------------------
  describe("tailoredResumeDownloadFilenameUtf8", () => {
    it("names the file after the company and role IN THEIR OWN SCRIPT, unlike the ASCII fallback", () => {
      const name = tailoredResumeDownloadFilenameUtf8(
        STORED_NAME,
        "日本橋物流株式会社",
        "エンジニア",
      );
      expect(name).toBe("日本橋物流株式会社-エンジニア.docx");
    });

    it("gives two different non-Latin jobs two different UTF-8 names (same property the ASCII fallback needs, proven directly here)", () => {
      const japanese = tailoredResumeDownloadFilenameUtf8(STORED_NAME, "日本橋物流株式会社", null);
      const chinese = tailoredResumeDownloadFilenameUtf8(STORED_NAME, "北京科技有限公司", null);
      expect(japanese).not.toBe(chinese);
      expect(japanese).toBe("日本橋物流株式会社.docx");
      expect(chinese).toBe("北京科技有限公司.docx");
    });

    it("preserves the stored file's own extension", () => {
      expect(
        tailoredResumeDownloadFilenameUtf8("source.docx", "日本橋物流株式会社", "エンジニア"),
      ).toMatch(/\.docx$/);
    });

    it("falls back to company-only when role is null, with no stray separator", () => {
      const name = tailoredResumeDownloadFilenameUtf8(STORED_NAME, "日本橋物流株式会社", null);
      expect(name).toBe("日本橋物流株式会社.docx");
      expect(name.endsWith("-.docx")).toBe(false);
    });

    it("falls back to the fixed app-controlled name when company and role are both empty, same as the ASCII function", () => {
      expect(tailoredResumeDownloadFilenameUtf8(STORED_NAME, "", null)).toBe(
        "Tailored-Resume.docx",
      );
      expect(tailoredResumeDownloadFilenameUtf8(STORED_NAME, "   ", "")).toBe(
        "Tailored-Resume.docx",
      );
    });

    describe("a company/role that is punctuation-only, not non-Latin (ca7ccca review fix)", () => {
      it('never emits the literal ".." -- a real route case with a stored resume that has no extension', () => {
        // Measured by the reviewer: isMeaningfulUtf8Segment used to accept
        // ANY character other than "-", so a company of ".." sanitised to
        // ".." (no slash, no whitespace, nothing for
        // sanitizeUtf8FilenameSegment to touch) and was judged
        // "meaningful" -- producing `filename*=UTF-8''..` for a stored
        // resume with no extension. This module's own
        // sanitizeUtf8FilenameSegment docblock argues "/" and "\" must be
        // stripped because nothing here can know every client's
        // decode-then-save behaviour; by that exact standard, a bare ".."
        // is just as unsafe to hand a client and must never be emitted
        // either.
        const name = tailoredResumeDownloadFilenameUtf8("resume-with-no-extension", "..", null);
        expect(name).not.toBe("..");
        expect(name).toBe("Tailored-Resume");
      });

      it("treats an all-punctuation company+role pair the same way, not as two meaningful segments", () => {
        const name = tailoredResumeDownloadFilenameUtf8("resume-with-no-extension", "...", "...");
        expect(name).not.toMatch(/^\.+-\.+$/);
        expect(name).toBe("Tailored-Resume");
      });

      it('"_", ";" and a literal quote are rejected the same way -- none is a letter or digit', () => {
        expect(tailoredResumeDownloadFilenameUtf8("resume-with-no-extension", "_", null)).toBe(
          "Tailored-Resume",
        );
        expect(tailoredResumeDownloadFilenameUtf8("resume-with-no-extension", ";", null)).toBe(
          "Tailored-Resume",
        );
        expect(tailoredResumeDownloadFilenameUtf8("resume-with-no-extension", '"', null)).toBe(
          "Tailored-Resume",
        );
      });

      it("still keeps a company that is punctuation PLUS a real letter or digit, same threshold as the ASCII function", () => {
        // Sanity check in the other direction: the fix must not become
        // "reject anything with punctuation in it" -- only "nothing BUT
        // punctuation" is rejected.
        expect(tailoredResumeDownloadFilenameUtf8(STORED_NAME, "AT&T", null)).toBe("AT&T.docx");
      });
    });

    it("strips a literal slash or backslash rather than letting it read as a path separator once decoded", () => {
      const name = tailoredResumeDownloadFilenameUtf8(STORED_NAME, "../../etc/passwd", "Engineer");
      expect(name).not.toMatch(/[/\\]/);
    });

    it("truncates by CODE POINT, not UTF-16 code unit, so a long title with an astral character never splits a surrogate pair", () => {
      // U+20000, a CJK Extension B character outside the Basic Multilingual
      // Plane -- one Unicode code point, but TWO UTF-16 code units (a
      // surrogate pair). Positioned so that a plain `value.slice(0, 47)`
      // (UTF-16 units, the truncation budget for the 50-char company
      // segment) lands exactly between the pair's two units, producing a
      // lone, unpaired high surrogate.
      const astral = "\u{20000}";
      const company = `${"A".repeat(46)}${astral}${"B".repeat(10)}`;
      const name = tailoredResumeDownloadFilenameUtf8(STORED_NAME, company, "Engineer");
      // Pinned exactly: code-point-correct truncation keeps the astral
      // character whole and cuts right after it (no "-" to back up to in
      // "A"*46, so the hard-cut path applies). A mid-pair slice would
      // instead leave a lone surrogate in this exact position, producing a
      // DIFFERENT string here.
      expect(name).toBe(`${"A".repeat(46)}${astral}...-Engineer.docx`);
      // The property that actually matters: a lone surrogate makes
      // encodeURIComponent throw a URIError ("URI malformed"), which would
      // 500 the whole download. This is what a mid-pair slice regression
      // would actually break.
      expect(() => encodeRfc5987ExtValue(name)).not.toThrow();
      expect(decodeURIComponent(encodeRfc5987ExtValue(name))).toBe(name);
    });

    it("leaves an ordinary short non-Latin role completely untouched", () => {
      expect(tailoredResumeDownloadFilenameUtf8(STORED_NAME, "Rakuten", "エンジニア")).toBe(
        "Rakuten-エンジニア.docx",
      );
    });
  });

  // --------------------------------------------------------------------------
  // encodeRfc5987ExtValue -- the RFC 5987 `ext-value` percent-encoder for the
  // `filename*` parameter (ticket ca7ccca). `encodeURIComponent` alone is
  // NOT sufficient: it leaves `* ' ( )` unescaped, and RFC 5987's attr-char
  // (the set an ext-value may leave bare) excludes all four. These tests
  // target that gap specifically, plus the header-injection surface the
  // ticket asked to be re-checked for this new parameter.
  // --------------------------------------------------------------------------
  describe("encodeRfc5987ExtValue", () => {
    it("percent-encodes the four RFC 5987 attr-char exceptions encodeURIComponent leaves raw", () => {
      // encodeURIComponent("O'Brien (Ltd)*Co") === "O'Brien%20(Ltd)*Co" --
      // leaving ', (, ), and * as literal characters. None of the four is
      // in RFC 5987's attr-char, so a conformant ext-value must escape
      // them too.
      const encoded = encodeRfc5987ExtValue("O'Brien (Ltd)*Co");
      expect(encoded).toBe("O%27Brien%20%28Ltd%29%2ACo");
      expect(encoded).not.toMatch(/['()*]/);
    });

    it("does not touch characters RFC 5987's attr-char already allows unescaped", () => {
      // "!" and "~" are both left raw by encodeURIComponent AND both are
      // in RFC 5987's attr-char list, so a correct encoder should not
      // touch them either -- over-encoding is not the bug this ticket is
      // fixing, under-encoding is.
      expect(encodeRfc5987ExtValue("a!b~c-d_e.f")).toBe("a!b~c-d_e.f");
    });

    it("round-trips through decodeURIComponent for text mixing non-Latin script with all four exception characters", () => {
      const value = "日本橋 (株) O'Reilly*Co";
      const encoded = encodeRfc5987ExtValue(value);
      expect(decodeURIComponent(encoded)).toBe(value);
    });

    it("cannot inject a second header via CRLF -- encodeURIComponent already escapes control characters", () => {
      const value = 'Engineer\r\nContent-Disposition: attachment; filename="evil.sh"';
      const encoded = encodeRfc5987ExtValue(value);
      expect(encoded).not.toMatch(/[\r\n]/);
      const message = new OutgoingMessage();
      expect(() =>
        message.setHeader(
          "content-disposition",
          `attachment; filename="fallback.docx"; filename*=UTF-8''${encoded}`,
        ),
      ).not.toThrow();
    });

    it("the full two-parameter header Node is actually asked to send is valid per Node's own validator, for a non-Latin company with all four exception characters", () => {
      // The exact instrument ticket ca7ccca's acceptance criteria ask for:
      // not a regex over the string, but Node's own header validator via
      // node:http's OutgoingMessage, built from the SAME template the
      // route uses.
      const ascii = tailoredResumeDownloadFilename(
        STORED_NAME,
        "日本橋 (株) O'Reilly*Co",
        "Engineer",
      );
      const utf8 = tailoredResumeDownloadFilenameUtf8(
        STORED_NAME,
        "日本橋 (株) O'Reilly*Co",
        "Engineer",
      );
      const header = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987ExtValue(utf8)}`;
      const message = new OutgoingMessage();
      expect(() => message.setHeader("content-disposition", header)).not.toThrow();
      // And the ASCII fallback parameter is still present and still a
      // real (non-colliding) name, not swallowed by the new parameter.
      expect(ascii).toMatch(/^[\x20-\x7E]*$/);
      expect(ascii.length).toBeGreaterThan(0);
    });

    it("the full two-parameter header is still accepted by Node's validator when the role tries CRLF header injection", () => {
      // Same instrument, same template, but the hostile case the ORIGINAL
      // review found rather than a non-Latin one: a role that tries to
      // split the header into two via CRLF now has to survive sanitising
      // for filename=, AND encodeURIComponent's escaping for filename*,
      // AND Node's own validator over the composed two-parameter value.
      const role = 'Engineer\r\nContent-Disposition: attachment; filename="evil.sh"';
      const ascii = tailoredResumeDownloadFilename(STORED_NAME, "Stripe", role);
      const utf8 = tailoredResumeDownloadFilenameUtf8(STORED_NAME, "Stripe", role);
      const header = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987ExtValue(utf8)}`;
      const message = new OutgoingMessage();
      expect(() => message.setHeader("content-disposition", header)).not.toThrow();
      expect(header).not.toMatch(/[\r\n]/);
    });
  });
});
