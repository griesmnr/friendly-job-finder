import { describe, expect, it } from "vitest";
import {
  APPLICATION_MAIL_FILTER,
  DEFAULT_LOOKBACK_DAYS,
  GMAIL_QUERY_MAX_CHARS,
  buildApplicationMailQuery,
} from "../src/integrations/google/gmail/filter.js";
import {
  GmailMessageShapeError,
  MAX_EXTRACTED_BODY_CHARS,
  decodeBase64Url,
  emailHtmlToPlainText,
  parseGmailMessage,
  readHeader,
} from "../src/integrations/google/gmail/message.js";

// --------------------------------------------------------------------------
// Ticket d50845b: the PURE half of the Gmail read client -- the query the
// filter builds, and the reduction of a Gmail message to the four fields a
// classifier reads.
//
// No database and no fetch, so this file runs with POSTGRES_* unset. The
// HTTP half (pagination, the page cap, backoff, and the 401 rule) is in
// test/gmail-client.test.ts, and the 401 rule end-to-end against a real
// stored grant is in test/gmail-token-401.test.ts.
// --------------------------------------------------------------------------

/** A fixed "now" so every window assertion is exact. */
const NOW = new Date("2026-12-20T12:00:00.000Z");

function encode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

describe("buildApplicationMailQuery", () => {
  it("bounds a 90-day window with an exact epoch-second `after:`", () => {
    const query = buildApplicationMailQuery({ now: NOW, lookbackDays: 90 });

    const expectedAfter = Math.floor((NOW.getTime() - 90 * 86_400_000) / 1000);
    expect(query.startsWith(`after:${expectedAfter} `)).toBe(true);

    // Sanity on the fixture itself: the bound really is 90 days earlier, not
    // some other arithmetic that happens to agree with the implementation.
    expect(new Date(expectedAfter * 1000).toISOString()).toBe("2026-09-21T12:00:00.000Z");
  });

  it("defaults to the 90-day window Nicole chose", () => {
    expect(DEFAULT_LOOKBACK_DAYS).toBe(90);
    expect(buildApplicationMailQuery({ now: NOW })).toBe(
      buildApplicationMailQuery({ now: NOW, lookbackDays: 90 }),
    );
  });

  it("contains every phrase, quoted, and every sender domain", () => {
    const query = buildApplicationMailQuery({ now: NOW });

    for (const phrase of APPLICATION_MAIL_FILTER.phrases) {
      expect(query, `phrase missing from query: ${phrase}`).toContain(`"${phrase}"`);
    }
    for (const domain of APPLICATION_MAIL_FILTER.senderDomains) {
      expect(query, `sender domain missing from query: ${domain}`).toContain(`from:${domain}`);
    }
  });

  it("is a UNION: phrases OR senders, not phrases AND senders", () => {
    const query = buildApplicationMailQuery({ now: NOW });

    const firstPhrase = `"${APPLICATION_MAIL_FILTER.phrases[0]}"`;
    const firstDomain = `from:${APPLICATION_MAIL_FILTER.senderDomains[0]}`;

    // The two groups are joined by OR, and the join is the only thing
    // between the last phrase and the first sender term.
    const lastPhrase = `"${APPLICATION_MAIL_FILTER.phrases.at(-1) as string}"`;
    expect(query).toContain(`${lastPhrase}) OR (${firstDomain}`);

    // And neither group is ANDed with the other: no bare space joins them.
    expect(query).not.toContain(`${lastPhrase}) (${firstDomain}`);
    expect(query).toContain(firstPhrase);
  });

  it("wraps the whole union in parentheses so the window ANDs with all of it", () => {
    // THE PRECEDENCE TEST. Gmail's implicit AND binds tighter than OR, so
    // `after:X a OR b` means `(after:X AND a) OR b` -- every message from a
    // listed sender, forever, with no window at all. The window bound only
    // applies to the whole union if the union is parenthesised, so this
    // asserts the shape rather than merely that the pieces are present.
    const query = buildApplicationMailQuery({ now: NOW });
    const afterEnd = query.indexOf(" ");
    const rest = query.slice(afterEnd + 1);

    expect(rest.startsWith("(")).toBe(true);
    expect(rest.endsWith(")")).toBe(true);

    // The opening paren closes only at the very end -- i.e. one group spans
    // the entire filter rather than the window landing inside a partial one.
    let depth = 0;
    let closedAt = -1;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "(") depth += 1;
      else if (rest[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    expect(closedAt).toBe(rest.length - 1);
  });

  it("stays under the query-length ceiling, with the lists as shipped", () => {
    const query = buildApplicationMailQuery({ now: NOW });
    expect(query.length).toBeLessThanOrEqual(GMAIL_QUERY_MAX_CHARS);
  });

  it("excludes her own sent mail (ticket d5a1ecd)", () => {
    // The query used to have no in:inbox, no labelIds and no -from:me, so
    // users.messages.list returned every reply she wrote and paid to
    // classify it -- 28 of 427 messages in her first real scan.
    const query = buildApplicationMailQuery({ now: NOW });
    expect(query).toContain("-from:me");
  });

  it("ANDs -from:me with the whole union, not with one branch of it", () => {
    // The same trap as the window-bound test above, in a new shape: if
    // -from:me sat outside the union's enclosing group (e.g. as a bare term
    // next to after:X, or after the union's closing paren) it would only
    // exclude sent mail from whichever branch happens to be adjacent to it
    // textually, not from the union as a whole. Pin the exact placement:
    // immediately inside the single group that starts right after the
    // window bound, and preceding the union.
    const query = buildApplicationMailQuery({ now: NOW });
    const rest = query.slice(query.indexOf(" ") + 1);
    expect(rest.startsWith("(-from:me (")).toBe(true);
  });

  it("keeps the union wrapped as ONE group inside the -from:me group, not just -from:me placed inside SOME group", () => {
    // The gap the previous test leaves: -from:me can sit exactly where the
    // test above requires -- "(-from:me (" -- and the query can still be
    // wrong, if the paren right after "-from:me " belongs to the FIRST
    // branch of the union rather than to a wrap around the whole union:
    //
    //     after:X (-from:me (phrases) OR (senders))
    //
    // That has no top-level OR (there's still exactly one top-level paren
    // spanning start to end), so the existing "wraps the whole union in
    // parentheses" test below does NOT catch it either. But it reads as
    // `(-from:me AND (phrases)) OR (senders)`: the exclusion silently
    // applies to the phrase branch only, letting every sender-matched
    // message from her own address back in.
    //
    // So assert the one thing that actually distinguishes the two shapes:
    // the paren that opens immediately after "-from:me " must be the SAME
    // paren that closes at the very end of the query -- i.e. it wraps the
    // whole union, not just its first branch.
    const query = buildApplicationMailQuery({ now: NOW });
    const marker = "-from:me (";
    const markerIndex = query.indexOf(marker);
    expect(markerIndex).toBeGreaterThan(-1);
    const groupStart = markerIndex + marker.length - 1;
    expect(query[groupStart]).toBe("(");

    let depth = 0;
    let closedAt = -1;
    for (let i = groupStart; i < query.length; i += 1) {
      if (query[i] === "(") depth += 1;
      else if (query[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    // This group's close must land right before the query's own final
    // character (the outer group's closing paren) -- i.e. nothing else
    // follows it except that one final ")".
    expect(closedAt).toBe(query.length - 2);
    expect(query.endsWith(")")).toBe(true);
  });

  it("rejects a non-positive window rather than querying all of history", () => {
    expect(() => buildApplicationMailQuery({ now: NOW, lookbackDays: 0 })).toThrow(RangeError);
    expect(() => buildApplicationMailQuery({ now: NOW, lookbackDays: -1 })).toThrow(RangeError);
    expect(() => buildApplicationMailQuery({ now: NOW, lookbackDays: Number.NaN })).toThrow(
      RangeError,
    );
  });
});

describe("APPLICATION_MAIL_FILTER", () => {
  it("has no duplicate or empty entries in either list", () => {
    const { phrases, senderDomains } = APPLICATION_MAIL_FILTER;
    expect(new Set(phrases).size).toBe(phrases.length);
    expect(new Set(senderDomains).size).toBe(senderDomains.length);
    for (const entry of [...phrases, ...senderDomains]) {
      expect(entry.trim()).not.toBe("");
    }
  });

  it("has no phrase that another phrase already subsumes", () => {
    // Gmail matches a quoted phrase as a token sequence anywhere in the
    // message, so a phrase CONTAINING another matches a strict subset of it
    // and spends query budget on nothing. This keeps the list honest as it
    // is tuned.
    const { phrases } = APPLICATION_MAIL_FILTER;
    for (const phrase of phrases) {
      for (const other of phrases) {
        if (phrase === other) continue;
        expect(phrase.includes(other), `"${phrase}" is already covered by "${other}"`).toBe(false);
      }
    }
  });

  it("has no sender domain that another entry already covers by subdomain", () => {
    // `from:greenhouse.io` matches boards.greenhouse.io too, so listing a
    // subdomain separately is dead weight. Guards the "one entry per vendor
    // domain, not per hostname" rule in the constant's comment.
    const { senderDomains } = APPLICATION_MAIL_FILTER;
    for (const domain of senderDomains) {
      for (const other of senderDomains) {
        if (domain === other) continue;
        expect(
          domain.endsWith(`.${other}`),
          `${domain} is already covered by ${other} via subdomain matching`,
        ).toBe(false);
      }
    }
  });

  it("does not contain a bare `application` term", () => {
    // The one term that would turn this filter back into "classify
    // everything" in a software engineer's inbox. The phrase forms cover the
    // application sense of the word; see the constant's comment.
    expect(APPLICATION_MAIL_FILTER.phrases).not.toContain("application");
  });

  it("does not contain linkedin.com (ticket d5a1ecd: 79 messages, 0 applications)", () => {
    // Pinned so a future "tidy-up" cannot silently restore it. Measured on
    // Nicole's first real scan: 79 of 427 messages were linkedin.com
    // senders and none of them were an application -- 59 were job-alert
    // digests she cannot turn off. indeed.com and ziprecruiter.com also
    // measured zero applications in that scan but are deliberately left in
    // -- see the constant's comment -- because, unlike LinkedIn, they
    // produced almost no traffic to measure in the first place.
    expect(APPLICATION_MAIL_FILTER.senderDomains).not.toContain("linkedin.com");
    expect(APPLICATION_MAIL_FILTER.senderDomains).toContain("indeed.com");
    expect(APPLICATION_MAIL_FILTER.senderDomains).toContain("ziprecruiter.com");

    const query = buildApplicationMailQuery({ now: NOW });
    expect(query).not.toContain("linkedin.com");
  });

  it("keeps the phrase set load-bearing: it alone covers the common wordings", () => {
    // Ticket comment #1's correction, asserted rather than only commented:
    // a company-direct confirmation matches NO sender domain, so if these
    // wordings were not in the phrase list the feature would miss the large
    // minority of her applications that are company-direct.
    const query = buildApplicationMailQuery({ now: NOW });
    for (const wording of ["you applied", "your application", "thank you for your interest"]) {
      expect(query).toContain(`"${wording}"`);
    }
  });
});

describe("readHeader", () => {
  const headers = [
    { name: "From", value: "Acme Careers <no-reply@acme.example>" },
    { name: "SUBJECT", value: "Your application to Acme" },
    { name: "date", value: "Thu, 18 Dec 2026 09:00:00 +0000" },
  ];

  it("matches a header name case-insensitively", () => {
    // RFC 5322 field names are case-insensitive and real mail arrives with
    // every spelling. Exact matching would drop the sender for SOME senders
    // and not others -- a partial, sender-dependent blindness.
    expect(readHeader(headers, "from")).toBe("Acme Careers <no-reply@acme.example>");
    expect(readHeader(headers, "Subject")).toBe("Your application to Acme");
    expect(readHeader(headers, "DATE")).toBe("Thu, 18 Dec 2026 09:00:00 +0000");
  });

  it("returns an empty string for an absent header or a malformed list", () => {
    expect(readHeader(headers, "Reply-To")).toBe("");
    expect(readHeader(undefined, "From")).toBe("");
    expect(readHeader("not-an-array", "From")).toBe("");
    expect(readHeader([null, 7, { name: 1 }], "From")).toBe("");
  });
});

describe("decodeBase64Url", () => {
  it("decodes base64url, which is what Gmail sends", () => {
    // Gmail part bodies are base64url (RFC 4648 §5), not plain base64: `-`
    // and `_` for `+` and `/`. A plain-base64 decode mangles any body whose
    // bytes happen to produce those characters.
    const text = "Thanks for applying — we'll be in touch? yes!~";
    expect(decodeBase64Url(encode(text))).toBe(text);
  });

  it("returns an empty string rather than throwing on junk", () => {
    expect(decodeBase64Url(undefined)).toBe("");
    expect(decodeBase64Url("")).toBe("");
    expect(decodeBase64Url(42)).toBe("");
  });
});

describe("emailHtmlToPlainText", () => {
  it("drops style and script BODIES, not just their tags", () => {
    // The shared sources/html.ts helper strips tags, which would leave the
    // CSS between <style> tags as body text. In a marketing HTML email that
    // is frequently most of the message, and it would ride into a
    // classifier prompt as content.
    const html = [
      "<html><head><style>.btn{color:#fff;background:#003}</style></head>",
      "<body><script>var t=1;</script><p>Thank you for applying to Acme.</p></body></html>",
    ].join("");

    const text = emailHtmlToPlainText(html);
    expect(text).toContain("Thank you for applying to Acme.");
    expect(text).not.toContain("color:#fff");
    expect(text).not.toContain("var t=1");
  });

  it("drops HTML comments, which carry whole Outlook conditional blocks", () => {
    const html = "<!--[if mso]><p>Outlook only</p><![endif]--><p>Your application</p>";
    const text = emailHtmlToPlainText(html);
    expect(text).toContain("Your application");
    expect(text).not.toContain("Outlook only");
  });

  it("keeps block boundaries as line breaks and decodes entities", () => {
    const html = "<p>Role: Engineer &amp; Scientist</p><p>Status:&nbsp;received</p>";
    expect(emailHtmlToPlainText(html)).toBe("Role: Engineer & Scientist\nStatus: received");
  });
});

describe("parseGmailMessage", () => {
  function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: "msg-1",
      threadId: "thread-1",
      internalDate: "1766052000000",
      payload: {
        mimeType: "text/plain",
        filename: "",
        headers: [
          { name: "From", value: "Acme Careers <no-reply@acme.example>" },
          { name: "Subject", value: "Your application to Acme" },
          { name: "Date", value: "Thu, 18 Dec 2026 09:00:00 +0000" },
        ],
        body: { size: 20, data: encode("Thanks for applying.") },
      },
      ...overrides,
    };
  }

  it("reduces a message to exactly the classifier's fields", () => {
    const parsed = parseGmailMessage(message());
    expect(parsed).toEqual({
      id: "msg-1",
      threadId: "thread-1",
      sender: "Acme Careers <no-reply@acme.example>",
      subject: "Your application to Acme",
      receivedAt: new Date(1766052000000),
      bodyText: "Thanks for applying.",
    });
    // Nothing else comes along -- no labels, no snippet, no other headers.
    expect(Object.keys(parsed).sort()).toEqual([
      "bodyText",
      "id",
      "receivedAt",
      "sender",
      "subject",
      "threadId",
    ]);
  });

  it("never carries Gmail's snippet, which is body content by another name", () => {
    const parsed = parseGmailMessage(
      message({ snippet: "SNIPPET-CONTENT-THAT-MUST-NOT-TRAVEL", labelIds: ["INBOX"] }),
    );
    expect(JSON.stringify(parsed)).not.toContain("SNIPPET-CONTENT");
    expect(JSON.stringify(parsed)).not.toContain("INBOX");
  });

  it("prefers internalDate over the sender-written Date header", () => {
    // internalDate is Gmail's own receive time; the Date header is written
    // by the sender and is occasionally years out.
    const parsed = parseGmailMessage(
      message({
        internalDate: "1766052000000",
        payload: {
          ...(message().payload as Record<string, unknown>),
          headers: [{ name: "Date", value: "Tue, 01 Jan 2013 00:00:00 +0000" }],
        },
      }),
    );
    expect(parsed.receivedAt).toEqual(new Date(1766052000000));
  });

  it("falls back to the Date header when internalDate is absent", () => {
    const base = message();
    const { internalDate: _dropped, ...withoutInternalDate } = base;
    const parsed = parseGmailMessage(withoutInternalDate);
    expect(parsed.receivedAt).toEqual(new Date("2026-12-18T09:00:00.000Z"));
  });

  it("throws when there is no trustworthy received date at all", () => {
    // Deliberately fatal, unlike a missing subject: receivedAt IS the
    // application date for a confirmation, so an invented value corrupts a
    // row the user sees.
    expect(() =>
      parseGmailMessage({
        id: "msg-1",
        threadId: "thread-1",
        payload: { mimeType: "text/plain", headers: [], body: {} },
      }),
    ).toThrow(GmailMessageShapeError);
  });

  it("throws when the message cannot be identified", () => {
    expect(() => parseGmailMessage({ threadId: "t" })).toThrow(GmailMessageShapeError);
    expect(() => parseGmailMessage({ id: "m" })).toThrow(GmailMessageShapeError);
    expect(() => parseGmailMessage("not an object")).toThrow(GmailMessageShapeError);
  });

  it("degrades to empty strings for a missing From, Subject or body", () => {
    // A real mailbox contains all three. A scan that threw here would stop
    // on the first odd message instead of delivering the good ones around it.
    const parsed = parseGmailMessage({
      id: "msg-2",
      threadId: "thread-2",
      internalDate: "1766052000000",
      payload: { mimeType: "text/plain", headers: [], body: {} },
    });
    expect(parsed.sender).toBe("");
    expect(parsed.subject).toBe("");
    expect(parsed.bodyText).toBe("");
  });

  it("walks a nested multipart tree for its text", () => {
    const parsed = parseGmailMessage(
      message({
        payload: {
          mimeType: "multipart/mixed",
          filename: "",
          headers: [{ name: "From", value: "a@b.example" }],
          body: {},
          parts: [
            {
              mimeType: "multipart/alternative",
              filename: "",
              body: {},
              parts: [
                { mimeType: "text/plain", filename: "", body: { data: encode("plain body") } },
                {
                  mimeType: "text/html",
                  filename: "",
                  body: { data: encode("<p>html body</p>") },
                },
              ],
            },
          ],
        },
      }),
    );
    expect(parsed.bodyText).toBe("plain body");
  });

  it("falls back to HTML when the text/plain part is an empty placeholder", () => {
    // multipart/alternative with a near-empty text/plain alongside the real
    // HTML is common. First-match-wins would classify the placeholder.
    const parsed = parseGmailMessage(
      message({
        payload: {
          mimeType: "multipart/alternative",
          filename: "",
          headers: [],
          body: {},
          parts: [
            { mimeType: "text/plain", filename: "", body: { data: encode("   \n  ") } },
            {
              mimeType: "text/html",
              filename: "",
              body: { data: encode("<p>Thank you for applying.</p>") },
            },
          ],
        },
      }),
    );
    expect(parsed.bodyText).toBe("Thank you for applying.");
  });

  it("ignores attachment parts entirely", () => {
    // `format=full` omits attachment bytes and returns an attachmentId
    // instead, so an attachment can only be fetched by a call this module
    // does not implement. Parts with an attachmentId or a filename are
    // skipped regardless.
    const parsed = parseGmailMessage(
      message({
        payload: {
          mimeType: "multipart/mixed",
          filename: "",
          headers: [],
          body: {},
          parts: [
            { mimeType: "text/plain", filename: "", body: { data: encode("real body") } },
            {
              mimeType: "text/plain",
              filename: "resume.txt",
              body: { attachmentId: "att-1", size: 90210 },
            },
            {
              mimeType: "text/html",
              filename: "offer.html",
              body: { attachmentId: "att-2", data: encode("<p>ATTACHED</p>") },
            },
            { mimeType: "application/pdf", filename: "cv.pdf", body: { attachmentId: "att-3" } },
          ],
        },
      }),
    );
    expect(parsed.bodyText).toBe("real body");
    expect(parsed.bodyText).not.toContain("ATTACHED");
  });

  it("ignores non-text parts such as inline images", () => {
    const parsed = parseGmailMessage(
      message({
        payload: {
          mimeType: "multipart/related",
          filename: "",
          headers: [],
          body: {},
          parts: [
            { mimeType: "text/plain", filename: "", body: { data: encode("body text") } },
            { mimeType: "image/png", filename: "", body: { data: encode("PNGDATA") } },
          ],
        },
      }),
    );
    expect(parsed.bodyText).toBe("body text");
    expect(parsed.bodyText).not.toContain("PNGDATA");
  });

  it("caps an absurdly large body", () => {
    const parsed = parseGmailMessage(
      message({
        payload: {
          mimeType: "text/plain",
          filename: "",
          headers: [],
          body: { data: encode("x".repeat(MAX_EXTRACTED_BODY_CHARS + 5_000)) },
        },
      }),
    );
    expect(parsed.bodyText.length).toBe(MAX_EXTRACTED_BODY_CHARS);
  });

  it("survives a pathologically deep multipart tree", () => {
    // The tree comes from a remote party; unbounded recursion on it would be
    // a denial of service in a request handler.
    let node: Record<string, unknown> = {
      mimeType: "text/plain",
      filename: "",
      body: { data: encode("deep") },
    };
    for (let i = 0; i < 200; i += 1) {
      node = { mimeType: "multipart/mixed", filename: "", body: {}, parts: [node] };
    }
    const parsed = parseGmailMessage(message({ payload: { ...node, headers: [] } }));
    expect(parsed.id).toBe("msg-1");
  });
});
