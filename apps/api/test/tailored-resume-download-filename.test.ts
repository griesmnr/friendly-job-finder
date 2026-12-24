import { OutgoingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { tailoredResumeDownloadFilename } from "../src/resumes/tailored-routes.js";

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
      // Pure ASCII out, regardless of what went in -- this header never
      // attempts the RFC 5987 encoding a literal non-ASCII filename needs.
      expect(name).toMatch(/^[\x20-\x7E]*$/);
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
});
