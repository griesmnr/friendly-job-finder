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
      expect(name.startsWith("Stripe-")).toBe(true);
      // Recognisable, not just short: the cut lands after a whole word and
      // says it is a cut, rather than stopping mid-word.
      expect(name).toContain("...");
      expect(name).not.toMatch(/[A-Za-z]\.\.\.[A-Za-z]/); // "...": not glued onto a half word on the way in
      expect(name.length).toBeLessThan(STORED_NAME.length + role.length);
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
});
